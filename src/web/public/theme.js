(function () {
  var key = "ctrl-theme";
  var mode = "auto";
  try {
    var saved = window.localStorage.getItem(key);
    if (saved === "light" || saved === "dark") mode = saved;
  } catch (error) {
    mode = "auto";
  }
  var root = document.documentElement;
  if (mode === "auto") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", mode);
  root.setAttribute("data-theme-mode", mode);
})();
