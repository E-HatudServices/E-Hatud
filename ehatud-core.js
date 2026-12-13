/* E-Hatud shared core: voice cues, trusted clock, manual updater, SW registration. */
(function () {
  "use strict";
  var W = window, VKEY = "ehatud_voice_muted", AKEY = "ehatud_applied_version";

  /* Safe mode: open any page with ?safe=1 to disable voice/updater/SW and wipe E-Hatud caches (for troubleshooting). */
  if (/[?&]safe=1/.test(location.search)) {
    W.EHatud = { now: function () { return Date.now(); }, trustedNow: function () { return Date.now(); }, setServerOffset: function () {},
      voice: { muted: true, say: function () {}, toggle: function () {} }, updater: { init: function () {}, onRemote: function () {} } };
    if ("serviceWorker" in navigator) navigator.serviceWorker.getRegistrations().then(function (rs) { rs.forEach(function (r) { r.unregister(); }); });
    if (W.caches) caches.keys().then(function (ks) { ks.forEach(function (k) { caches.delete(k); }); });
    return;
  }

  /* ---- Trusted clock: server-anchored, monotonic via performance.now() ---- */
  var offsetMs = 0, anchorWall = Date.now(), anchorPerf = performance.now();
  function now() { return Math.round(anchorWall + offsetMs + (performance.now() - anchorPerf)); }
  function setServerOffset(ms) {
    var n = Number(ms); if (!isFinite(n)) return;
    anchorWall = Date.now(); anchorPerf = performance.now(); offsetMs = n;
  }

  /* ---- Voice cues (speechSynthesis) with persistent mute ---- */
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
    toggle: function () {
      voice.muted = !voice.muted;
      try { localStorage.setItem(VKEY, voice.muted ? "1" : "0"); } catch (e) {}
      if (voice.muted) { try { speechSynthesis.cancel(); } catch (e) {} } else voice.say("Voice on");
      renderMute();
      return voice.muted;
    }
  };

  var muteBtn, updBtn, remoteVersion = 0, hasActiveTrip = function () { return false; };
  function renderMute() {
    if (!muteBtn) return;
    muteBtn.textContent = voice.muted ? "\uD83D\uDD07" : "\uD83D\uDD0A";
    muteBtn.setAttribute("aria-label", voice.muted ? "Unmute voice" : "Mute voice");
    muteBtn.dataset.say = ""; // opt out of tap cue
  }
  function buildUI() {
    if (muteBtn) return;
    muteBtn = document.createElement("button");
    muteBtn.type = "button";
    muteBtn.style.cssText = "position:fixed;left:10px;bottom:calc(10px + env(safe-area-inset-bottom,0px));z-index:70;width:40px;height:40px;border-radius:50%;border:1px solid #cbd5e1;background:#fff;box-shadow:0 2px 8px rgba(0,0,0,.2);font-size:18px;line-height:1;cursor:pointer";
    muteBtn.onclick = function () { voice.toggle(); };
    document.body.appendChild(muteBtn); renderMute();

    updBtn = document.createElement("button");
    updBtn.type = "button"; updBtn.dataset.say = "Update available";
    updBtn.textContent = "\u2B07 Update Available \u2013 tap to update";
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
    if (show && !updBtn.dataset.announced) { updBtn.dataset.announced = "1"; voice.say("Update available"); }
  }
  async function applyUpdate() {
    if (hasActiveTrip()) { voice.say("Finish your current trip before updating."); alert("You have an active trip. Finish it first, then tap Update."); return; }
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
    now: now, trustedNow: now, setServerOffset: setServerOffset, voice: voice,
    updater: { init: function (o) { if (o && o.hasActiveTrip) hasActiveTrip = o.hasActiveTrip; buildUI(); }, onRemote: onRemote }
  };

  /* Tap cue for every clickable (opt out with data-say="") */
  var lastTap = 0;
  document.addEventListener("click", function (e) {
    var el = e.target.closest && e.target.closest("button,[role=button],a[onclick],[data-say]");
    if (!el || el.dataset.say === "") return;
    var t = performance.now(); if (t - lastTap < 300) return; lastTap = t;
    var label = el.dataset.say || el.getAttribute("aria-label") || (el.textContent || "").replace(/\s+/g, " ").trim();
    if (label && label.length <= 40) voice.say(label);
  }, true);

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", buildUI); else buildUI();
  if ("serviceWorker" in navigator) W.addEventListener("load", function () {
    navigator.serviceWorker.register("./sw.js", { scope: "./", updateViaCache: "none" }).then(function (reg) {
      // Re-check for a new deploy whenever the app comes back to the foreground (installed PWAs rarely reload).
      document.addEventListener("visibilitychange", function () { if (!document.hidden) reg.update().catch(function () {}); });
    }).catch(function () {});
  });
})();
