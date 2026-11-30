(function () {
  const existing = globalThis.SynthIDPicker;
  if (Object.prototype.toString.call(existing) === "[object Object]" && typeof existing.start === "function") return;

  const HTML_NS = "http://www.w3.org/1999/xhtml";
  const SWALLOWED = ["mousedown", "mouseup", "pointerdown", "pointerup", "touchstart", "auxclick", "dblclick"];
  let active = null;

  function start() {
    if (active) return;
    const root = document.documentElement || document.body;
    if (!root) return;
    const dark = !!globalThis.matchMedia?.("(prefers-color-scheme: dark)").matches;
    const outline = document.createElementNS(HTML_NS, "div");
    outline.setAttribute("data-synthid-picker", "outline");
    outline.style.cssText =
      "position:fixed;left:0;top:0;pointer-events:none;display:none;box-sizing:border-box;margin:0;padding:0;z-index:2147483647;" +
      "border:2px solid " + (dark ? "#8ab4f8" : "#1a73e8") + ";border-radius:2px;background:" +
      (dark ? "rgba(138,180,248,0.18)" : "rgba(26,115,232,0.15)") + ";box-shadow:0 0 0 1px " +
      (dark ? "rgba(0,0,0,0.6)" : "rgba(255,255,255,0.8)") + ";";
    const hint = document.createElementNS(HTML_NS, "div");
    hint.setAttribute("data-synthid-picker", "hint");
    hint.textContent = "Click media to check with SynthID · Esc to cancel";
    hint.style.cssText =
      "position:fixed;top:12px;left:50%;transform:translateX(-50%);pointer-events:none;z-index:2147483647;" +
      "padding:8px 16px;border-radius:999px;margin:0;font:500 13px/1.3 system-ui,-apple-system,Segoe UI,sans-serif;" +
      "white-space:nowrap;box-shadow:0 2px 8px rgba(0,0,0,0.35);" +
      (dark ? "background:#202124;color:#e8eaed;border:1px solid #5f6368;" : "background:#fff;color:#202124;border:1px solid #dadce0;");
    root.append(outline, hint);

    let shown = false, lastKey = "";
    const hitAt = (e) => { try { return globalThis.SynthIDResolve.fromPoint(e.clientX, e.clientY); } catch { return null; } };
    const hideOutline = () => { if (shown) { outline.style.display = "none"; shown = false; } };
    const swallow = (e) => { e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation(); };

    function onMove(e) {
      const r = hitAt(e)?.element?.getBoundingClientRect();
      if (!r || (!r.width && !r.height)) return hideOutline();
      const key = `${r.left},${r.top},${r.width},${r.height}`;
      if (shown && key === lastKey) return;
      if (key !== lastKey) {
        outline.style.transform = `translate3d(${r.left}px,${r.top}px,0)`;
        outline.style.width = r.width + "px"; outline.style.height = r.height + "px";
        lastKey = key;
      }
      if (!shown) { outline.style.display = "block"; shown = true; }
    }
    function onMouseButton(e) {
      if (!e.isTrusted) return;
      // Don't preventDefault on touchstart or the tap's pick click is cancelled too.
      if (e.type === "touchstart") { e.stopPropagation(); e.stopImmediatePropagation(); return; }
      swallow(e);
    }
    function onClick(e) {
      if (!e.isTrusted) return;
      swallow(e);
      const hit = hitAt(e);
      const media = hit ? { kind: hit.kind, url: hit.url, isBlob: hit.isBlob, isMediaSource: hit.isMediaSource } : null;
      stop();
      browser.runtime.sendMessage({ type: "synthid:picked", media }).catch(() => {});
    }
    const onKey = (e) => { if (e.isTrusted && e.key === "Escape") { swallow(e); stop(); } };
    const onLeave = (e) => { if (e.isTrusted && (e.type !== "blur" || e.target === window)) stop(); };

    const listeners = [
      ["mousemove", onMove], ["click", onClick], ["keydown", onKey], ["scroll", hideOutline],
      ["pagehide", onLeave], ["blur", onLeave], ...SWALLOWED.map((t) => [t, onMouseButton]),
    ];
    function stop() {
      if (!active) return;
      for (const [type, fn] of listeners) window.removeEventListener(type, fn, true);
      outline.remove(); hint.remove(); active = null;
    }
    for (const [type, fn] of listeners) window.addEventListener(type, fn, true);
    active = { stop };
  }
  globalThis.SynthIDPicker = { start };
})();
