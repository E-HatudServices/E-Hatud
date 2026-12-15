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
    var itemCost = b.serviceType === "sugo" ? Math.max(0, Math.round(mNum(b.itemCost != null ? b.itemCost : b.itemsReceiptTotal))) : 0;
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

  /* Sugo "Pick up:" line: the pickup barangay/area chosen by the customer (pin text stripped).
     The store name itself is shown separately in the Store box (sugoBoxesHTML). */
  function sugoPickupText(b) {
    b = b || {};
    var area = String(b.pickupName || "").trim();
    var c = b.pickupCoords, coords = c && isFinite(Number(c.lat)) && isFinite(Number(c.lng)) ? Number(c.lat).toFixed(5) + ", " + Number(c.lng).toFixed(5) : "";
    if (area) return cleanPlace(area);
    return coords ? "Pinned location" : "Not specified";
  }

  /* Sugo Store + Sugo Message boxes (HTML string for list/card templates; values are escaped here). */
  function escHtml(v) { return String(v == null ? "" : v).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function sugoBoxesHTML(b, o) {
    b = b || {}; o = o || {};
    var store = String(b.sugoStore || "").trim(), msg = String(b.sugoMessage || b.note || "").trim();
    var out = "";
    if (store) out += '<div class="eh-store-box' + (o.compact ? " is-compact" : "") + '">Store: ' + escHtml(store) + "</div>";
    if (msg || !o.compact) out += '<div class="eh-sugo-msg-box' + (o.compact ? " is-compact" : "") + '"><span class="eh-box-label">Sugo Message</span><span class="eh-box-text">' + escHtml(msg || "Errand request") + "</span></div>";
    return out ? '<div class="eh-sugo-boxes">' + out + "</div>" : "";
  }

  /* Display-only: strip raw GPS text such as "(pin 8.55650, 124.52350)" or "(8.5565, 124.5235)"
     from a pickup/drop-off label. The lat/lng stored in RTDB and used by the map are untouched. */
  function cleanPlace(text) {
    return String(text == null ? "" : text)
      .replace(/\s*\((?:pin\s*)?-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?\)/gi, "")
      .replace(/^\s*pin\s+-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?\s*$/i, "Pinned location")
      .replace(/\s{2,}/g, " ").trim();
  }

  /* ---- In-app chat (customer <-> rider), Realtime Database only ----
     e_hatud/chats/{bookingId}/messages/{pushId} = { senderRole, senderId, text, timestamp }
     e_hatud/chats/{bookingId}/lastReadAt/{role}  = ms of the newest message that role has seen
     Each app calls chat.init(firebaseFns, opts) once, then chat.bind(bookingId | null) on every render:
     binding a new id swaps the listeners, null tears them down and closes the sheet. Text is always
     rendered with textContent (never innerHTML). */
  var chat = (function () {
    var fb = null, opts = null, bookingId = null, unsubs = [], messages = [], lastReadMine = 0;
    var isOpen = false, sending = false, seenIds = null, sheet = null, listEl = null, inputEl = null, sendBtn = null, titleEl = null, subEl = null;
    var MAX_LEN = 500;

    function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
    function fmtTime(ms) { try { return new Date(ms).toLocaleTimeString("en-PH", { timeZone: "Asia/Manila", hour: "numeric", minute: "2-digit" }); } catch (e) { return ""; } }

    function buildSheet() {
      if (sheet || !document.body) return;
      sheet = el("div", "eh-chat-sheet hidden"); sheet.id = "eh-chat-sheet";
      sheet.setAttribute("role", "dialog"); sheet.setAttribute("aria-modal", "true"); sheet.setAttribute("aria-labelledby", "eh-chat-title");
      var panel = el("div", "eh-chat-panel");
      var head = el("div", "flex items-center justify-between gap-3 px-4 py-3 border-b border-slate-200");
      head.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:.75rem;padding:.75rem 1rem;border-bottom:1px solid #e2e8f0";
      var hl = el("div", ""); hl.style.minWidth = "0";
      titleEl = el("h3", "", "Messages"); titleEl.id = "eh-chat-title"; titleEl.style.cssText = "font:800 15px/1.2 Inter,system-ui,sans-serif;color:#0f172a;margin:0";
      subEl = el("p", "", ""); subEl.style.cssText = "font:600 11px/1.3 Inter,system-ui,sans-serif;color:#64748b;margin:.1rem 0 0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis";
      hl.appendChild(titleEl); hl.appendChild(subEl);
      var close = el("button", "", "×"); close.type = "button"; close.id = "eh-chat-close"; close.setAttribute("aria-label", "Close chat");
      close.style.cssText = "width:36px;height:36px;border-radius:9999px;border:1px solid #e2e8f0;background:#f1f5f9;color:#334155;font:700 20px/1 system-ui;flex-shrink:0;cursor:pointer";
      close.onclick = function () { closeSheet(); };
      head.appendChild(hl); head.appendChild(close);
      listEl = el("div", "eh-chat-list"); listEl.id = "eh-chat-list"; listEl.setAttribute("aria-live", "polite");
      var form = el("form", "eh-chat-form"); form.id = "eh-chat-form";
      inputEl = el("textarea"); inputEl.id = "eh-chat-input"; inputEl.rows = 1; inputEl.maxLength = MAX_LEN; inputEl.placeholder = "Type a message…"; inputEl.setAttribute("aria-label", "Message");
      sendBtn = el("button", "", "Send"); sendBtn.type = "submit"; sendBtn.id = "eh-chat-send";
      form.appendChild(inputEl); form.appendChild(sendBtn);
      form.addEventListener("submit", function (ev) { ev.preventDefault(); send(); });
      inputEl.addEventListener("keydown", function (ev) {
        if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) { ev.preventDefault(); send(); }
      });
      panel.appendChild(head); panel.appendChild(listEl); panel.appendChild(form);
      sheet.appendChild(panel);
      sheet.addEventListener("click", function (ev) { if (ev.target === sheet) closeSheet(); });
      document.addEventListener("keydown", function (ev) { if (ev.key === "Escape" && isOpen) closeSheet(); });
      document.body.appendChild(sheet);
    }

    function unreadCount() {
      if (!opts) return 0;
      var n = 0;
      for (var i = 0; i < messages.length; i++) if (messages[i].senderRole !== opts.role && messages[i].timestamp > lastReadMine) n++;
      return n;
    }
    function updateBadges() {
      var n = isOpen ? 0 : unreadCount();
      ((opts && opts.badgeIds) || []).forEach(function (id) {
        var b = document.getElementById(id); if (!b) return;
        b.textContent = n > 9 ? "9+" : String(n);
        b.classList.toggle("hidden", n === 0);
      });
      ((opts && opts.buttonIds) || []).forEach(function (id) {
        var b = document.getElementById(id); if (!b) return;
        b.disabled = !bookingId;
        b.classList.toggle("opacity-50", !bookingId);
        b.setAttribute("aria-label", n ? "Messages, " + n + " unread" : "Messages");
      });
    }

    function renderList() {
      if (!listEl) return;
      var nearBottom = listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight < 80;
      listEl.textContent = "";
      if (!messages.length) {
        var empty = el("p", "", "No messages yet. Say hi!");
        empty.style.cssText = "margin:auto;text-align:center;color:#94a3b8;font:600 12px Inter,system-ui,sans-serif";
        listEl.appendChild(empty);
      }
      messages.forEach(function (m) {
        var mine = m.senderRole === opts.role;
        var b = el("div", "eh-chat-msg " + (mine ? "is-mine" : "is-theirs"));
        b.appendChild(document.createTextNode(m.text));
        var t = el("time", "", (mine ? "You" : (m.senderRole === "rider" ? "Rider" : "Customer")) + " • " + fmtTime(m.timestamp) + (m.pending ? " • sending" : ""));
        b.appendChild(t);
        listEl.appendChild(b);
      });
      if (isOpen && (nearBottom || listEl.dataset.forceScroll === "1")) {
        listEl.dataset.forceScroll = "";
        listEl.scrollTop = listEl.scrollHeight;
      }
    }

    function markRead() {
      if (!fb || !bookingId || !messages.length) return;
      var newest = 0;
      messages.forEach(function (m) { if (m.senderRole !== opts.role && m.timestamp > newest) newest = m.timestamp; });
      if (newest <= lastReadMine) return;
      lastReadMine = newest;
      try { fb.set(fb.ref(fb.db(), "e_hatud/chats/" + bookingId + "/lastReadAt/" + opts.role), newest).catch(function () {}); } catch (e) {}
      updateBadges();
    }

    function teardown() {
      unsubs.forEach(function (u) { try { u(); } catch (e) {} });
      unsubs = []; messages = []; lastReadMine = 0; seenIds = null;
    }

    function bind(id) {
      id = id ? String(id) : null;
      if (id === bookingId) { updateBadges(); return; }
      teardown();
      bookingId = id;
      if (!id) { closeSheet(); updateBadges(); return; }
      if (!fb || !fb.db()) { bookingId = null; updateBadges(); return; }
      var base = "e_hatud/chats/" + id;
      var boundId = id;
      unsubs.push(fb.onValue(fb.query(fb.ref(fb.db(), base + "/messages"), fb.limitToLast(200)), function (snap) {
        if (boundId !== bookingId) return;
        var list = [];
        snap.forEach(function (c) {
          var v = c.val();
          if (v && typeof v.text === "string" && (v.senderRole === "customer" || v.senderRole === "rider")) {
            list.push({ id: c.key, senderRole: v.senderRole, text: v.text.slice(0, MAX_LEN), timestamp: Number(v.timestamp) || 0 });
          }
        });
        list.sort(function (a, b) { return a.timestamp - b.timestamp || (a.id < b.id ? -1 : 1); });
        var fresh = [];
        if (seenIds) list.forEach(function (m) { if (!seenIds[m.id] && m.senderRole !== opts.role) fresh.push(m); });
        seenIds = {}; list.forEach(function (m) { seenIds[m.id] = 1; });
        messages = list;
        renderList();
        if (isOpen && !document.hidden) markRead();
        updateBadges();
        if (fresh.length && !isOpen && typeof opts.onIncoming === "function") { try { opts.onIncoming(fresh[fresh.length - 1]); } catch (e) {} }
      }, function () {}));
      unsubs.push(fb.onValue(fb.ref(fb.db(), base + "/lastReadAt/" + opts.role), function (snap) {
        if (boundId !== bookingId) return;
        var v = Number(snap.val()) || 0;
        if (v > lastReadMine) lastReadMine = v;
        updateBadges();
      }, function () {}));
      updateBadges();
    }

    function openSheet() {
      if (!bookingId) return;
      buildSheet();
      isOpen = true;
      if (titleEl) titleEl.textContent = (opts.title && opts.title()) || "Messages";
      if (subEl) subEl.textContent = (opts.subtitle && opts.subtitle()) || "";
      sheet.classList.remove("hidden");
      listEl.dataset.forceScroll = "1";
      renderList();
      listEl.scrollTop = listEl.scrollHeight;
      markRead();
      updateBadges();
      setTimeout(function () { try { inputEl.focus({ preventScroll: true }); } catch (e) {} }, 60);
    }
    function closeSheet() {
      if (!sheet) { isOpen = false; return; }
      isOpen = false;
      sheet.classList.add("hidden");
      if (inputEl) inputEl.blur();
      updateBadges();
    }

    async function send() {
      if (sending || !fb || !bookingId || !inputEl) return;
      var text = String(inputEl.value || "").replace(/\r\n?/g, "\n").trim().slice(0, MAX_LEN);
      if (!text) return;
      sending = true; if (sendBtn) sendBtn.disabled = true;
      try {
        var msg = { senderRole: opts.role, senderId: String((opts.myId && opts.myId()) || ""), text: text, timestamp: now() };
        var p = fb.push(fb.ref(fb.db(), "e_hatud/chats/" + bookingId + "/messages"), msg);
        inputEl.value = "";
        if (listEl) listEl.dataset.forceScroll = "1";
        // push() fires local listeners at once (also offline); the write itself syncs when online.
        await Promise.race([p, new Promise(function (r) { setTimeout(r, 8000); })]);
      } catch (e) {
        if (typeof opts.onError === "function") opts.onError(e);
      } finally {
        sending = false; if (sendBtn) sendBtn.disabled = false;
        try { inputEl.focus({ preventScroll: true }); } catch (e) {}
      }
    }

    document.addEventListener("visibilitychange", function () { if (!document.hidden && isOpen) markRead(); });

    return {
      init: function (firebaseFns, o) { fb = firebaseFns; opts = o || {}; if (document.body) buildSheet(); else document.addEventListener("DOMContentLoaded", buildSheet); },
      bind: bind, open: openSheet, close: closeSheet,
      unread: unreadCount, isOpen: function () { return isOpen; }, boundId: function () { return bookingId; }
    };
  })();

  /* ---- Credentials (no Firebase Auth: accounts live in RTDB) ----
     Passwords are never stored or shown in plain text. They are hashed in the browser with
     PBKDF2-SHA256 (120k iterations, 16-byte random salt) and kept at e_hatud/credentials/{accountId},
     which clients can read only one id at a time (no listing) and can write only to create it, or
     to replace a temporary password (mustChange: true -> false). The admin can issue a temporary
     password (shown once) that forces a new password at the next login. */
  var creds = (function () {
    var ITER = 120000, ALGO = "pbkdf2-sha256-120k";
    function b64(buf) { var s = ""; new Uint8Array(buf).forEach(function (b) { s += String.fromCharCode(b); }); return btoa(s); }
    function unb64(t) { return Uint8Array.from(atob(t), function (c) { return c.charCodeAt(0); }); }
    async function hash(password, saltB64) {
      if (!(W.crypto && crypto.subtle)) throw new Error("no_crypto");
      var salt = saltB64 ? unb64(saltB64) : crypto.getRandomValues(new Uint8Array(16));
      var key = await crypto.subtle.importKey("raw", new TextEncoder().encode(String(password)), "PBKDF2", false, ["deriveBits"]);
      var bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: salt, iterations: ITER }, key, 256);
      return { passHash: b64(bits), passSalt: b64(salt), passAlgo: ALGO };
    }
    function sameStr(a, b) { a = String(a); b = String(b); if (a.length !== b.length) return false; var d = 0; for (var i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; }
    // rec: a credentials record ({passHash, passSalt}) or a legacy account ({password} plain text).
    async function verify(password, rec) {
      if (rec && rec.passHash && rec.passSalt) return sameStr((await hash(password, rec.passSalt)).passHash, rec.passHash);
      if (rec && typeof rec.password === "string" && rec.password !== "") return sameStr(rec.password, String(password));
      return false;
    }
    function strip(acc) {
      if (!acc || typeof acc !== "object") return acc;
      var out = {}; Object.keys(acc).forEach(function (k) { if (["password", "passHash", "passSalt", "passAlgo", "mustChange", "password_"].indexOf(k) < 0) out[k] = acc[k]; });
      return out;
    }
    function tempPassword() {
      var abc = "ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789", out = "", r = crypto.getRandomValues(new Uint32Array(10));
      for (var i = 0; i < 10; i++) out += abc[r[i] % abc.length];
      return out;
    }
    // Modal asking for a new password (used when mustChange is set). Resolves with the password, or null if cancelled.
    function promptNewPassword(o) {
      o = o || {}; var minLen = o.minLen || 6;
      return new Promise(function (resolve) {
        var ov = document.createElement("div"); ov.id = "eh-newpass-modal";
        ov.style.cssText = "position:fixed;inset:0;z-index:90;background:rgba(15,23,42,.6);display:flex;align-items:center;justify-content:center;padding:16px";
        var card = document.createElement("form");
        card.style.cssText = "background:#fff;border-radius:18px;max-width:380px;width:100%;padding:18px;font:500 13px/1.45 Inter,system-ui,sans-serif;color:#0f172a;box-shadow:0 20px 50px -20px rgba(2,6,23,.6)";
        var h = document.createElement("h3"); h.textContent = o.title || "Set a new password"; h.style.cssText = "margin:0 0 4px;font:800 16px Inter,system-ui,sans-serif";
        var p = document.createElement("p"); p.textContent = o.message || "Your password was reset by the admin. Choose a new password to continue."; p.style.cssText = "margin:0 0 12px;color:#475569";
        function field(id, ph) { var i = document.createElement("input"); i.type = "password"; i.id = id; i.placeholder = ph; i.autocomplete = "new-password"; i.minLength = minLen; i.required = true; i.style.cssText = "width:100%;box-sizing:border-box;min-height:44px;padding:0 12px;margin-bottom:8px;border:1px solid #cbd5e1;border-radius:12px;font-size:14px"; return i; }
        var a = field("eh-newpass-1", "New password (" + minLen + "+ characters)"), b = field("eh-newpass-2", "Repeat new password");
        var err = document.createElement("p"); err.id = "eh-newpass-error"; err.style.cssText = "min-height:18px;margin:0 0 8px;color:#dc2626;font-weight:700;font-size:12px";
        var row = document.createElement("div"); row.style.cssText = "display:flex;gap:8px";
        var cancel = document.createElement("button"); cancel.type = "button"; cancel.textContent = "Cancel"; cancel.style.cssText = "flex:1;min-height:44px;border-radius:12px;border:1px solid #cbd5e1;background:#f8fafc;font-weight:700;cursor:pointer";
        var ok = document.createElement("button"); ok.type = "submit"; ok.id = "eh-newpass-save"; ok.textContent = "Save password"; ok.style.cssText = "flex:2;min-height:44px;border-radius:12px;border:0;background:#059669;color:#fff;font-weight:800;cursor:pointer";
        row.appendChild(cancel); row.appendChild(ok);
        [h, p, a, b, err, row].forEach(function (e) { card.appendChild(e); });
        ov.appendChild(card); document.body.appendChild(ov);
        setTimeout(function () { try { a.focus(); } catch (e) {} }, 50);
        function done(v) { ov.remove(); resolve(v); }
        cancel.onclick = function () { done(null); };
        card.onsubmit = function (ev) {
          ev.preventDefault();
          var v = a.value;
          if (v.length < minLen) { err.textContent = "Use at least " + minLen + " characters."; return; }
          if (/^(.)\1+$/.test(v) || ["123456", "1234567", "12345678", "654321", "password", "qwerty", "1234", "0000"].indexOf(v.toLowerCase()) >= 0) { err.textContent = "Too easy to guess. Choose another."; return; }
          if (v !== b.value) { err.textContent = "Passwords do not match."; return; }
          if (o.reject && o.reject(v)) { err.textContent = "Choose a password different from the temporary one."; return; }
          done(v);
        };
      });
    }
    return { hash: hash, verify: verify, strip: strip, tempPassword: tempPassword, promptNewPassword: promptNewPassword, ALGO: ALGO };
  })();

  /* Safe mode: open any page with ?safe=1 to disable voice/updater/SW and wipe E-Hatud caches (for troubleshooting). */
  if (/[?&]safe=1/.test(location.search)) {
    W.EHatud = { now: now, trustedNow: now, setServerOffset: setServerOffset, meter: meter, gps: gps, map: mapKit, sugoPickupText: sugoPickupText, cleanPlace: cleanPlace, sugoBoxesHTML: sugoBoxesHTML, chat: chat, creds: creds,
      voice: { muted: true, say: function () {}, meterEvent: function () { return false; }, setMuted: function () { return true; }, toggle: function () { return true; } }, updater: { init: function () {}, onRemote: function () {} } };
    if ("serviceWorker" in navigator) navigator.serviceWorker.getRegistrations().then(function (rs) { rs.forEach(function (r) { r.unregister(); }); });
    if (W.caches) caches.keys().then(function (ks) { ks.forEach(function (k) { caches.delete(k); }); });
    return;
  }

  /* ---- Voice: meter/trip announcements ONLY (Arrived / Meter Started / Paused / Resumed / Trip Completed) ----
     Ordinary taps, buttons, accordions, map controls and toggles never speak. Each transition is
     announced once: callers pass a key that names the transition (booking id + the RTDB timestamp
     of that transition), and a key already spoken is ignored on every later snapshot refresh,
     reload included (kept for 12 h). A short per-event cooldown stops bursts. Respects mute. */
  var SPOKEN_KEY = "ehatud_voice_spoken", SPOKEN_TTL_MS = 12 * 3600 * 1000, COOLDOWN_MS = 4000;
  var METER_LINES = {
    started: "Meter started",
    paused: "Meter paused",
    resumed: "Meter resumed",
    completed: "Trip completed",
    arrivedStore: "Rider has arrived at the store",
    arrivedPickup: "Rider has arrived at the pickup point"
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
    // kind: started | paused | resumed | completed | arrivedStore | arrivedPickup. key: unique id of this transition.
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
    now: now, trustedNow: now, setServerOffset: setServerOffset, voice: voice, meter: meter, gps: gps, map: mapKit, sugoPickupText: sugoPickupText, cleanPlace: cleanPlace, sugoBoxesHTML: sugoBoxesHTML, chat: chat, creds: creds,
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

// Startup splash: hide shortly after the page has loaded (min ~450 ms so it does not flash).
(function () {
  "use strict";
  var started = Date.now();
  function hide() {
    var el = document.getElementById("eh-splash");
    if (!el || el.classList.contains("is-done")) return;
    setTimeout(function () {
      el.classList.add("is-done");
      setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 450);
    }, Math.max(0, 450 - (Date.now() - started)));
  }
  if (document.readyState === "complete") hide();
  else window.addEventListener("load", hide, { once: true });
  setTimeout(hide, 2500);
})();
