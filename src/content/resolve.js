(function () {
  const isPlainObject = (v) => Object.prototype.toString.call(v) === "[object Object]";

  // For the Node tests (CommonJS). In a page, "module" can be a named property (an element with
  // id="module"): only a real module object is written to, and nothing here may throw.
  function exportForNode(api) {
    try {
      if (typeof module === "undefined") return;
      const m = module;
      if (isPlainObject(m) && isPlainObject(m.exports)) m.exports = api;
    } catch (e) {}
  }

  // Only our own plain object counts: a page element named "SynthIDResolve" (window named
  // property) is not ours, and instanceof fails across realms.
  const existing = globalThis.SynthIDResolve;
  if (
    isPlainObject(existing) &&
    typeof existing.fromElement === "function" &&
    typeof existing.fromPoint === "function" &&
    typeof existing.readBlobUrl === "function"
  ) {
    exportForNode(existing);
    return;
  }

  // Same value as SynthIDMedia.MAX_BYTES (this script can't see the background's globals).
  const MAX_BLOB_BYTES = 200 * 1024 * 1024;
  const OVERLAY_SELECTOR = "[data-synthid-picker]";
  const SVG_NS = "http://www.w3.org/2000/svg";
  const MEDIA_TAGS = new Set(["img", "picture", "video", "audio", "source"]);

  function isOverlay(el) {
    try {
      return !!(el && el.closest && el.closest(OVERLAY_SELECTOR));
    } catch (e) {
      return false;
    }
  }

  function absolutize(raw) {
    if (!raw) return "";
    raw = String(raw).trim();
    if (!raw) return "";
    try {
      return new URL(raw, globalThis.document.baseURI).href;
    } catch (e) {
      return raw;
    }
  }

  // The first candidate's URL, as the HTML srcset parser reads it: commas inside a URL (query
  // strings, data: URLs) don't split it; only a URL's trailing commas end the candidate.
  function firstSrcsetUrl(srcset) {
    const s = String(srcset || "");
    const m = /^[\t\n\f\r ,]*([^\t\n\f\r ]+)/.exec(s);
    return m ? m[1].replace(/,+$/, "") : "";
  }

  function build(el, kind, rawUrl, extra) {
    const url = absolutize(rawUrl);
    if (!url) return null;
    const isBlob = url.startsWith("blob:");
    const isMediaSource =
      isBlob && (kind === "video" || kind === "audio") && !!(extra && extra.hasSrcObject);
    const out = { kind, url, isBlob, isMediaSource };
    Object.defineProperty(out, "element", {
      value: (extra && extra.rectEl) || el,
      enumerable: false,
    });
    return out;
  }

  function fromImg(img) {
    const raw = img.currentSrc || img.src || img.getAttribute("src") || "";
    return build(img, "image", raw);
  }

  function fromAv(el, kind) {
    let raw = el.currentSrc || el.src || el.getAttribute("src") || "";
    if (!raw) {
      const s = el.querySelector("source[src]");
      if (s) raw = s.getAttribute("src");
    }
    return build(el, kind, raw, { hasSrcObject: !!el.srcObject });
  }

  function fromSource(src) {
    const parent = src.parentElement;
    const ptag = parent && parent.localName;
    if (ptag === "picture") {
      const img = parent.querySelector("img");
      if (img) return fromImg(img);
      return build(parent, "image", src.getAttribute("src") || firstSrcsetUrl(src.getAttribute("srcset")));
    }
    if (ptag === "video" || ptag === "audio") {
      const raw = parent.currentSrc || src.getAttribute("src");
      return build(parent, ptag, raw, { hasSrcObject: !!parent.srcObject });
    }
    return null;
  }

  function mediaFromElement(el) {
    if (el?.nodeType !== 1) return null;
    const tag = el.localName;
    const svg = el.namespaceURI === SVG_NS;
    // Cheap tag check first: isOverlay() walks up the tree with closest().
    if (svg ? tag !== "image" : !MEDIA_TAGS.has(tag)) return null;
    if (isOverlay(el)) return null;
    if (svg) {
      const raw = el.getAttribute("href") || el.getAttribute("xlink:href");
      return build(el, "image", raw);
    }
    switch (tag) {
      case "img":
        return fromImg(el);
      case "picture": {
        const img = el.querySelector("img");
        if (img) return fromImg(img);
        const s = el.querySelector("source");
        return s ? fromSource(s) : null;
      }
      case "video":
        return fromAv(el, "video");
      case "audio":
        return fromAv(el, "audio");
      case "source":
        return fromSource(el);
      default:
        return null;
    }
  }

  const URL_RE = /url\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^)]*?))\s*\)/i;

  function parseBackgroundUrl(value) {
    if (!value || value === "none" || !value.includes("url(")) return "";
    const m = URL_RE.exec(value);
    if (!m) return "";
    const raw = m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3];
    return (raw || "").replace(/\\(.)/g, "$1").trim();
  }

  function backgroundFrom(el) {
    let node = el;
    for (let i = 0; node && node.nodeType === 1 && i < 4; i++, node = node.parentElement) {
      if (isOverlay(node)) return null;
      let value = "";
      try {
        value = globalThis.getComputedStyle(node).backgroundImage;
      } catch (e) {}
      if (!value && node.style) value = node.style.backgroundImage;
      const raw = parseBackgroundUrl(value);
      if (raw) {
        const hit = build(node, "image", raw);
        if (hit) return hit;
      }
    }
    return null;
  }

  function fromStack(stack, startEl) {
    for (const node of stack) {
      if (isOverlay(node)) continue;
      const hit = mediaFromElement(node);
      if (hit) return hit;
    }
    const first = startEl || stack.find((n) => !isOverlay(n));
    return first ? backgroundFrom(first) : null;
  }

  // The elements under a point, topmost first. A page's web components (open shadow roots) list
  // only their host; their own elements are added just before it.
  function stackAt(x, y) {
    const doc = globalThis.document;
    if (!doc || typeof doc.elementsFromPoint !== "function") return [];
    const out = [];
    const seen = new Set();
    function collect(scope, depth) {
      let list;
      try {
        list = scope.elementsFromPoint(x, y) || [];
      } catch (e) {
        return;
      }
      for (const el of list) {
        if (!el || seen.has(el)) continue;
        try {
          // A shadow root also lists its host and the host's ancestors: those belong to the outer scope.
          if (scope !== doc && el.getRootNode() !== scope) continue;
        } catch (e) {
          continue;
        }
        seen.add(el);
        let shadow = null;
        try {
          shadow = el.shadowRoot;
        } catch (e) {}
        if (shadow && depth < 32 && typeof shadow.elementsFromPoint === "function") collect(shadow, depth + 1);
        out.push(el);
      }
    }
    collect(doc, 0);
    return out;
  }

  function fromElement(el) {
    if (!el || isOverlay(el)) return null;
    const direct = mediaFromElement(el);
    if (direct) return direct;
    let stack = [];
    try {
      const doc = globalThis.document;
      // Not for the page itself (empty space was clicked): hit-testing its box would pick
      // whatever media is at the viewport's center.
      const pageRoot = el === doc.documentElement || el === doc.body;
      const r = el.getBoundingClientRect();
      if (!pageRoot && r && (r.width > 0 || r.height > 0)) {
        // Hit-test the visible part of the box: a big overlay's center can be off-screen.
        const win = globalThis.window || globalThis;
        const vw = Number.isFinite(win.innerWidth) ? win.innerWidth : doc.documentElement.clientWidth;
        const vh = Number.isFinite(win.innerHeight) ? win.innerHeight : doc.documentElement.clientHeight;
        const left = Math.max(r.left, 0);
        const top = Math.max(r.top, 0);
        const right = Math.min(r.left + r.width, vw);
        const bottom = Math.min(r.top + r.height, vh);
        if (right > left && bottom > top) stack = stackAt((left + right) / 2, (top + bottom) / 2);
      }
    } catch (e) {}
    for (const node of stack) {
      if (isOverlay(node)) continue;
      const hit = mediaFromElement(node);
      if (hit) return hit;
    }
    return backgroundFrom(el);
  }

  function fromPoint(x, y) {
    return fromStack(stackAt(x, y), null);
  }

  function isLoadedImage(el, url) {
    return (
      el.localName === "img" &&
      (el.currentSrc === url || el.src === url) &&
      el.complete &&
      el.naturalWidth > 0 &&
      !isOverlay(el)
    );
  }

  // A loaded <img> showing this URL, searching open shadow roots too.
  function loadedImageFor(url) {
    const doc = globalThis.document;
    if (!doc) return null;
    // Light DOM first (no full-tree walk); only then look for shadow roots.
    try {
      for (const el of doc.images || doc.querySelectorAll("img")) {
        if (isLoadedImage(el, url)) return el;
      }
    } catch (e) {}
    const roots = [doc];
    for (let i = 0; i < roots.length && i < 500; i++) {
      if (i > 0) {
        try {
          for (const el of roots[i].querySelectorAll("img")) {
            if (isLoadedImage(el, url)) return el;
          }
        } catch (e) {}
      }
      let nodes;
      try {
        nodes = roots[i].querySelectorAll("*");
      } catch (e) {
        continue;
      }
      for (const el of nodes) {
        if (el.shadowRoot) roots.push(el.shadowRoot);
      }
    }
    return null;
  }

  // Pages often revoke a blob: URL as soon as the image has loaded, so it can no
  // longer be fetched. The decoded image is still there: copy its pixels into a PNG. Lossless,
  // and the pixels are what SynthID checks. Returns null if the canvas is tainted or fails.
  async function captureImage(url) {
    const img = loadedImageFor(url);
    if (!img) return null;
    try {
      const canvas = globalThis.document.createElement("canvas");
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      canvas.getContext("2d").drawImage(img, 0, 0);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
      return blob && blob.size ? blob : null;
    } catch (e) {
      return null;
    }
  }

  async function readBlobUrl(url) {
    let error;
    try {
      const res = await fetch(url);
      // Skip downloading a blob that is known to be too large.
      if (Number(res.headers?.get("content-length")) > MAX_BLOB_BYTES) return { ok: false, error: "too large" };
      const blob = await res.blob();
      if (blob.size > MAX_BLOB_BYTES) return { ok: false, error: "too large" };
      return { ok: true, blob, type: blob.type };
    } catch (e) {
      error = String(e);
    }
    const copy = await captureImage(url);
    if (copy && copy.size <= MAX_BLOB_BYTES) return { ok: true, blob: copy, type: copy.type };
    return { ok: false, error };
  }

  const api = { fromElement, fromPoint, readBlobUrl };
  globalThis.SynthIDResolve = api;
  exportForNode(api);
})();
