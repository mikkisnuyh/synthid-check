(function () {
  const isPlain = (v) => Object.prototype.toString.call(v) === "[object Object]";
  function exportForNode(api) {
    try { if (typeof module !== "undefined" && isPlain(module) && isPlain(module.exports)) module.exports = api; } catch {}
  }
  const existing = globalThis.SynthIDResolve;
  if (isPlain(existing) && typeof existing.fromElement === "function" &&
      typeof existing.fromPoint === "function" && typeof existing.readBlobUrl === "function") {
    exportForNode(existing); return;
  }

  const MAX_BLOB_BYTES = 200 * 1024 * 1024, SVG_NS = "http://www.w3.org/2000/svg";
  const MEDIA_TAGS = new Set(["img", "picture", "video", "audio", "source"]);
  const URL_RE = /url\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^)]*?))\s*\)/i;
  const safe = (fn, fb) => { try { return fn(); } catch { return fb; } };
  const isOverlay = (el) => safe(() => !!el?.closest?.("[data-synthid-picker]"), false);
  const srcOf = (el) => el.currentSrc || el.src || el.getAttribute("src") || "";
  const firstSrcsetUrl = (s) => {
    const m = /^[\t\n\f\r ,]*([^\t\n\f\r ]+)/.exec(String(s || ""));
    return m ? m[1].replace(/,+$/, "") : "";
  };

  function build(el, kind, rawUrl, hasSrcObject = false) {
    const raw = rawUrl ? String(rawUrl).trim() : "";
    const url = raw ? safe(() => new URL(raw, globalThis.document.baseURI).href, raw) : "";
    if (!url) return null;
    const isBlob = url.startsWith("blob:");
    return Object.defineProperty(
      { kind, url, isBlob, isMediaSource: isBlob && (kind === "video" || kind === "audio") && hasSrcObject },
      "element", { value: el },
    );
  }
  const fromImg = (img) => build(img, "image", srcOf(img));
  function fromSource(src) {
    const p = src?.parentElement, tag = p?.localName;
    if (tag === "picture") {
      const img = p.querySelector("img");
      return img ? fromImg(img) : build(p, "image", src.getAttribute("src") || firstSrcsetUrl(src.getAttribute("srcset")));
    }
    return tag === "video" || tag === "audio"
      ? build(p, tag, p.currentSrc || src.getAttribute("src"), !!p.srcObject) : null;
  }

  function mediaFromElement(el) {
    if (el?.nodeType !== 1) return null;
    const tag = el.localName, svg = el.namespaceURI === SVG_NS;
    if (svg ? tag !== "image" : !MEDIA_TAGS.has(tag)) return null;
    if (isOverlay(el)) return null;
    if (svg) return build(el, "image", el.getAttribute("href") || el.getAttribute("xlink:href"));
    if (tag === "img") return fromImg(el);
    if (tag === "picture") { const img = el.querySelector("img"); return img ? fromImg(img) : fromSource(el.querySelector("source")); }
    if (tag === "video" || tag === "audio")
      return build(el, tag, srcOf(el) || el.querySelector("source[src]")?.getAttribute("src"), !!el.srcObject);
    return fromSource(el);
  }

  function backgroundFrom(el) {
    for (let n = el, i = 0; n?.nodeType === 1 && i < 4; i++, n = n.parentElement) {
      if (isOverlay(n)) return null;
      const val = safe(() => globalThis.getComputedStyle(n).backgroundImage, "") || n.style?.backgroundImage || "";
      const m = val && val !== "none" && val.includes("url(") ? URL_RE.exec(val) : null;
      const hit = m && build(n, "image", (m[1] ?? m[2] ?? m[3] ?? "").replace(/\\(.)/g, "$1").trim());
      if (hit) return hit;
    }
    return null;
  }

  function fromStack(stack, startEl) {
    for (const node of stack) { if (!isOverlay(node)) { const hit = mediaFromElement(node); if (hit) return hit; } }
    return backgroundFrom(startEl || stack.find((n) => !isOverlay(n)));
  }

  function stackAt(x, y) {
    const doc = globalThis.document;
    if (typeof doc?.elementsFromPoint !== "function") return [];
    const out = [], seen = new Set();
    (function collect(scope, depth) {
      for (const el of safe(() => scope.elementsFromPoint(x, y) || [], [])) {
        if (!el || seen.has(el) || (scope !== doc && safe(() => el.getRootNode() !== scope, true))) continue;
        seen.add(el);
        const shadow = safe(() => el.shadowRoot, null);
        if (shadow && depth < 32 && typeof shadow.elementsFromPoint === "function") collect(shadow, depth + 1);
        out.push(el);
      }
    })(doc, 0);
    return out;
  }

  function fromElement(el) {
    if (!el || isOverlay(el)) return null;
    const direct = mediaFromElement(el);
    if (direct) return direct;
    const stack = safe(() => {
      const doc = globalThis.document;
      if (el === doc.documentElement || el === doc.body) return [];
      const r = el.getBoundingClientRect();
      if (!r || !(r.width > 0 || r.height > 0)) return [];
      const win = globalThis.window || globalThis;
      const vw = Number.isFinite(win.innerWidth) ? win.innerWidth : doc.documentElement.clientWidth;
      const vh = Number.isFinite(win.innerHeight) ? win.innerHeight : doc.documentElement.clientHeight;
      const l = Math.max(r.left, 0), t = Math.max(r.top, 0), ri = Math.min(r.left + r.width, vw), b = Math.min(r.top + r.height, vh);
      return ri > l && b > t ? stackAt((l + ri) / 2, (t + b) / 2) : [];
    }, []);
    return fromStack(stack, el);
  }

  const isLoadedImg = (el, url) =>
    el.localName === "img" && (el.currentSrc === url || el.src === url) && el.complete && el.naturalWidth > 0 && !isOverlay(el);

  function loadedImageFor(url) {
    const doc = globalThis.document;
    if (!doc) return null;
    for (const el of safe(() => doc.images || doc.querySelectorAll("img"), [])) if (isLoadedImg(el, url)) return el;
    const roots = [doc];
    for (let i = 0; i < roots.length && i < 500; i++) {
      if (i > 0) for (const el of safe(() => roots[i].querySelectorAll("img"), [])) if (isLoadedImg(el, url)) return el;
      for (const el of safe(() => roots[i].querySelectorAll("*"), [])) if (el.shadowRoot) roots.push(el.shadowRoot);
    }
    return null;
  }

  async function readBlobUrl(url) {
    let error;
    try {
      const res = await fetch(url);
      if (Number(res.headers?.get("content-length")) > MAX_BLOB_BYTES) return { ok: false, error: "too large" };
      const blob = await res.blob();
      return blob.size > MAX_BLOB_BYTES ? { ok: false, error: "too large" } : { ok: true, blob, type: blob.type };
    } catch (e) { error = String(e); }
    const img = loadedImageFor(url);
    if (!img) return { ok: false, error };
    try {
      const c = globalThis.document.createElement("canvas");
      c.width = img.naturalWidth; c.height = img.naturalHeight;
      c.getContext("2d").drawImage(img, 0, 0);
      const copy = await new Promise((r) => c.toBlob(r, "image/png"));
      if (copy?.size && copy.size <= MAX_BLOB_BYTES) return { ok: true, blob: copy, type: copy.type };
    } catch {}
    return { ok: false, error };
  }

  const api = { fromElement, fromPoint: (x, y) => fromStack(stackAt(x, y), null), readBlobUrl };
  globalThis.SynthIDResolve = api;
  exportForNode(api);
})();
