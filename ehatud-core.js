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
    var isOpen = false, sending = false, seenIds = null, sheet = null, listEl = null, inputEl = null, sendBtn = null, titleEl = null, headAvatar = null;
    var MAX_LEN = 500;

    function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
    function initials(name) {
      var parts = String(name || "").trim().split(/\s+/).filter(function (w) { return /[A-Za-z0-9\u00C0-\uFFFF]/.test(w); });
      if (!parts.length) return "?";
      var f = parts[0].charAt(0), l = parts.length > 1 ? parts[parts.length - 1].charAt(0) : "";
      return (f + l).toUpperCase();
    }
    function person(fn) {
      var p = (opts && typeof fn === "function" && fn()) || {};
      return { name: String(p.name || "").trim(), photo: String(p.photo || "").trim() };
    }
    // Fill a round avatar node: the photo, or the person's initials if there is none (or it fails to load).
    function paintAvatar(node, p) {
      node.textContent = ""; node.classList.remove("has-photo");
      var showInitials = function () { node.textContent = ""; node.classList.remove("has-photo"); node.appendChild(el("span", "eh-chat-initials", initials(p.name))); };
      if (p.photo) {
        var img = el("img"); img.alt = ""; img.decoding = "async"; img.src = p.photo;
        img.onerror = showInitials;
        node.classList.add("has-photo"); node.appendChild(img);
      } else showInitials();
    }
    function fmtTime(ms) { try { return new Date(ms).toLocaleTimeString("en-PH", { timeZone: "Asia/Manila", hour: "numeric", minute: "2-digit" }); } catch (e) { return ""; } }

    function buildSheet() {
      if (sheet || !document.body) return;
      sheet = el("div", "eh-chat-sheet hidden"); sheet.id = "eh-chat-sheet";
      sheet.setAttribute("role", "dialog"); sheet.setAttribute("aria-modal", "true"); sheet.setAttribute("aria-labelledby", "eh-chat-title");
      var panel = el("div", "eh-chat-panel");
      var head = el("div", "flex items-center justify-between gap-3 px-4 py-3 border-b border-slate-200");
      head.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:.75rem;padding:.75rem 1rem;border-bottom:1px solid #e2e8f0";
      // Header: the other person's round photo (or initials) + full name only.
      var hl = el("div", "eh-chat-peer"); hl.id = "eh-chat-peer";
      headAvatar = el("span", "eh-chat-avatar is-head"); headAvatar.id = "eh-chat-head-avatar"; headAvatar.setAttribute("aria-hidden", "true");
      titleEl = el("h3", "eh-chat-peer-name", "Messages"); titleEl.id = "eh-chat-title";
      hl.appendChild(headAvatar); hl.appendChild(titleEl);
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
      var me = person(opts.me), peer = person(opts.peer);
      if (!peer.name) peer.name = opts.role === "customer" ? "Rider" : "Customer";
      messages.forEach(function (m) {
        var mine = m.senderRole === opts.role;
        var row = el("div", "eh-chat-row " + (mine ? "is-mine" : "is-theirs"));
        var av = el("span", "eh-chat-avatar"); av.setAttribute("aria-hidden", "true");
        paintAvatar(av, mine ? me : peer);
        var b = el("div", "eh-chat-msg " + (mine ? "is-mine" : "is-theirs"));
        b.appendChild(document.createTextNode(m.text));
        var t = el("time", "", (mine ? "You" : (m.senderRole === "rider" ? "Rider" : "Customer")) + " • " + fmtTime(m.timestamp) + (m.pending ? " • sending" : ""));
        b.appendChild(t);
        row.appendChild(av); row.appendChild(b);
        listEl.appendChild(row);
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

    function paintHeader() {
      var p = person(opts.peer);
      if (!p.name) p.name = opts.role === "customer" ? "Rider" : "Customer";
      if (titleEl) titleEl.textContent = p.name;
      if (headAvatar) paintAvatar(headAvatar, p);
    }

    function openSheet() {
      if (!bookingId) return;
      buildSheet();
      isOpen = true;
      paintHeader();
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
      refreshPeople: function () { if (isOpen) { paintHeader(); renderList(); } },
      unread: unreadCount, isOpen: function () { return isOpen; }, boundId: function () { return bookingId; }
    };
  })();

  /* ---- In-app voice call (audio only) between the customer and the rider of an accepted trip ----
     Peer-to-peer WebRTC; signaling lives in RTDB at e_hatud/calls/{bookingId}:
       { callId, callerRole, callerId, status: ringing|connected|ended, createdAt, connectedAt?,
         endedAt?, endReason?, endedBy?, offer {type, sdp}, answer {type, sdp},
         callerCandidates/{push} {candidate, sdpMid, sdpMLineIndex},
         calleeCandidates/{push} {...} }
     Microphone only: getUserMedia({ audio: true, video: false }); no camera, no <video>.
     Either side hanging up/declining marks the call "ended" and removes the node shortly after;
     the peer connection and microphone tracks are closed at once. Unbinding the trip (completed /
     cancelled) ends any call. onDisconnect removes the node if a phone drops off mid-call. */
  var call = (function () {
    var ICE = [{ urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] }];
    var RING_TIMEOUT_MS = 45000, STALE_MS = 60000, END_LINGER_MS = 1600;
    var fb = null, opts = null, bookingId = null, nodeUnsub = null, lastNode = null;
    var state = "idle"; // idle | outgoing | incoming | connecting | connected | ended | error
    var callId = null, isCaller = false, pc = null, localStream = null, candUnsub = null, pendingCands = [], queuedLocal = [];
    var nodeReady = false, ringTimer = null, durTimer = null, connectedAt = 0, dropTimer = null, disc = null, closeTimer = null;
    var muted = false, speakerOn = false, ui = null, ringer = null;

    function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
    function path(sub) { return "e_hatud/calls/" + bookingId + (sub ? "/" + sub : ""); }
    function nodeRef(sub) { return fb.ref(fb.db(), path(sub)); }
    function mmss(ms) { var s = Math.max(0, Math.floor(ms / 1000)); return String(Math.floor(s / 60)).padStart(2, "0") + ":" + String(s % 60).padStart(2, "0"); }
    function iconBtn(id, cls, icon, label) {
      var b = el("button", "eh-call-btn " + cls); b.type = "button"; b.id = id;
      var i = el("i", "fa-solid " + icon); i.setAttribute("aria-hidden", "true");
      var circle = el("span", "eh-call-btn-circle"); circle.appendChild(i);
      b.appendChild(circle); b.appendChild(el("span", "eh-call-btn-label", label));
      b.setAttribute("aria-label", label);
      return b;
    }

    function buildUi() {
      if (ui || !document.body) return;
      var root = el("div", "eh-call hidden"); root.id = "eh-call";
      root.setAttribute("role", "dialog"); root.setAttribute("aria-modal", "true"); root.setAttribute("aria-labelledby", "eh-call-name");
      var card = el("div", "eh-call-card");
      var kicker = el("p", "eh-call-kicker"); kicker.innerHTML = '<i class="fa-solid fa-phone" aria-hidden="true"></i> E-Hatud Voice Call';
      var ring = el("div", "eh-call-avatar-ring");
      var photo = el("img", "eh-call-avatar"); photo.id = "eh-call-photo"; photo.alt = "";
      ring.appendChild(photo);
      var name = el("h2", "eh-call-name", ""); name.id = "eh-call-name";
      var status = el("p", "eh-call-status", ""); status.id = "eh-call-status"; status.setAttribute("aria-live", "polite");
      var timer = el("p", "eh-call-timer hidden", "00:00"); timer.id = "eh-call-timer";
      var err = el("p", "eh-call-error hidden", ""); err.id = "eh-call-error"; err.setAttribute("role", "alert");
      var tools = el("div", "eh-call-tools hidden"); tools.id = "eh-call-tools";
      var mute = iconBtn("eh-call-mute", "is-tool", "fa-microphone", "Mute");
      var speaker = iconBtn("eh-call-speaker", "is-tool", "fa-volume-low", "Speaker");
      tools.appendChild(mute); tools.appendChild(speaker);
      var actions = el("div", "eh-call-actions");
      var decline = iconBtn("eh-call-decline", "is-red", "fa-phone-slash", "Decline");
      var accept = iconBtn("eh-call-accept", "is-green", "fa-phone", "Accept");
      var end = iconBtn("eh-call-end", "is-red", "fa-phone-slash", "End Call");
      var close = el("button", "eh-call-close hidden", "Close"); close.type = "button"; close.id = "eh-call-close";
      actions.appendChild(decline); actions.appendChild(accept); actions.appendChild(end);
      var audio = el("audio"); audio.id = "eh-call-audio"; audio.autoplay = true; audio.setAttribute("playsinline", "");
      card.appendChild(kicker); card.appendChild(ring); card.appendChild(name); card.appendChild(status); card.appendChild(timer);
      card.appendChild(err); card.appendChild(tools); card.appendChild(actions); card.appendChild(close);
      root.appendChild(card); root.appendChild(audio);
      document.body.appendChild(root);
      ui = { root: root, photo: photo, name: name, status: status, timer: timer, err: err, tools: tools, mute: mute, speaker: speaker, decline: decline, accept: accept, end: end, close: close, audio: audio };
      accept.onclick = function () { accept_(); };
      decline.onclick = function () { finish("declined", { write: true, msg: "Call declined" }); };
      end.onclick = function () { finish(state === "outgoing" ? "cancelled" : "hangup", { write: true, msg: "Call ended" }); };
      mute.onclick = function () { setMuted(!muted); };
      speaker.onclick = function () { setSpeaker(!speakerOn); };
      close.onclick = function () { hideUi(); };
    }

    function peerInfo() {
      var p = (opts && typeof opts.peer === "function" && opts.peer()) || {};
      return { name: String(p.name || "E-Hatud user"), photo: String(p.photo || "") };
    }
    function show(view, statusText) {
      buildUi(); if (!ui) return;
      clearTimeout(closeTimer);
      var p = peerInfo();
      ui.name.textContent = p.name;
      if (p.photo) { if (ui.photo.getAttribute("src") !== p.photo) ui.photo.src = p.photo; ui.photo.classList.remove("is-empty"); }
      else { ui.photo.removeAttribute("src"); ui.photo.classList.add("is-empty"); }
      ui.photo.onerror = function () { ui.photo.removeAttribute("src"); ui.photo.classList.add("is-empty"); };
      ui.root.setAttribute("data-view", view);
      ui.status.textContent = statusText || "";
      ui.err.classList.add("hidden");
      ui.timer.classList.toggle("hidden", view !== "connected");
      ui.tools.classList.toggle("hidden", !(view === "connected" || view === "connecting"));
      ui.accept.classList.toggle("hidden", view !== "incoming");
      ui.decline.classList.toggle("hidden", view !== "incoming");
      ui.end.classList.toggle("hidden", !(view === "outgoing" || view === "connecting" || view === "connected"));
      ui.close.classList.toggle("hidden", view !== "error");
      ui.root.classList.remove("hidden");
      document.body.classList.add("eh-call-open");
    }
    function showError(msg) {
      show("error", "Call not started");
      ui.err.textContent = msg; ui.err.classList.remove("hidden");
    }
    function hideUi() {
      clearTimeout(closeTimer);
      if (ui) { ui.root.classList.add("hidden"); ui.root.setAttribute("data-view", "idle"); }
      document.body.classList.remove("eh-call-open");
      if (state === "ended" || state === "error") state = "idle";
    }

    /* Ring tones from WebAudio (no audio files): incoming = two-note alert + vibration;
       outgoing = soft ring-back. */
    var actx = null;
    function audioCtx() {
      try { if (!actx) { var C = W.AudioContext || W.webkitAudioContext; if (C) actx = new C(); } if (actx && actx.state === "suspended") actx.resume(); } catch (e) {}
      return actx;
    }
    function tone(freqs, start, dur, vol) {
      var c = audioCtx(); if (!c) return;
      freqs.forEach(function (f) {
        try {
          var o = c.createOscillator(), g = c.createGain();
          o.frequency.value = f; o.type = "sine";
          g.gain.setValueAtTime(0, c.currentTime + start);
          g.gain.linearRampToValueAtTime(vol, c.currentTime + start + 0.03);
          g.gain.setValueAtTime(vol, c.currentTime + start + dur - 0.05);
          g.gain.linearRampToValueAtTime(0, c.currentTime + start + dur);
          o.connect(g); g.connect(c.destination); o.start(c.currentTime + start); o.stop(c.currentTime + start + dur + 0.02);
        } catch (e) {}
      });
    }
    function startRinger(kind) {
      stopRinger();
      var beat = function () {
        if (kind === "incoming") {
          tone([784], 0, 0.22, 0.22); tone([988], 0.26, 0.22, 0.22); tone([784], 0.7, 0.22, 0.22); tone([988], 0.96, 0.22, 0.22);
          try { if (navigator.vibrate) navigator.vibrate([400, 200, 400]); } catch (e) {}
        } else {
          tone([440, 480], 0, 1.0, 0.06);
        }
      };
      beat();
      ringer = setInterval(beat, kind === "incoming" ? 2600 : 3000);
      W.__ehCallRinging = kind;
    }
    function stopRinger() {
      if (ringer) { clearInterval(ringer); ringer = null; }
      W.__ehCallRinging = null;
      try { if (navigator.vibrate) navigator.vibrate(0); } catch (e) {}
    }

    function micErrorMessage(e) {
      var n = e && e.name;
      if (n === "NotAllowedError" || n === "SecurityError" || n === "PermissionDeniedError")
        return "Microphone access is blocked. Allow the microphone for E-Hatud in your browser or phone settings, then try again.";
      if (n === "NotFoundError" || n === "DevicesNotFoundError") return "No microphone was found on this phone.";
      if (n === "NotReadableError" || n === "TrackStartError" || n === "AbortError") return "Your microphone is busy in another app. Close that app and try again.";
      return "Voice calls need microphone access and a secure (https) connection.";
    }
    async function getMic() {
      if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") {
        var e = new Error("unsupported"); e.name = "NotSupportedError"; throw e;
      }
      // Audio only: never request the camera.
      return navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    }

    function newPeer(sideName) {
      var p = new RTCPeerConnection({ iceServers: ICE });
      localStream.getAudioTracks().forEach(function (t) { p.addTrack(t, localStream); });
      p.onicecandidate = function (ev) {
        if (!ev.candidate) return;
        var c = { candidate: ev.candidate.candidate, sdpMid: ev.candidate.sdpMid == null ? null : ev.candidate.sdpMid, sdpMLineIndex: ev.candidate.sdpMLineIndex == null ? null : ev.candidate.sdpMLineIndex };
        if (!nodeReady) { queuedLocal.push(c); return; }
        pushCand(sideName, c);
      };
      p.ontrack = function (ev) {
        buildUi();
        var stream = (ev.streams && ev.streams[0]) || new MediaStream([ev.track]);
        if (ui.audio.srcObject !== stream) ui.audio.srcObject = stream;
        applySpeaker();
        var pl = ui.audio.play(); if (pl && pl.catch) pl.catch(function () {});
      };
      p.onconnectionstatechange = function () {
        var s = p.connectionState;
        if (p !== pc) return;
        if (s === "connected") {
          clearTimeout(dropTimer); dropTimer = null;
          if (state === "connected") ui.status.textContent = "Connected";
        } else if (s === "disconnected") {
          if (state === "connected") ui.status.textContent = "Reconnecting…";
          clearTimeout(dropTimer);
          dropTimer = setTimeout(function () { if (pc === p && p.connectionState !== "connected") finish("failed", { write: true, msg: "Call dropped" }); }, 12000);
        } else if (s === "failed") {
          finish("failed", { write: true, msg: "Call failed — weak connection" });
        }
      };
      return p;
    }
    function pushCand(sideName, c) {
      try { fb.push(nodeRef(sideName), c).catch(function () {}); } catch (e) {}
    }
    function flushLocal(sideName) { nodeReady = true; var q = queuedLocal; queuedLocal = []; q.forEach(function (c) { pushCand(sideName, c); }); }
    function listenRemoteCands(sideName) {
      if (candUnsub) { try { candUnsub(); } catch (e) {} }
      candUnsub = fb.onChildAdded(nodeRef(sideName), function (snap) {
        var v = snap.val(); if (!v || typeof v.candidate !== "string") return;
        var c = { candidate: v.candidate, sdpMid: v.sdpMid == null ? null : v.sdpMid, sdpMLineIndex: v.sdpMLineIndex == null ? null : v.sdpMLineIndex };
        if (pc && pc.remoteDescription) pc.addIceCandidate(c).catch(function () {});
        else pendingCands.push(c);
      }, function () {});
    }
    function flushRemote() { var q = pendingCands; pendingCands = []; q.forEach(function (c) { if (pc) pc.addIceCandidate(c).catch(function () {}); }); }

    function armDisconnect() {
      try { disc = fb.onDisconnect(nodeRef()); disc.remove(); } catch (e) { disc = null; }
    }

    async function start() {
      if (!fb || !fb.db() || !bookingId) { if (opts && opts.onError) opts.onError("Calls are available once a rider is assigned."); return; }
      if (state === "error" || state === "ended") hideUi();
      if (state !== "idle") { if (ui) ui.root.classList.remove("hidden"); return; }
      buildUi();
      state = "outgoing"; isCaller = true; callId = "c" + now() + Math.random().toString(36).slice(2, 7); nodeReady = false; queuedLocal = []; pendingCands = [];
      show("outgoing", "Calling…");
      try {
        localStream = await getMic();
      } catch (e) {
        cleanupLocal(); state = "error"; showError(micErrorMessage(e)); return;
      }
      if (state !== "outgoing") { cleanupLocal(); return; }
      try {
        pc = newPeer("callerCandidates");
        var offer = await pc.createOffer({ offerToReceiveAudio: true, offerToReceiveVideo: false });
        await pc.setLocalDescription(offer);
        var myCallId = callId, t = now();
        var node = { callId: myCallId, callerRole: opts.role, callerId: String((opts.myId && opts.myId()) || "").slice(0, 80), status: "ringing", createdAt: t, offer: { type: offer.type, sdp: offer.sdp } };
        var res = await fb.runTransaction(nodeRef(), function (cur) {
          if (cur && cur.status !== "ended" && (t - Number(cur.createdAt || 0)) < STALE_MS * 5) return; // a live call exists: abort
          return node;
        });
        if (!res.committed) {
          cleanupLocal(); state = "idle"; hideUi();
          if (lastNode && lastNode.status === "ringing" && lastNode.callerRole !== opts.role) onNode(lastNode);
          else if (opts.onError) opts.onError("A call is already in progress.");
          return;
        }
        if (state !== "outgoing" || callId !== myCallId) return;
        armDisconnect();
        flushLocal("callerCandidates");
        listenRemoteCands("calleeCandidates");
        ui.status.textContent = "Ringing…";
        startRinger("outgoing");
        clearTimeout(ringTimer);
        ringTimer = setTimeout(function () { if (state === "outgoing") finish("no_answer", { write: true, msg: "No answer" }); }, RING_TIMEOUT_MS);
      } catch (e) {
        finish("failed", { write: false, msg: "Couldn't start the call. Check your connection." });
      }
    }

    async function accept_() {
      if (state !== "incoming" || !lastNode || !lastNode.offer) return;
      var node = lastNode, myCallId = node.callId;
      stopRinger(); clearTimeout(ringTimer);
      state = "connecting"; isCaller = false; callId = myCallId; nodeReady = true; pendingCands = [];
      show("connecting", "Connecting…");
      try {
        localStream = await getMic();
      } catch (e) {
        var msg = micErrorMessage(e);
        await writeEnded("unavailable");
        cleanupLocal(); state = "error"; showError(msg); return;
      }
      if (state !== "connecting" || callId !== myCallId) { cleanupLocal(); return; }
      try {
        pc = newPeer("calleeCandidates");
        await pc.setRemoteDescription(node.offer);
        listenRemoteCands("callerCandidates");
        var answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        flushRemote();
        var t = now();
        await fb.update(nodeRef(), { answer: { type: answer.type, sdp: answer.sdp }, status: "connected", connectedAt: t });
        armDisconnect();
        setConnected(t);
      } catch (e) {
        finish("failed", { write: true, msg: "Couldn't connect the call." });
      }
    }

    function setConnected(at) {
      if (state === "connected") return;
      stopRinger(); clearTimeout(ringTimer);
      state = "connected"; connectedAt = Number(at) || now();
      show("connected", "Connected");
      setMuted(muted); setSpeaker(speakerOn);
      clearInterval(durTimer);
      var tick = function () { if (ui) ui.timer.textContent = mmss(now() - connectedAt); };
      tick(); durTimer = setInterval(tick, 1000);
    }

    function setMuted(m) {
      muted = Boolean(m);
      if (localStream) localStream.getAudioTracks().forEach(function (t) { t.enabled = !muted; });
      if (ui) {
        ui.mute.classList.toggle("is-on", muted);
        ui.mute.setAttribute("aria-pressed", muted ? "true" : "false");
        ui.mute.querySelector("i").className = "fa-solid " + (muted ? "fa-microphone-slash" : "fa-microphone");
        ui.mute.querySelector(".eh-call-btn-label").textContent = muted ? "Unmute" : "Mute";
        ui.mute.setAttribute("aria-label", muted ? "Unmute" : "Mute");
      }
    }
    /* Browsers cannot always choose earpiece vs loudspeaker. Speaker ON plays the call at full
       volume and, where the browser lists a "speaker" output (setSinkId), routes to it. */
    function applySpeaker() {
      if (!ui) return;
      ui.audio.volume = speakerOn ? 1 : 0.6;
      if (typeof ui.audio.setSinkId === "function" && navigator.mediaDevices && navigator.mediaDevices.enumerateDevices) {
        navigator.mediaDevices.enumerateDevices().then(function (list) {
          var outs = list.filter(function (d) { return d.kind === "audiooutput"; });
          var want = outs.find(function (d) { return speakerOn ? /speaker/i.test(d.label) : /earpiece|receiver|handset/i.test(d.label); });
          if (want) ui.audio.setSinkId(want.deviceId).catch(function () {});
          else if (!speakerOn) ui.audio.setSinkId("default").catch(function () {});
        }).catch(function () {});
      }
    }
    function setSpeaker(on) {
      speakerOn = Boolean(on);
      applySpeaker();
      if (ui) {
        ui.speaker.classList.toggle("is-on", speakerOn);
        ui.speaker.setAttribute("aria-pressed", speakerOn ? "true" : "false");
        ui.speaker.querySelector("i").className = "fa-solid " + (speakerOn ? "fa-volume-high" : "fa-volume-low");
      }
    }

    async function writeEnded(reason) {
      if (!fb || !bookingId) return;
      var bid = bookingId, cid = callId;
      try {
        await Promise.race([
          fb.update(nodeRef(), { status: "ended", endedAt: now(), endReason: String(reason).slice(0, 20), endedBy: opts.role }),
          new Promise(function (r) { setTimeout(r, 4000); })
        ]);
      } catch (e) {}
      // Remove the signaling node, unless a new call already replaced it.
      setTimeout(function () {
        try {
          fb.runTransaction(fb.ref(fb.db(), "e_hatud/calls/" + bid), function (cur) {
            if (cur && cur.callId && cur.callId !== cid) return; // newer call: keep
            return null;
          }).catch(function () {});
        } catch (e) {}
      }, 1200);
    }

    function cleanupLocal() {
      stopRinger();
      clearTimeout(ringTimer); clearInterval(durTimer); clearTimeout(dropTimer);
      ringTimer = durTimer = dropTimer = null;
      if (candUnsub) { try { candUnsub(); } catch (e) {} candUnsub = null; }
      if (disc) { try { disc.cancel(); } catch (e) {} disc = null; }
      if (pc) { try { pc.ontrack = pc.onicecandidate = pc.onconnectionstatechange = null; pc.close(); } catch (e) {} pc = null; }
      if (localStream) { localStream.getTracks().forEach(function (t) { try { t.stop(); } catch (e) {} }); }
      localStream = null;
      if (ui && ui.audio) { try { ui.audio.pause(); } catch (e) {} ui.audio.srcObject = null; }
      pendingCands = []; queuedLocal = []; nodeReady = false; muted = false; speakerOn = false;
    }

    // End the call locally (always) and, when write is set, tell the other phone and clean RTDB.
    function finish(reason, o) {
      o = o || {};
      if (state === "idle") return;
      var wasActive = state !== "error";
      if (o.write && callId) writeEnded(reason);
      cleanupLocal();
      callId = null; isCaller = false;
      if (!wasActive || o.silent) { state = "idle"; hideUi(); return; }
      state = "ended";
      if (ui) { show("ended", o.msg || "Call ended"); }
      closeTimer = setTimeout(hideUi, END_LINGER_MS);
    }

    function endMessage(n) {
      var r = n && n.endReason;
      if (r === "declined") return "Call declined";
      if (r === "no_answer") return state === "incoming" ? "Missed call" : "No answer";
      if (r === "unavailable") return "Couldn't connect — microphone unavailable";
      if (r === "trip_ended") return "Trip ended";
      if (r === "cancelled") return state === "incoming" ? "Missed call" : "Call ended";
      if (r === "failed") return "Call dropped";
      return "Call ended";
    }

    function onNode(n) {
      lastNode = n;
      if (!n) {
        if (state !== "idle" && state !== "error" && state !== "ended" && !(state === "outgoing" && !nodeReady)) finish("gone", { write: false, msg: "Call ended" });
        return;
      }
      var mine = n.callId && n.callId === callId;
      if (n.status === "ended") {
        if (mine && state !== "ended") finish(n.endReason || "hangup", { write: false, msg: endMessage(n) });
        else if (state === "incoming" && lastIncomingId === n.callId) finish(n.endReason || "hangup", { write: false, msg: endMessage(n) });
        return;
      }
      if (n.callerRole !== opts.role && n.status === "ringing" && state === "idle") {
        if (now() - Number(n.createdAt || 0) > STALE_MS) return;
        lastIncomingId = n.callId; callId = n.callId;
        state = "incoming"; isCaller = false;
        show("incoming", "Incoming voice call…");
        startRinger("incoming");
        clearTimeout(ringTimer);
        ringTimer = setTimeout(function () { if (state === "incoming") finish("no_answer", { write: false, msg: "Missed call" }); }, RING_TIMEOUT_MS + 5000);
        if (typeof opts.onIncoming === "function") { try { opts.onIncoming(); } catch (e) {} }
        return;
      }
      if (state === "incoming" && n.callId !== lastIncomingId) { finish("gone", { write: false, msg: "Missed call" }); return; }
      if (mine && isCaller && pc) {
        if (n.answer && !pc.remoteDescription) {
          pc.setRemoteDescription(n.answer).then(flushRemote).catch(function () {});
        }
        if (n.status === "connected") setConnected(n.connectedAt);
      }
    }
    var lastIncomingId = null;

    function bind(id) {
      id = id ? String(id) : null;
      if (id === bookingId) return;
      if (bookingId && state !== "idle") {
        // Trip completed / cancelled / switched: end the call and clean up its signaling node.
        finish("trip_ended", { write: true, msg: "Trip ended" });
      }
      if (nodeUnsub) { try { nodeUnsub(); } catch (e) {} nodeUnsub = null; }
      lastNode = null; lastIncomingId = null;
      // Not connected yet: stay unbound so the next render binds once the database is live.
      bookingId = (id && fb && fb.db()) ? id : null;
      if (!bookingId) return;
      var bound = id;
      nodeUnsub = fb.onValue(nodeRef(), function (snap) { if (bound === bookingId) onNode(snap.val()); }, function () {});
    }

    W.addEventListener("pagehide", function () { if (state !== "idle" && state !== "error" && state !== "ended") finish("hangup", { write: true, silent: true }); });

    return {
      init: function (firebaseFns, o) { fb = firebaseFns; opts = o || {}; if (document.body) buildUi(); else document.addEventListener("DOMContentLoaded", buildUi); },
      bind: bind, start: start,
      accept: function () { return accept_(); },
      hangup: function () { finish(state === "outgoing" ? "cancelled" : (state === "incoming" ? "declined" : "hangup"), { write: true, msg: state === "incoming" ? "Call declined" : "Call ended" }); },
      state: function () { return state; }, boundId: function () { return bookingId; },
      // Diagnostics for tests / support: never exposes the remote stream contents.
      debug: function () { return { state: state, callId: callId, isCaller: isCaller, pcState: pc ? pc.connectionState : null, micTracks: localStream ? localStream.getTracks().map(function (t) { return t.kind + ":" + t.readyState + ":" + (t.enabled ? "on" : "off"); }) : [], remote: !!(ui && ui.audio && ui.audio.srcObject), muted: muted, speakerOn: speakerOn }; }
    };
  })();

  /* ---- Credentials (no Firebase Auth: accounts live in RTDB) ----
     Passwords are never stored or shown in plain text. They are hashed in the browser with
     PBKDF2-SHA256 (120k iterations, 16-byte random salt) and kept at e_hatud/credentials/{accountId},
     which clients can read only one id at a time (no listing) and can write only to create it, or
     to replace a temporary password (mustChange: true -> false). The admin can issue a temporary
     password (shown once) that forces a new password at the next login. */
  // Writes to one RTDB location from this device must not overlap: a plain set()/update() on a booking
  // cancels any transaction still pending on it (the SDK rejects it with "set"). serial(key, fn) runs fn
  // after every earlier fn queued under the same key has settled, and returns fn's result.
  var serialChains = {};
  function serial(key, fn) {
    key = String(key);
    var prev = serialChains[key] || Promise.resolve();
    var run = prev.then(fn, fn);
    var tail = run.then(function () {}, function () {});
    serialChains[key] = tail;
    tail.then(function () { if (serialChains[key] === tail) delete serialChains[key]; });
    return run;
  }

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
    /* "Forgot Password?" without SMS: step 1 verifies the registered mobile number + full name
       against the account record; step 2 saves a new hashed password.
       o: { role: "passenger"|"rider", minLen, lookup(phoneDigits) -> {ok, rec}, save(rec, newPassword) -> Promise,
            onDone(phoneTyped) }   lookup's ok=false means the server could not be reached. */
    function normName(s) { return String(s || "").trim().replace(/\s+/g, " ").toLowerCase(); }
    function normPlate(s) { return String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, ""); }
    var resetFails = 0, resetLockUntil = 0;
    function openReset(o) {
      o = o || {};
      var isRider = o.role === "rider", minLen = o.minLen || (isRider ? 4 : 6);
      var old = document.getElementById("eh-reset-modal"); if (old) old.remove();
      var ov = document.createElement("div"); ov.id = "eh-reset-modal"; ov.className = "eh-reset";
      ov.setAttribute("role", "dialog"); ov.setAttribute("aria-modal", "true"); ov.setAttribute("aria-labelledby", "eh-reset-title");
      var card = document.createElement("div"); card.className = "eh-reset-card";
      var head = document.createElement("div"); head.className = "eh-reset-head";
      var title = document.createElement("h3"); title.id = "eh-reset-title"; title.textContent = "Forgot Password?";
      var close = document.createElement("button"); close.type = "button"; close.id = "eh-reset-close"; close.className = "eh-reset-x"; close.setAttribute("aria-label", "Close"); close.textContent = "×";
      head.appendChild(title); head.appendChild(close);
      var stepLbl = document.createElement("p"); stepLbl.id = "eh-reset-step"; stepLbl.className = "eh-reset-step";
      var body = document.createElement("div");
      card.appendChild(head); card.appendChild(stepLbl); card.appendChild(body);
      ov.appendChild(card); document.body.appendChild(ov);
      function done() { ov.remove(); document.removeEventListener("keydown", onKey); }
      function onKey(ev) { if (ev.key === "Escape") done(); }
      document.addEventListener("keydown", onKey);
      close.onclick = done;
      ov.addEventListener("click", function (ev) { if (ev.target === ov) done(); });

      function input(id, label, type, ph, auto) {
        var wrap = document.createElement("label"); wrap.className = "eh-reset-field";
        var l = document.createElement("span"); l.textContent = label;
        var i = document.createElement("input"); i.id = id; i.type = type; i.placeholder = ph; i.required = true; if (auto) i.autocomplete = auto;
        wrap.appendChild(l); wrap.appendChild(i);
        return { wrap: wrap, el: i };
      }
      function errorLine() { var p = document.createElement("p"); p.id = "eh-reset-error"; p.className = "eh-reset-error"; p.setAttribute("role", "alert"); return p; }
      function button(id, text) { var b = document.createElement("button"); b.type = "submit"; b.id = id; b.className = "eh-reset-btn"; b.textContent = text; return b; }

      function step1() {
        stepLbl.textContent = "Step 1 of 2 — Verify your account";
        body.textContent = "";
        var f = document.createElement("form"); f.noValidate = true;
        var hint = document.createElement("p"); hint.className = "eh-reset-hint";
        hint.textContent = "Enter the mobile number and full name you registered with.";
        var phone = input("eh-reset-phone", "Registered Mobile Number *", "tel", "09XX XXX XXXX", "tel");
        var name = input("eh-reset-name", "Registered Full Name *", "text", "e.g. " + (isRider ? "Kuya Jun Dela Cruz" : "Maria Santos"), "name");
        var err = errorLine(), go = button("eh-reset-verify", "Verify Account");
        [hint, phone.wrap, name.wrap, err, go].forEach(function (n) { f.appendChild(n); });
        body.appendChild(f);
        setTimeout(function () { try { phone.el.focus(); } catch (e) {} }, 50);
        f.onsubmit = async function (ev) {
          ev.preventDefault();
          err.textContent = "";
          if (Date.now() < resetLockUntil) { err.textContent = "Too many tries. Please wait " + Math.ceil((resetLockUntil - Date.now()) / 1000) + "s and try again."; return; }
          var digits = String(phone.el.value).replace(/\D/g, "");
          if (digits.length < 7 || !normName(name.el.value)) { err.textContent = "Please fill in all fields."; return; }
          go.disabled = true; go.textContent = "Checking…";
          try {
            var res = await o.lookup(digits);
            if (!res || !res.ok) { err.textContent = "Can't reach the server. Check your internet connection and try again."; return; }
            var rec = res.rec;
            if (!rec) { fail(); err.textContent = "No " + (isRider ? "rider" : "passenger") + " account found for this mobile number. Check the number, or create an account."; return; }
            var match = normName(rec.name) === normName(name.el.value);
            if (!match) { fail(); err.textContent = "The details don't match our records. Use the exact name you registered with."; return; }
            resetFails = 0;
            step2(rec, phone.el.value);
          } catch (e2) {
            err.textContent = "Something went wrong. Please try again.";
          } finally { go.disabled = false; go.textContent = "Verify Account"; }
        };
      }
      function fail() { resetFails += 1; if (resetFails >= 5) { resetFails = 0; resetLockUntil = Date.now() + 60000; } }

      function step2(rec, phoneTyped) {
        stepLbl.textContent = "Step 2 of 2 — Set a new Password";
        body.textContent = "";
        var f = document.createElement("form"); f.noValidate = true;
        var hint = document.createElement("p"); hint.className = "eh-reset-hint";
        hint.textContent = "Account verified: " + String(rec.name || "") + ". Choose a new password (" + minLen + "+ characters).";
        var a = input("eh-reset-new1", "New Password *", "password", "At least " + minLen + " characters", "new-password");
        var b = input("eh-reset-new2", "Confirm New Password *", "password", "Type it again", "new-password");
        var err = errorLine(), go = button("eh-reset-save", "Save New Password");
        [hint, a.wrap, b.wrap, err, go].forEach(function (n) { f.appendChild(n); });
        body.appendChild(f);
        setTimeout(function () { try { a.el.focus(); } catch (e) {} }, 50);
        f.onsubmit = async function (ev) {
          ev.preventDefault();
          err.textContent = "";
          var v = a.el.value;
          if (!v || !b.el.value) { err.textContent = "Enter and confirm your new password."; return; }
          if (v.length < minLen) { err.textContent = "Use at least " + minLen + " characters."; return; }
          if (/^(.)\1+$/.test(v) || ["123456", "1234567", "12345678", "654321", "password", "qwerty", "1234", "0000"].indexOf(v.toLowerCase()) >= 0) { err.textContent = "Too easy to guess. Choose another."; return; }
          if (v !== b.el.value) { err.textContent = "The two entries don't match."; return; }
          go.disabled = true; go.textContent = "Saving…";
          try {
            await o.save(rec, v);
            success(phoneTyped);
          } catch (e3) {
            err.textContent = "Couldn't save the new password. Check your connection and try again.";
            go.disabled = false; go.textContent = "Save New Password";
          }
        };
      }

      function success(phoneTyped) {
        stepLbl.textContent = "Done";
        body.textContent = "";
        var ok = document.createElement("div"); ok.className = "eh-reset-ok"; ok.id = "eh-reset-success";
        var icon = document.createElement("div"); icon.className = "eh-reset-ok-icon"; icon.textContent = "✓";
        var t = document.createElement("p"); t.className = "eh-reset-ok-title"; t.textContent = "Password updated!";
        var d = document.createElement("p"); d.className = "eh-reset-hint"; d.textContent = "Log in now with your mobile number and new password.";
        var back = document.createElement("button"); back.type = "button"; back.id = "eh-reset-back"; back.className = "eh-reset-btn"; back.textContent = "Back to Log In";
        back.onclick = function () { done(); if (typeof o.onDone === "function") o.onDone(phoneTyped); };
        [icon, t, d, back].forEach(function (n) { ok.appendChild(n); });
        body.appendChild(ok);
      }
      step1();
    }
    // One canonical form for Philippine mobile numbers, so "+63 917-123-4567", "639171234567",
    // "9171234567" and "0917 123 4567" are all the same number: "09171234567". Other inputs keep their digits.
    function normPhone(p) {
      var d = String(p == null ? "" : p).replace(/\D/g, "");
      if (d.length === 12 && d.slice(0, 2) === "63") return "0" + d.slice(2);
      if (d.length === 10 && d.charAt(0) === "9") return "0" + d;
      return d;
    }
    return { hash: hash, verify: verify, strip: strip, tempPassword: tempPassword, promptNewPassword: promptNewPassword, openReset: openReset, normName: normName, normPlate: normPlate, normPhone: normPhone, ALGO: ALGO };
  })();

  /* Rider income share: the admin sets 90, 95 or 100 % per rider (rider_accounts/<id>/incomePct).
   * Each completed trip records the rider's percentage at completion (bookings/<id>/riderIncomePct),
   * so a later change applies only to new trips. Trips without a record count as 100 %. */
  var income = (function () {
    var PCTS = [90, 95, 100];
    function norm(v) { var n = Number(v); return PCTS.indexOf(n) >= 0 ? n : 100; }
    function pct(acc) { return norm(acc && acc.incomePct); }
    function round2(n) { return Math.round(n * 100) / 100; }
    function fareOf(b) { return Number((b && (b.meterFare != null ? b.meterFare : b.fare != null ? b.fare : b.estimateFare)) || 0); }
    // The Area Operator of the rider's area gets half of E-Hatud's share (90 % rider: 5 % operator, 5 % admin),
    // recorded on the booking at completion (operatorId, operatorDue).
    function operatorDue(company) { return round2((Number(company) || 0) / 2); }
    function split(b) {
      var fare = fareOf(b), p = norm(b && b.riderIncomePct), rider = round2(fare * p / 100), company = round2(fare - rider);
      var op = b && b.operatorId && Number(b.operatorDue) > 0 ? Math.min(round2(Number(b.operatorDue)), company) : 0;
      return { fare: fare, pct: p, rider: rider, company: company, operator: op, admin: round2(company - op), operatorId: op ? String(b.operatorId) : null };
    }
    function peso(n) { var v = round2(Number(n) || 0); return "\u20b1" + v.toLocaleString("en-PH", { minimumFractionDigits: v % 1 ? 2 : 0, maximumFractionDigits: 2 }); }
    return { PCTS: PCTS, norm: norm, pct: pct, split: split, operatorDue: operatorDue, peso: peso };
  })();

  /* Service areas: one Area Operator per city/municipality. A booking's area is the city of its
   * pickup point (official barangay boundaries, else the nearest barangay within 3 km). */
  var areas = (function () {
    var LIST = ["El Salvador City", "Opol", "Alubijid", "Laguindingan", "Cagayan de Oro City"];
    function norm(v) { return LIST.indexOf(String(v || "")) >= 0 ? String(v) : null; }
    function ofCoords(c) {
      if (!c || typeof c.lat !== "number" || typeof c.lng !== "number" || !isFinite(c.lat) || !isFinite(c.lng)) return null;
      var B = W.EHatudBarangays;
      if (!B) return null;
      var hit = B.locate(c.lat, c.lng);
      if (hit) return norm(hit.city);
      var best = null, bestKm = 3;
      B.list.forEach(function (b) {
        var km = haversineKm({ lat: b.lat, lng: b.lng }, c);
        if (km < bestKm) { bestKm = km; best = b; }
      });
      return best ? norm(best.city) : null;
    }
    function ofBooking(b) { return (b && norm(b.area)) || ofCoords(b && b.pickupCoords); }
    // An Area Operator may hold several areas: operators/<uid>/area (the first) plus operators/<uid>/areas/<name> = true.
    function ofOperator(op) {
      var out = [], add = function (a) { a = norm(a); if (a && out.indexOf(a) < 0) out.push(a); };
      if (!op) return out;
      add(op.area);
      Object.keys(op.areas || {}).forEach(function (k) { if (op.areas[k] === true) add(k); });
      return out;
    }
    return { LIST: LIST, norm: norm, ofCoords: ofCoords, ofBooking: ofBooking, ofOperator: ofOperator };
  })();

  /* Safe mode: open any page with ?safe=1 to disable voice/updater/SW and wipe E-Hatud caches (for troubleshooting). */
  if (/[?&]safe=1/.test(location.search)) {
    W.EHatud = { now: now, trustedNow: now, setServerOffset: setServerOffset, meter: meter, gps: gps, map: mapKit, sugoPickupText: sugoPickupText, cleanPlace: cleanPlace, sugoBoxesHTML: sugoBoxesHTML, chat: chat, call: call, creds: creds, serial: serial, income: income, areas: areas,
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
    now: now, trustedNow: now, setServerOffset: setServerOffset, voice: voice, meter: meter, gps: gps, map: mapKit, sugoPickupText: sugoPickupText, cleanPlace: cleanPlace, sugoBoxesHTML: sugoBoxesHTML, chat: chat, call: call, creds: creds, serial: serial, income: income, areas: areas,
    updater: { init: function (o) { if (o && o.hasActiveTrip) hasActiveTrip = o.hasActiveTrip; buildUI(); }, onRemote: onRemote }
  };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", buildUI); else buildUI();
  if ("serviceWorker" in navigator) W.addEventListener("load", function () {
    navigator.serviceWorker.register("./sw.js", { scope: "./", updateViaCache: "none" }).then(function (reg) {
      // Re-check for a new deploy whenever the app comes back to the foreground (installed PWAs rarely reload).
      document.addEventListener("visibilitychange", function () { if (!document.hidden && reg && reg.update) reg.update().catch(function () {}); });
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
