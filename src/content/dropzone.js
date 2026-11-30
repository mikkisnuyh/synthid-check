/* Drop zone: shows a corner drop target while dragging an image; mouse listeners attach only while shown. */
(function () {
  "use strict";
  const existing = globalThis.SynthIDDropZone;
  if (Object.prototype.toString.call(existing) === "[object Object]" && typeof existing.hide === "function") return;
  // The registered script excludes synthid.com; a load into an open tab's frames can't.
  try { if (globalThis.location.origin === "https://synthid.com") return; } catch {}

  const HTML_NS = "http://www.w3.org/1999/xhtml", SVG_NS = "http://www.w3.org/2000/svg";
  const CORNERS = ["top-right", "bottom-right", "top-left", "bottom-left"], DEFAULT_CORNER = CORNERS[0];
  const LABEL = "Drop here to check with SynthID";
  const ZONE_W = 240, ZONE_H = 132, MARGIN = 16, MIN_W = 240, MIN_H = 160;
  const CSS = `
    :host { all: initial !important; display: block !important; }
    .zone {
      --bg: rgba(255,255,255,0.72); --fg: #1b1b1f; --accent: #1a73e8; --hover-bg: rgba(232,240,254,0.92);
      position: fixed; inset: auto; margin: 0; z-index: 2147483647; box-sizing: border-box;
      width: ${ZONE_W}px; height: ${ZONE_H}px; overflow: visible; padding: 12px; border-radius: 14px;
      display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 6px;
      border: 2px dashed var(--accent); background: var(--bg); color: var(--fg); opacity: 0.85;
      box-shadow: 0 6px 24px rgba(0,0,0,0.18); text-align: center; letter-spacing: normal;
      font: 500 14px/1.35 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      transition: opacity 120ms ease, transform 120ms ease, background-color 120ms ease;
    }
    .zone::backdrop { background: transparent; } .zone * { pointer-events: none; }
    .zone.over { opacity: 1; border-style: solid; background: var(--hover-bg); transform: scale(1.03); }
    .icon { width: 28px; height: 28px; color: var(--accent); }
    .hint { font-size: 12px; font-weight: 400; opacity: 0.8; }
    @media (prefers-color-scheme: dark) { .zone { --bg: rgba(38,39,43,0.72); --fg: #f1f2f5;
      --accent: #8ab4f8; --hover-bg: rgba(40,52,74,0.94); box-shadow: 0 6px 24px rgba(0,0,0,0.5); } }
    @media (prefers-reduced-motion: reduce) { .zone { transition: none; } .zone.over { transform: none; } }`;

  let host = null, zone = null, dragged = null, armed = false, isOver = false, mouseWatch = false;
  let generation = 0, showTimer = null, probe = null, cornerSetting = null, enabled = true, heardSetting = false;

  const isZone = (target) => host !== null && target === host;
  const rootEl = () => document.documentElement || document.body;
  const roomy = (a) => (a && a.right - a.left >= MIN_W && a.bottom - a.top >= MIN_H ? a : null);
  const removeProbe = () => { if (probe) { probe.observer.disconnect(); probe.el.remove(); probe = null; } };
  const contextValid = () => { try { return !!browser.runtime.id; } catch { return false; } };
  function mk(tag, attrs, text) {
    const node = document.createElementNS(tag === "svg" || tag === "path" ? SVG_NS : HTML_NS, tag);
    for (const [k, v] of Object.entries(attrs || {})) node.setAttribute(k, v);
    if (text) node.textContent = text;
    return node;
  }

  function getCorner() {
    if (cornerSetting) return cornerSetting;
    try {
      return (cornerSetting = browser.storage.sync.get({ dropZoneCorner: DEFAULT_CORNER })
        .then((s) => (CORNERS.includes(s.dropZoneCorner) ? s.dropZoneCorner : DEFAULT_CORNER), () => DEFAULT_CORNER));
    } catch { return (cornerSetting = Promise.resolve(DEFAULT_CORNER)); }
  }
  try {
    browser.storage.onChanged.addListener((c, area) => {
      if (area !== "sync" || !c) return;
      if ("dropZoneCorner" in c) cornerSetting = null;
      if (!("dropZone" in c)) return;
      heardSetting = true;
      if (!(enabled = c.dropZone.newValue !== false)) hide();
    });
  } catch {}

  function ensure() {
    if (host && zone) return true;
    try {
      const h = mk("div", { "data-synthid-picker": "dropzone" });
      const z = mk("div", { class: "zone", popover: "manual", role: "region", "aria-label": LABEL });
      const icon = mk("svg", { class: "icon", viewBox: "0 0 24 24", "aria-hidden": "true" });
      icon.appendChild(mk("path", {
        fill: "none", stroke: "currentColor", "stroke-width": "2",
        "stroke-linecap": "round", "stroke-linejoin": "round", d: "M12 4v11m0 0-4-4m4 4 4-4M5 19h14",
      }));
      z.append(icon, mk("div", null, LABEL), mk("div", { class: "hint" }, "Opens synthid.com in a new tab"));
      h.attachShadow({ mode: "closed" }).append(mk("style", null, CSS), z);
      host = h; zone = z;
      return true;
    } catch { return false; }
  }

  function visibleArea(cb) {
    const w = globalThis.innerWidth, h = globalThis.innerHeight;
    const vp = { left: 0, top: 0, right: Number.isFinite(w) ? w : 0, bottom: Number.isFinite(h) ? h : 0 };
    let top = false; try { top = window === window.top; } catch {}
    if (top || typeof globalThis.IntersectionObserver !== "function") return cb(roomy(vp));
    try {
      const el = mk("div", { "data-synthid-picker": "probe" });
      el.style.cssText =
        "all:initial !important;position:fixed !important;inset:0 !important;" +
        "opacity:0 !important;pointer-events:none !important;";
      const observer = new IntersectionObserver((entries) => {
        const e = entries[entries.length - 1];
        removeProbe();
        if (!e?.isIntersecting) return cb(null);
        const r = e.intersectionRect;
        cb(roomy({
          left: Math.max(r.left, 0), top: Math.max(r.top, 0),
          right: Math.min(r.right, vp.right), bottom: Math.min(r.bottom, vp.bottom),
        }));
      });
      probe = { el, observer }; rootEl().appendChild(el); observer.observe(el);
    } catch { removeProbe(); cb(roomy(vp)); }
  }

  function boxIn(area, corner) {
    const width = Math.min(ZONE_W, area.right - area.left - 2 * MARGIN);
    const left = corner.endsWith("left") ? area.left + MARGIN : area.right - MARGIN - width;
    const top = corner.startsWith("top") ? area.top + MARGIN : area.bottom - MARGIN - ZONE_H;
    return { left, top, width };
  }
  function show(area, point, corner) {
    if (!ensure()) return false;
    try {
      zone.classList.remove("over"); isOver = false;
      let b = boxIn(area, corner);
      if (point && point.x >= b.left && point.x <= b.left + b.width && point.y >= b.top && point.y <= b.top + ZONE_H) {
        b = boxIn(area, corner.replace(/^(top|bottom)/, (m) => (m === "top" ? "bottom" : "top")));
      }
      Object.assign(zone.style, {
        width: b.width + "px", left: b.left + "px", top: b.top + "px", right: "auto", bottom: "auto",
      });
      let parent = rootEl();
      try { const m = document.querySelectorAll("dialog:modal"); if (m.length) parent = m[m.length - 1]; } catch {}
      if (host.parentNode !== parent) parent.appendChild(host);
      try { if (!zone.matches(":popover-open")) zone.showPopover(); } catch {}
      return true;
    } catch { host?.remove(); return false; }
  }
  function hide() {
    generation++;
    clearTimeout(showTimer);
    showTimer = dragged = null; armed = isOver = false;
    removeProbe(); watchMouse(false);
    if (!host) return;
    try { if (zone.matches(":popover-open")) zone.hidePopover(); } catch {}
    host.remove();
  }

  function mediaForDrag(e) {
    const resolve = globalThis.SynthIDResolve;
    if (typeof resolve?.fromElement !== "function") return null;
    let hit = null;
    try {
      const first = e.composedPath?.()[0], target = first?.nodeType === 1 ? first : e.target;
      if (target?.nodeType !== 1) return null;
      if (["img", "picture", "image"].includes(target.localName)) hit = resolve.fromElement(target);
      else if (Array.from(e.dataTransfer?.types || []).includes("application/x-moz-nativeimage"))
        hit = resolve.fromPoint(e.clientX, e.clientY);
    } catch { return null; }
    if (!hit || hit.kind !== "image" || !hit.url || !/^(https?|data|blob):/i.test(hit.url)) return null;
    return { kind: hit.kind, url: hit.url, isBlob: hit.isBlob, isMediaSource: hit.isMediaSource };
  }
  function onDragStart(e) {
    if (!e.isTrusted) return;
    hide();
    if (!enabled) return;
    if (!contextValid()) { enabled = false; removeListeners(); return; }
    const media = mediaForDrag(e);
    if (!media) return;
    const point = { x: e.clientX, y: e.clientY }, gen = generation, cornerReady = getCorner();
    showTimer = setTimeout(() => {
      showTimer = null;
      if (gen !== generation || e.defaultPrevented) return;
      cornerReady.then((corner) => gen === generation && visibleArea((area) => {
        if (gen === generation && area && show(area, point, corner)) { dragged = media; watchMouse(true); }
      }));
    }, 0);
  }

  function dropEffectFor(dt) {
    const a = dt?.effectAllowed || "all";
    if (a === "none") return "none";
    return a === "all" || a === "uninitialized" || /copy/i.test(a) ? "copy" : /link/i.test(a) ? "link" : "move";
  }
  function onDragEnterOrOver(e) {
    if (!dragged || !zone || !e.isTrusted) return;
    const over = isZone(e.target);
    if (!over) armed = true;
    const next = over && armed;
    if (next !== isOver) { zone.classList.toggle("over", next); isOver = next; }
    if (!next) return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (e.dataTransfer) try { e.dataTransfer.dropEffect = dropEffectFor(e.dataTransfer); } catch {}
  }
  function onDragLeave(e) {
    if (dragged && zone && e.isTrusted && isZone(e.target)) { zone.classList.remove("over"); isOver = false; }
  }
  function onDrop(e) {
    if (!dragged || !e.isTrusted) return;
    if (!isZone(e.target)) return hide();
    e.preventDefault(); e.stopImmediatePropagation();
    const media = armed ? dragged : null;
    hide();
    if (!media) return;
    try { browser.runtime.sendMessage({ type: "synthid:dropped", media }).catch(() => {}); } catch {}
  }

  const onEnd = (e) => { if (e.isTrusted) hide(); };
  const onMouse = (e) => { if (dragged && e.isTrusted && (e.type === "mouseup" || e.buttons === 0)) hide(); };
  function watchMouse(on) {
    if (on === mouseWatch) return;
    mouseWatch = on;
    const m = on ? "addEventListener" : "removeEventListener";
    window[m]("mousemove", onMouse, true); window[m]("mouseup", onMouse, true);
  }
  const LISTENERS = [
    ["dragstart", onDragStart], ["dragenter", onDragEnterOrOver], ["dragover", onDragEnterOrOver],
    ["dragleave", onDragLeave], ["drop", onDrop], ["dragend", onEnd], ["pagehide", onEnd],
  ];
  const removeListeners = () => {
    for (const [type, fn] of LISTENERS) window.removeEventListener(type, fn, true);
    watchMouse(false);
  };
  for (const [type, fn] of LISTENERS) window.addEventListener(type, fn, true);

  // disable: the drop zone was turned off before this page could hear about it; turning it on resumes.
  // Once a change has been heard, this page is up to date and a late disable is stale.
  globalThis.SynthIDDropZone = { hide, disable: () => { if (!heardSetting) { enabled = false; hide(); } } };
})();
