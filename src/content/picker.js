(function () {
  // Only our own plain object counts: a page element named "SynthIDPicker" (window named property)
  // is not the picker, and instanceof fails across realms.
  const existing = globalThis.SynthIDPicker;
  if (Object.prototype.toString.call(existing) === "[object Object]" && typeof existing.start === "function") return;

  // Namespaced, so the elements are HTML (with .style) in XML and SVG documents too.
  const HTML_NS = "http://www.w3.org/1999/xhtml";
  // Pointer input around the pick click: the page must not react to it.
  const SWALLOWED = ["mousedown", "mouseup", "pointerdown", "pointerup", "touchstart", "auxclick", "dblclick"];

  let active = null;

  function start() {
    if (active) return;
    const root = document.documentElement || document.body;
    if (!root) return;

    const dark = !!(globalThis.matchMedia && globalThis.matchMedia("(prefers-color-scheme: dark)").matches);
    const accent = dark ? "#8ab4f8" : "#1a73e8";

    const outline = document.createElementNS(HTML_NS, "div");
    outline.setAttribute("data-synthid-picker", "outline");
    outline.style.cssText =
      "position:fixed;left:0;top:0;pointer-events:none;display:none;box-sizing:border-box;margin:0;padding:0;" +
      "z-index:2147483647;border:2px solid " + accent + ";border-radius:2px;" +
      "background:" + (dark ? "rgba(138,180,248,0.18)" : "rgba(26,115,232,0.15)") + ";" +
      "box-shadow:0 0 0 1px " + (dark ? "rgba(0,0,0,0.6)" : "rgba(255,255,255,0.8)") + ";";

    const hint = document.createElementNS(HTML_NS, "div");
    hint.setAttribute("data-synthid-picker", "hint");
    hint.textContent = "Click media to check with SynthID · Esc to cancel";
    hint.style.cssText =
      "position:fixed;top:12px;left:50%;transform:translateX(-50%);pointer-events:none;" +
      "z-index:2147483647;padding:8px 16px;border-radius:999px;margin:0;" +
      "font:500 13px/1.3 system-ui,-apple-system,Segoe UI,sans-serif;white-space:nowrap;" +
      "box-shadow:0 2px 8px rgba(0,0,0,0.35);" +
      (dark
        ? "background:#202124;color:#e8eaed;border:1px solid #5f6368;"
        : "background:#fff;color:#202124;border:1px solid #dadce0;");

    root.appendChild(outline);
    root.appendChild(hint);

    // Skip style writes when nothing changed (mousemove fires very often).
    let shown = false;
    let lastKey = "";

    function hideOutline() {
      if (!shown) return;
      outline.style.display = "none";
      shown = false;
    }

    function onMove(e) {
      let hit = null;
      try {
        hit = globalThis.SynthIDResolve.fromPoint(e.clientX, e.clientY);
      } catch (err) {}
      const el = hit && hit.element;
      if (!el) return hideOutline();
      const r = el.getBoundingClientRect();
      if (!r.width && !r.height) return hideOutline();
      const key = r.left + "," + r.top + "," + r.width + "," + r.height;
      if (shown && key === lastKey) return;
      if (key !== lastKey) {
        // A transform moves the outline without triggering layout.
        outline.style.transform = `translate3d(${r.left}px,${r.top}px,0)`;
        outline.style.width = r.width + "px";
        outline.style.height = r.height + "px";
        lastKey = key;
      }
      if (!shown) {
        outline.style.display = "block";
        shown = true;
      }
    }

    function swallow(e) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
    }

    // Pages can dispatch synthetic events; only real user input may pick or cancel.
    function onMouseButton(e) {
      if (!e.isTrusted) return;
      // A cancelled touchstart would also cancel the tap's click, which is the pick.
      if (e.type === "touchstart") {
        e.stopPropagation();
        e.stopImmediatePropagation();
        return;
      }
      swallow(e);
    }

    function onClick(e) {
      if (!e.isTrusted) return;
      swallow(e);
      let media = null;
      try {
        const hit = globalThis.SynthIDResolve.fromPoint(e.clientX, e.clientY);
        if (hit) {
          media = {
            kind: hit.kind,
            url: hit.url,
            isBlob: hit.isBlob,
            isMediaSource: hit.isMediaSource,
          };
        }
      } catch (err) {}
      stop();
      browser.runtime.sendMessage({ type: "synthid:picked", media }).catch(() => {});
    }

    function onKey(e) {
      if (!e.isTrusted) return;
      if (e.key === "Escape") {
        swallow(e);
        stop();
      }
    }

    // Leaving the page, or focus moving elsewhere (e.g. into a frame, where clicks never reach
    // this window), cancels: the picker must not stay armed with its listeners attached.
    function onLeave(e) {
      if (!e.isTrusted) return;
      // blur also fires for elements inside the page (capture phase); only the window's own counts.
      if (e.type === "blur" && e.target !== window) return;
      stop();
    }

    function stop() {
      if (!active) return;
      window.removeEventListener("mousemove", onMove, true);
      window.removeEventListener("click", onClick, true);
      window.removeEventListener("keydown", onKey, true);
      for (const type of SWALLOWED) window.removeEventListener(type, onMouseButton, true);
      window.removeEventListener("scroll", hideOutline, true);
      window.removeEventListener("pagehide", onLeave, true);
      window.removeEventListener("blur", onLeave, true);
      outline.remove();
      hint.remove();
      active = null;
    }

    window.addEventListener("mousemove", onMove, true);
    window.addEventListener("click", onClick, true);
    window.addEventListener("keydown", onKey, true);
    for (const type of SWALLOWED) window.addEventListener(type, onMouseButton, true);
    window.addEventListener("scroll", hideOutline, true);
    window.addEventListener("pagehide", onLeave, true);
    window.addEventListener("blur", onLeave, true);
    active = { stop };
  }

  globalThis.SynthIDPicker = { start };
})();
