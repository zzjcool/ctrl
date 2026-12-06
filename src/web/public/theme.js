(function () {
  var key = "ctrl-theme";
  var mode = "auto";
  try {
    var saved = window.localStorage.getItem(key);
    if (saved === "light" || saved === "dark") mode = saved;
  } catch (error) {
    mode = "auto";
  }
  var paletteKey = "ctrl-palette";
  var palettes = ["terracotta", "forest", "dusk"];
  var palette = "candy";
  try {
    var savedPalette = window.localStorage.getItem(paletteKey);
    if (palettes.indexOf(savedPalette) >= 0) palette = savedPalette;
  } catch (error) {
    palette = "candy";
  }
  var root = document.documentElement;
  if (mode === "auto") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", mode);
  root.setAttribute("data-theme-mode", mode);
  if (palette === "candy") root.removeAttribute("data-palette");
  else root.setAttribute("data-palette", palette);
})();
