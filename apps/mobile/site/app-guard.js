// LONGYU MINE: a page opened before a new release asks for screen files that release replaced. When
// one cannot load, load the release once, instead of leaving an empty screen. Never more than once a
// minute, so a file that is really missing cannot make the page reload over and over.
(function () {
  "use strict";
  var KEY = "longyu-release-reload";
  function reloadOnce() {
    try {
      var last = Number(window.sessionStorage.getItem(KEY) || 0);
      if (Date.now() - last < 60000) return;
      window.sessionStorage.setItem(KEY, String(Date.now()));
    } catch (e) {
      /* storage blocked: reload anyway, the minute guard is a nicety */
    }
    window.location.reload();
  }
  var SCREEN = /\/_expo\/static\/js\//;
  window.addEventListener(
    "error",
    function (e) {
      var t = e.target;
      if (t && t.tagName === "SCRIPT" && SCREEN.test(t.src || "")) reloadOnce();
    },
    true,
  );
  window.addEventListener("unhandledrejection", function (e) {
    var r = e.reason;
    var text = String((r && (r.message || r)) || "");
    if (/Loading (module|chunk|bundle)|dynamically imported module|ChunkLoadError|Failed to load bundle/i.test(text)) reloadOnce();
  });
})();
