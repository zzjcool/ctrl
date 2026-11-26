(function () {
  function apply(hidden) {
    var root = document.documentElement;
    if (hidden) root.setAttribute("data-rail", "hidden");
    else root.removeAttribute("data-rail");
  }
  try {
    apply(window.localStorage.getItem("ctrl-rail") === "hidden");
  } catch (error) {
    apply(false);
  }
})();
