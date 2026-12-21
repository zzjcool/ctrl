(function () {
  function stored(local, key) {
    var raw = null;
    try {
      raw = local.getItem(key);
    } catch (error) {
      return null;
    }
    if (raw === null || raw === "") return null;
    var value = Number(raw);
    return Number.isFinite(value) ? value : null;
  }
  function within(value, track) {
    return value !== null && value >= track.min && value <= track.max;
  }
  function wide() {
    if (typeof window.matchMedia !== "function") return true;
    if (window.matchMedia("(max-width: 919px)").matches === true) return false;
    return window.matchMedia("(max-width: 1180px)").matches !== true;
  }
  try {
    var tracks = globalThis.CTRL_SPLIT_TRACKS;
    var root = document.documentElement;
    var local = window.localStorage;
    if (!Array.isArray(tracks) || !local || !root || !root.style || typeof root.style.setProperty !== "function") return;
    for (var index = 0; index < tracks.length; index += 1) {
      var track = tracks[index];
      if (track.prePaint !== true) continue;
      if (track.id === "rail" && (!wide() || root.getAttribute("data-rail-open") !== "true")) continue;
      var value = stored(local, track.storageKey);
      if (!within(value, track)) continue;
      for (var slot = 0; slot < track.vars.length; slot += 1) {
        root.style.setProperty(track.vars[slot], Math.round(value) + "px");
      }
    }
  } catch (error) {
    return;
  }
})();
