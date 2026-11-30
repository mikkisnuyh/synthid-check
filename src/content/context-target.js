"use strict";
/* Chrome only (Firefox has menus.getTargetElement): remembers the last real right-click's element in this frame, weakly. */
(function () {
  const existing = globalThis.SynthIDContextTarget;
  if (Object.prototype.toString.call(existing) === "[object Object]" && typeof existing.take === "function") return;
  let last = null;
  window.addEventListener("contextmenu", (e) => {
    if (!e.isTrusted) return;
    const path = typeof e.composedPath === "function" ? e.composedPath() : [];
    const target = path[0]?.nodeType === 1 ? path[0] : e.target;
    last = target?.nodeType === 1 ? new WeakRef(target) : null;
  }, true);
  globalThis.SynthIDContextTarget = {
    take() { const el = last?.deref(); last = null; return el?.isConnected ? el : null; },
  };
})();
