/* E-Hatud shared core: voice cues, trusted clock, manual updater, SW registration. */
(function () {
  "use strict";
  var W = window, VKEY = "ehatud_voice_muted", AKEY = "ehatud_applied_version";

  /* ---- Trusted clock: server-anchored, monotonic via performance.now() ---- */
  var offsetMs = 0, anchorWall = Date.now(), anchorPerf = performance.now();
  function now() { return Math.round(anchorWall + offsetMs + (performance.now() - anchorPerf)); }
  function setServerOffset(ms) {
    var n = Number(ms); if (!isFinite(n)) return;
    anchorWall = Date.now(); anchorPerf = performance.now(); offsetMs = n;
  }

  /* ---- Shared live GPS taxi meter (Customer + Rider compute from the same RTDB fields) ----
       TOTAL = Base Fare + Distance (live GPS km x rate) + Waiting Time (whole minutes x rate)
     Time is server-anchored: meterSegmentStartedAtMs / meterPausedAtMs are server-clock ms and
     "now" is EHatud.now() (device clock + /.info/serverTimeOffset), so both screens tick the same
     value with no local counters. The meter is NOT paused when the rider loses signal: it keeps
     running from the active segment start, so a dead zone never leaves a gap.
       elapsed = meterAccumulatedMs + (now - meterSegmentStartedAtMs)   (running)
       elapsed = meterAccumulatedMs                                      (rider's manual pause)
     Distance = meterGpsKm, the rider's filtered live GPS distance confirmed in RTDB (starts at 0.0).
     Bookings metered before this version (meterMode != "gps") keep their pinned route distance. */
  var METER_MAX_MS = 12 * 3600 * 1000, DROPOFF_GRACE_M = 200, ROAD_FACTOR = 1.3;
  function mNum(v) { v = Number(v); return isFinite(v) ? v : 0; }
  function round1(v) { return Math.round(Math.max(0, mNum(v)) * 10) / 10; }
  function haversineKm(a, b) {
    if (!a || !b) return 0;
    var R = 6371, dLat = (b.lat - a.lat) * Math.PI / 180, dLng = (b.lng - a.lng) * Math.PI / 180;
    var x = Math.sin(dLat / 2) * Math.sin(dLat / 2) + Math.cos(a.lat * Math.PI / 180) * Math.cos(b.lat * Math.PI / 180) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 2 * R * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
  }
  // Legacy records only: bookings paused by the old offline lock froze at the last heartbeat.
  function offlineCutMs(b) {
    var hb = mNum(b.meterHeartbeatAtMs), pa = mNum(b.meterPausedAtMs);
    if (hb > 0 && pa > 0) return Math.min(hb, pa);
    return hb > 0 ? hb : pa;
  }
  function meterElapsedMs(b, opts) {
    opts = opts || {};
    if (!b || !mNum(b.meterStartedAtMs)) return 0;
    var acc = mNum(b.meterAccumulatedMs);
    if (acc < 0 || acc > METER_MAX_MS) acc = 0;
    var seg = mNum(b.meterSegmentStartedAtMs);
    if (b.meterPaused) {
      if (b.meterPauseReason === "rider_offline" && seg > 0) {
        var cut = offlineCutMs(b);
        if (cut > 0) return Math.min(METER_MAX_MS, acc + Math.max(0, cut - seg));
      }
      return acc;
    }
    if (!seg) seg = mNum(b.meterStartedAtMs);
    var end = opts.now != null ? opts.now : now();
    var d = end - seg;
    if (d > METER_MAX_MS) return acc;
    return Math.min(METER_MAX_MS, acc + Math.max(0, d));
  }
  function meterRates(b, fallback) {
    var c = (b && b.rateSnapshot) || fallback || {};
    return { baseFare: Math.max(0, mNum(c.baseFare)), ratePerKm: Math.max(0, mNum(c.ratePerKm)), timeRatePerMin: Math.max(0, mNum(c.timeRatePerMin)) };
  }
  function isGpsMeter(b) { return Boolean(b) && b.meterMode === "gps"; }
  function routeKmOf(b) {
    var k = b.routeDistanceKm != null ? b.routeDistanceKm : b.distanceKm;
    return round1(k);
  }
  function meterKm(b) {
    if (isGpsMeter(b)) return { km: round1(b.meterGpsKm), routeKm: 0, extraKm: 0 };
    var routeKm = routeKmOf(b), extraKm = round1(b.meterExtraKm);
    return { km: round1(routeKm + extraKm), routeKm: routeKm, extraKm: extraKm };
  }
  function meterCompute(b, opts) {
    opts = opts || {};
    b = b || {};
    var r = meterRates(b, opts.fareConfig);
    var k = meterKm(b);
    if (opts.gpsKm != null && isGpsMeter(b)) k.km = round1(opts.gpsKm);
    var distanceFee = Math.round(k.km * r.ratePerKm);
    var elapsedMs = meterElapsedMs(b, opts);
    var waitingFee = Math.round(Math.floor(elapsedMs / 60000) * r.timeRatePerMin);
    var deliveryFare = Math.round(r.baseFare + distanceFee);
    var total = deliveryFare + waitingFee;
    var itemCost = b.serviceType === "sugo" ? Math.max(0, Math.round(mNum(b.itemCost))) : 0;
    return {
      baseFare: r.baseFare, ratePerKm: r.ratePerKm, timeRatePerMin: r.timeRatePerMin, gps: isGpsMeter(b),
      routeKm: k.routeKm, extraKm: k.extraKm, km: k.km, distanceFee: distanceFee,
      elapsedMs: elapsedMs, clock: meterClock(elapsedMs), waitingFee: waitingFee,
      deliveryFare: deliveryFare, total: total, itemCost: itemCost, totalDue: total + itemCost,
      paused: Boolean(b.meterPaused), offline: false
    };
  }
  function meterClock(ms) {
    var t = Math.max(0, Math.floor(ms / 1000)), m = Math.floor(t / 60), s = t % 60;
    return (m < 10 ? "0" : "") + m + ":" + (s < 10 ? "0" : "") + s;
  }
  function meterDistanceLabel(c) {
    return c.km.toFixed(1) + " km" + (c.extraKm > 0 ? " (+" + c.extraKm.toFixed(1) + " extra)" : "") + " • ₱" + c.distanceFee;
  }
  function dropoffExtraKm(pinned, actual, roadKm) {
    if (!pinned || !actual) return 0;
    var straightKm = haversineKm(pinned, actual);
    if (straightKm * 1000 <= DROPOFF_GRACE_M) return 0;
    var km = roadKm != null && isFinite(roadKm) && roadKm > 0 ? Math.max(roadKm, straightKm) : straightKm * ROAD_FACTOR;
    return Math.round(km * 10) / 10;
  }
  var meter = {
    elapsedMs: meterElapsedMs, compute: meterCompute, clock: meterClock, distanceLabel: meterDistanceLabel,
    dropoffExtraKm: dropoffExtraKm, haversineKm: haversineKm, offlineCutMs: offlineCutMs, routeKm: routeKmOf,
    isGps: isGpsMeter, DROPOFF_GRACE_M: DROPOFF_GRACE_M
  };

  /* ---- GPS spike / jitter filter ----
     A sample is dropped when its accuracy is worse than 80 m or when reaching it from the last
     accepted fix would need more than 150 m/s. After 3 rejections in a row the next sample is
     accepted as a new anchor, so one bad anchor can never lock the filter. Distance is only added
     once the rider has moved beyond the noise floor (max(30 m, 1.5 x accuracy)) at a moving speed,
     so a parked phone does not creep the meter. */
  var GPS_MAX_ACCURACY_M = 80, GPS_MAX_SPEED_MPS = 150;
  function gpsFilter(opts) {
    opts = opts || {};
    var last = null, anchor = null, rejects = 0;
    function sample(lat, lng, accuracy, t) {
      lat = Number(lat); lng = Number(lng);
      if (!isFinite(lat) || !isFinite(lng) || (lat === 0 && lng === 0)) return { ok: false, reason: "invalid" };
      var acc = accuracy == null || !isFinite(Number(accuracy)) ? null : Number(accuracy);
      t = mNum(t) || now();
      var p = { lat: lat, lng: lng, acc: acc, t: t };
      if (last && t <= last.t) return { ok: false, reason: "stale" }; // cached / out-of-order fix
      if (acc != null && acc > GPS_MAX_ACCURACY_M && !(opts.acceptFirstPoor && !last)) { rejects += 1; return { ok: false, reason: "accuracy" }; }
      if (last && rejects < 3) {
        var dt = Math.max(0.5, (t - last.t) / 1000);
        var m = haversineKm(last, p) * 1000;
        if (m / dt > GPS_MAX_SPEED_MPS) { rejects += 1; return { ok: false, reason: "spike" }; }
      }
      var prev = last;
      rejects = 0;
      last = p;
      var addKm = 0;
      if (!anchor) anchor = p;
      else {
        var d = haversineKm(anchor, p);
        var floorKm = Math.max(0.030, ((acc || 0) / 1000) * 1.5);
        if (d >= floorKm) {
          // Moving (>= ~3 km/h since the previous fix): charge the leg. Otherwise it is jitter
          // wandering around a parked phone: re-anchor without charging.
          var inst = prev ? (haversineKm(prev, p) * 1000) / Math.max(0.5, (t - prev.t) / 1000) : 0;
          if (inst >= 0.8) addKm = d;
          anchor = p;
        }
      }
      return { ok: true, point: p, addKm: addKm };
    }
    return { sample: sample, reset: function () { last = null; anchor = null; rejects = 0; }, last: function () { return last; } };
  }
  var gps = { filter: gpsFilter, MAX_ACCURACY_M: GPS_MAX_ACCURACY_M, MAX_SPEED_MPS: GPS_MAX_SPEED_MPS };

  /* ---- Satellite-only map + POI / landmark labels (Rider + Customer) ----
     Esri World Imagery with Esri road/place reference labels on top, plus named establishments
     (fast food, malls, schools, pharmacies, hospitals, banks, churches, fuel, markets...) from
     OpenStreetMap via Overpass at zoom >= 15. POI loading is debounced on moveend, never runs
     during a drag or pinch, is cached per area (memory + sessionStorage), is capped per view and
     is skipped while offline, so the map never lags. Labels never steal taps from the map. */
  var POI_MIN_ZOOM = 15, POI_DEBOUNCE_MS = 700, POI_MAX = 70, POI_CELL = 0.01;
  var POI_ENDPOINTS = ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter"];
  var poiMem = {}, poiInflight = {};
  function poiIcon(tags) {
    var a = tags.amenity, s = tags.shop, t = tags.tourism, l = tags.leisure;
    if (a === "fast_food" || a === "restaurant" || a === "cafe" || a === "food_court") return "fa-utensils";
    if (a === "school" || a === "college" || a === "university" || a === "kindergarten") return "fa-graduation-cap";
    if (a === "pharmacy") return "fa-prescription-bottle-medical";
    if (a === "hospital" || a === "clinic" || a === "doctors") return "fa-hospital";
    if (a === "bank" || a === "atm") return "fa-building-columns";
    if (a === "fuel") return "fa-gas-pump";
    if (a === "place_of_worship") return "fa-church";
    if (a === "police" || a === "townhall" || a === "fire_station") return "fa-landmark";
    if (a === "marketplace" || s === "supermarket" || s === "convenience") return "fa-basket-shopping";
    if (s === "mall" || s === "department_store") return "fa-bag-shopping";
    if (t || l === "park") return "fa-location-dot";
    if (s) return "fa-store";
    return "fa-location-dot";
  }
  function poiCellKeys(bounds) {
    var keys = [], s = Math.floor(bounds.getSouth() / POI_CELL), n = Math.floor(bounds.getNorth() / POI_CELL);
    var w = Math.floor(bounds.getWest() / POI_CELL), e = Math.floor(bounds.getEast() / POI_CELL);
    if ((n - s + 1) * (e - w + 1) > 9) return [];
    for (var y = s; y <= n; y++) for (var x = w; x <= e; x++) keys.push(y + ":" + x);
    return keys;
  }
  function poiCellGet(key) {
    if (poiMem[key]) return poiMem[key];
    try { var v = sessionStorage.getItem("ehatud_poi_" + key); if (v) return (poiMem[key] = JSON.parse(v)); } catch (e) {}
    return null;
  }
  function poiCellPut(key, list) {
    poiMem[key] = list;
    try { sessionStorage.setItem("ehatud_poi_" + key, JSON.stringify(list)); } catch (e) {}
  }
  function fetchPoiCell(key) {
    if (poiInflight[key]) return poiInflight[key];
    var p = key.split(":"), s = Number(p[0]) * POI_CELL, w = Number(p[1]) * POI_CELL, n = s + POI_CELL, e = w + POI_CELL;
    var bbox = s.toFixed(4) + "," + w.toFixed(4) + "," + n.toFixed(4) + "," + e.toFixed(4);
    var q = "[out:json][timeout:12];(" +
      'nwr["name"]["amenity"~"^(fast_food|restaurant|cafe|food_court|school|college|university|pharmacy|hospital|clinic|bank|fuel|place_of_worship|police|townhall|marketplace)$"](' + bbox + ");" +
      'nwr["name"]["shop"~"^(mall|supermarket|department_store|convenience|hardware|bakery)$"](' + bbox + ");" +
      'nwr["name"]["tourism"](' + bbox + ");" +
      ");out center 120;";
    var tryAt = function (i) {
      if (i >= POI_ENDPOINTS.length) return Promise.resolve(null);
      var ctl = ("AbortController" in W) ? new AbortController() : null;
      var timer = setTimeout(function () { if (ctl) ctl.abort(); }, 9000);
      return fetch(POI_ENDPOINTS[i] + "?data=" + encodeURIComponent(q), ctl ? { signal: ctl.signal } : {}).then(function (r) {
        clearTimeout(timer);
        if (!r.ok) throw new Error("overpass " + r.status);
        return r.json();
      }).catch(function () { clearTimeout(timer); return tryAt(i + 1); });
    };
    poiInflight[key] = tryAt(0).then(function (data) {
      delete poiInflight[key];
      if (!data || !Array.isArray(data.elements)) return null;
      var list = [];
      data.elements.forEach(function (el) {
        var lat = el.lat != null ? el.lat : el.center && el.center.lat, lng = el.lon != null ? el.lon : el.center && el.center.lon;
        var tags = el.tags || {};
        if (lat == null || lng == null || !tags.name) return;
        list.push({ id: el.type + el.id, n: String(tags.name).slice(0, 40), b: tags.branch ? String(tags.branch).slice(0, 30) : "", i: poiIcon(tags), lat: lat, lng: lng });
      });
      poiCellPut(key, list);
      return list;
    });
    return poiInflight[key];
  }
  function escapeText(t) { return String(t).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function attachPoiOverlay(map) {
    var Lf = W.L;
    if (!Lf || !map) return null;
    var layer = Lf.layerGroup().addTo(map), shown = {}, timer = null, busy = false, gen = 0;
    function render() {
      if (map.getZoom() < POI_MIN_ZOOM) { layer.clearLayers(); shown = {}; return; }
      var b = map.getBounds(), keys = poiCellKeys(b.pad(0.15));
      var want = {}, count = 0, pending = [];
      keys.forEach(function (k) {
        var list = poiCellGet(k);
        if (!list) { pending.push(k); return; }
        list.forEach(function (p) {
          if (count >= POI_MAX || want[p.id] || !b.contains([p.lat, p.lng])) return;
          want[p.id] = p; count += 1;
        });
      });
      Object.keys(shown).forEach(function (id) { if (!want[id]) { layer.removeLayer(shown[id]); delete shown[id]; } });
      Object.keys(want).forEach(function (id) {
        if (shown[id]) return;
        var p = want[id], label = escapeText(p.n) + (p.b ? " <small>" + escapeText(p.b) + "</small>" : "");
        shown[id] = Lf.marker([p.lat, p.lng], {
          interactive: false, keyboard: false, zIndexOffset: -500,
          icon: Lf.divIcon({ className: "eh-poi", html: '<span class="eh-poi-pin"><i class="fa-solid ' + p.i + '"></i></span><span class="eh-poi-label">' + label + "</span>", iconSize: null, iconAnchor: [9, 9] })
        }).addTo(layer);
      });
      if (pending.length && !busy && navigator.onLine !== false) {
        busy = true;
        var my = ++gen;
        Promise.all(pending.slice(0, 4).map(fetchPoiCell)).then(function () {
          busy = false;
          if (my === gen) schedule(150);
        }, function () { busy = false; });
      }
    }
    function schedule(ms) { clearTimeout(timer); timer = setTimeout(render, ms == null ? POI_DEBOUNCE_MS : ms); }
    map.on("moveend zoomend", function () { schedule(); });
    map.on("movestart zoomstart", function () { clearTimeout(timer); });
    schedule(400);
    return layer;
  }
  function addSatelliteLayers(map) {
    var Lf = W.L;
    if (!Lf || !map) return null;
    var imagery = Lf.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}", {
      maxZoom: 19, maxNativeZoom: 19, keepBuffer: 4, updateWhenZooming: false,
      attribution: "Imagery &copy; Esri &middot; POI &copy; OpenStreetMap"
    }).addTo(map);
    Lf.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}", {
      maxZoom: 19, opacity: 0.75, updateWhenZooming: false
    }).addTo(map);
    Lf.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}", {
      maxZoom: 19, opacity: 0.9, updateWhenZooming: false
    }).addTo(map);
    attachPoiOverlay(map);
    return imagery;
  }
  var mapKit = { addSatelliteLayers: addSatelliteLayers, attachPoiOverlay: attachPoiOverlay, POI_MIN_ZOOM: POI_MIN_ZOOM };

  /* Sugo "Pick up:" line: the specific branch/area the rider must go to, so duplicate branches
     (e.g. several Jollibee stores) are never confused. Uses the branch/address the customer typed,
     else the pickup area name with the pin coordinates as a fallback. */
  function sugoPickupText(b) {
    b = b || {};
    var branch = String(b.sugoBranch || "").trim();
    var area = String(b.pickupName || "").trim();
    var c = b.pickupCoords, coords = c && isFinite(Number(c.lat)) && isFinite(Number(c.lng)) ? Number(c.lat).toFixed(5) + ", " + Number(c.lng).toFixed(5) : "";
    if (branch) return branch + (area && branch.toLowerCase().indexOf(area.toLowerCase()) < 0 ? " \u2014 " + area : "");
    if (area) return area + (coords ? " (pin " + coords + ")" : "");
    return coords ? "Pin " + coords : "Not specified";
  }

  /* Safe mode: open any page with ?safe=1 to disable voice/updater/SW and wipe E-Hatud caches (for troubleshooting). */
  if (/[?&]safe=1/.test(location.search)) {
    W.EHatud = { now: now, trustedNow: now, setServerOffset: setServerOffset, meter: meter, gps: gps, map: mapKit, sugoPickupText: sugoPickupText,
      voice: { muted: true, say: function () {}, meterEvent: function () { return false; }, setMuted: function () { return true; }, toggle: function () { return true; } }, updater: { init: function () {}, onRemote: function () {} } };
    if ("serviceWorker" in navigator) navigator.serviceWorker.getRegistrations().then(function (rs) { rs.forEach(function (r) { r.unregister(); }); });
    if (W.caches) caches.keys().then(function (ks) { ks.forEach(function (k) { caches.delete(k); }); });
    return;
  }

  /* ---- Voice: meter/trip announcements ONLY (Meter Started / Paused / Resumed / Trip Completed) ----
     Ordinary taps, buttons, accordions, map controls and toggles never speak. Each transition is
     announced once: callers pass a key that names the transition (booking id + the RTDB timestamp
     of that transition), and a key already spoken is ignored on every later snapshot refresh,
     reload included (kept for 12 h). A short per-event cooldown stops bursts. Respects mute. */
  var SPOKEN_KEY = "ehatud_voice_spoken", SPOKEN_TTL_MS = 12 * 3600 * 1000, COOLDOWN_MS = 4000;
  var METER_LINES = {
    started: "Meter started",
    paused: "Meter paused",
    resumed: "Meter resumed",
    completed: "Trip completed"
  };
  var lastSpokenAt = {};
  function loadSpoken() {
    try {
      var o = JSON.parse(localStorage.getItem(SPOKEN_KEY) || "{}"), t = Date.now(), out = {};
      Object.keys(o).forEach(function (k) { if (t - Number(o[k]) < SPOKEN_TTL_MS) out[k] = o[k]; });
      return out;
    } catch (e) { return {}; }
  }
  var voice = {
    muted: (function () { try { return localStorage.getItem(VKEY) === "1"; } catch (e) { return false; } })(),
    say: function (text) {
      if (voice.muted || !text || !("speechSynthesis" in W)) return;
      try {
        speechSynthesis.cancel();
        var u = new SpeechSynthesisUtterance(String(text));
        u.lang = "en-PH"; u.rate = 1.05; u.volume = 1;
        speechSynthesis.speak(u);
      } catch (e) {}
    },
    // kind: started | paused | resumed | completed. key: unique id of this transition.
    meterEvent: function (kind, key) {
      var line = METER_LINES[kind];
      if (!line) return false;
      var id = kind + ":" + String(key || "");
      var spoken = loadSpoken();
      if (spoken[id]) return false;
      spoken[id] = Date.now();
      try { localStorage.setItem(SPOKEN_KEY, JSON.stringify(spoken)); } catch (e) {}
      var t = Date.now();
      if (lastSpokenAt[kind] && t - lastSpokenAt[kind] < COOLDOWN_MS) return false;
      lastSpokenAt[kind] = t;
      voice.say(line);
      return true;
    },
    setMuted: function (m) {
      voice.muted = Boolean(m);
      try { localStorage.setItem(VKEY, voice.muted ? "1" : "0"); } catch (e) {}
      if (voice.muted) { try { speechSynthesis.cancel(); } catch (e) {} }
      renderMute();
      return voice.muted;
    },
    toggle: function () { return voice.setMuted(!voice.muted); }
  };

  var updBtn, remoteVersion = 0, hasActiveTrip = function () { return false; };
  // The sound button lives in each app's header ([data-eh-voice-toggle]); no floating button.
  function renderMute() {
    var els = document.querySelectorAll("[data-eh-voice-toggle]");
    for (var i = 0; i < els.length; i++) {
      var el = els[i], ic = el.querySelector("i");
      el.setAttribute("aria-label", voice.muted ? "Unmute voice alerts" : "Mute voice alerts");
      el.setAttribute("aria-pressed", voice.muted ? "false" : "true");
      if (ic) ic.className = "fa-solid " + (voice.muted ? "fa-volume-xmark" : "fa-volume-high") + " text-sm";
    }
  }
  function buildUI() {
    renderMute();
    if (updBtn) return;
    updBtn = document.createElement("button");
    updBtn.type = "button";
    updBtn.textContent = "⬇ Update Available – tap to update";
    updBtn.style.cssText = "display:none;position:fixed;left:50%;transform:translateX(-50%);bottom:calc(14px + env(safe-area-inset-bottom,0px));z-index:70;padding:10px 16px;border-radius:999px;border:0;background:#059669;color:#fff;font:800 12px system-ui,sans-serif;box-shadow:0 4px 14px rgba(5,150,105,.5);cursor:pointer";
    updBtn.onclick = applyUpdate;
    document.body.appendChild(updBtn);
  }

  /* ---- Manual updater driven by e_hatud/app_version ---- */
  function onRemote(n) {
    remoteVersion = Number(n) || 0;
    // First run on this device = adopt the current version silently. Check for a missing key,
    // not a falsy value: "0" is a valid stored version and must not re-trigger first-run forever.
    var stored = null; try { stored = localStorage.getItem(AKEY); } catch (e) {}
    if (stored === null) { try { localStorage.setItem(AKEY, String(remoteVersion)); } catch (e) {} return; }
    var applied = Number(stored) || 0;
    buildUI();
    var show = remoteVersion > applied;
    updBtn.style.display = show ? "block" : "none";
  }
  async function applyUpdate() {
    if (hasActiveTrip()) { alert("You have an active trip. Finish it first, then tap Update."); return; }
    updBtn.textContent = "Updating..."; updBtn.disabled = true;
    try { localStorage.setItem(AKEY, String(remoteVersion)); } catch (e) {}
    try {
      if ("caches" in W) { var ks = await caches.keys(); await Promise.all(ks.filter(function (k) { return k.indexOf("e-hatud-") === 0; }).map(function (k) { return caches.delete(k); })); }
      var reg = navigator.serviceWorker && await navigator.serviceWorker.getRegistration();
      if (reg) { await reg.update().catch(function () {}); if (reg.waiting) reg.waiting.postMessage({ type: "SKIP_WAITING" }); }
    } catch (e) {}
    setTimeout(function () { location.reload(); }, 800);
  }

  W.EHatud = {
    now: now, trustedNow: now, setServerOffset: setServerOffset, voice: voice, meter: meter, gps: gps, map: mapKit, sugoPickupText: sugoPickupText,
    updater: { init: function (o) { if (o && o.hasActiveTrip) hasActiveTrip = o.hasActiveTrip; buildUI(); }, onRemote: onRemote }
  };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", buildUI); else buildUI();
  if ("serviceWorker" in navigator) W.addEventListener("load", function () {
    navigator.serviceWorker.register("./sw.js", { scope: "./", updateViaCache: "none" }).then(function (reg) {
      // Re-check for a new deploy whenever the app comes back to the foreground (installed PWAs rarely reload).
      document.addEventListener("visibilitychange", function () { if (!document.hidden) reg.update().catch(function () {}); });
    }).catch(function () {});
  });
})();
