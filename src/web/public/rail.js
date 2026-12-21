(function () {
  function apply(open) {
    var root = document.documentElement;
    if (open) root.setAttribute("data-rail-open", "true");
    else root.removeAttribute("data-rail-open");
  }
  try {
    apply(window.localStorage.getItem("ctrl-rail") === "open");
  } catch (error) {
    apply(false);
  }
})();
