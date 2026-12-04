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
  function within(value, bounds) {
    return value !== null && value >= bounds[0] && value <= bounds[1];
  }
  function wide() {
    if (typeof window.matchMedia !== "function") return true;
    return window.matchMedia("(max-width: 919px)").matches !== true;
  }
  try {
    var root = document.documentElement;
    var local = window.localStorage;
    if (!local || !root || !root.style || typeof root.style.setProperty !== "function") return;
    var rail = stored(local, "ctrl-rail-w");
    var pane = stored(local, "ctrl-pane-w");
    if (within(rail, [240, 420]) && wide() && root.getAttribute("data-rail") !== "hidden") {
      root.style.setProperty("--rail", Math.round(rail) + "px");
      root.style.setProperty("--rail-full", Math.round(rail) + "px");
    }
    if (within(pane, [360, 720])) root.style.setProperty("--pane", Math.round(pane) + "px");
  } catch (error) {
    return;
  }
})();
