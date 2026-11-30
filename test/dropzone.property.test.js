"use strict";

const { test, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { JSDOM } = require("jsdom");
const { implForWrapper } = require("jsdom/lib/generated/idl/utils.js");
const { fc, runs } = require("./helpers/fc");

const read = (p) => readFileSync(join(__dirname, "../src/content", p), "utf8");
const RESOLVE_SRC = read("resolve.js");
const DROPZONE_SRC = read("dropzone.js");

const NATIVE_IMAGE = "application/x-moz-nativeimage";
const HOST = '[data-synthid-picker="dropzone"]';
const PROBE = '[data-synthid-picker="probe"]';
const CORNERS = ["top-right", "bottom-right", "top-left", "bottom-left"];
const ZONE_W = 240;
const ZONE_H = 132;
const MARGIN = 16;
const MIN_W = 240;
const MIN_H = 160;
const IMG_URL = "https://example.com/cat.png";
const IMG_HTML = `<img id="img" src="${IMG_URL}">`;

const activeDoms = new Set();
afterEach(() => {
  for (const dom of activeDoms) {
    try { dom.window.close(); } catch {}
  }
  activeDoms.clear();
});

function makeStorage(store = {}) {
  const s = {
    store: { ...store },
    gets: [],
    listeners: [],
    change: (c, a = "sync") => {
      for (const fn of s.listeners.slice()) fn(c, a);
    },
  };
  s.sync = { get: async (d) => (s.gets.push(d), { ...d, ...s.store }) };
  s.onChanged = { addListener: (fn) => s.listeners.push(fn) };
  return s;
}

function createWindow({ html = IMG_HTML, url = "https://example.com/page.html", width = 1024, height = 768, storage = makeStorage(), load = true, trackShadow = false, trackListeners = false, subframe = false } = {}) {
  const dom = new JSDOM(`<!doctype html><html><body>${subframe ? "" : html}</body></html>`, {
    url,
    runScripts: "outside-only",
  });
  activeDoms.add(dom);

  let w = dom.window;
  let ioQueue = [];
  if (subframe) {
    const iframe = dom.window.document.createElement("iframe");
    dom.window.document.body.appendChild(iframe);
    w = iframe.contentWindow;
    w.document.body.innerHTML = html;
    w.__ioQueue = ioQueue;
    w.__probes = [];
    w.IntersectionObserver = class {
      constructor(cb) { this.cb = cb; this.off = false; }
      observe(el) {
        w.__probes.push(el.getAttribute("data-synthid-picker"));
        ioQueue.push((entries) => { if (!this.off) this.cb(entries); });
      }
      disconnect() { this.off = true; }
    };
  }

  if (trackShadow) {
    const origAttach = w.Element.prototype.attachShadow;
    w.Element.prototype.attachShadow = function (init) {
      const root = origAttach.call(this, init);
      if (this.getAttribute("data-synthid-picker") === "dropzone") w.__shadowRoot = root;
      return root;
    };
  }

  if (trackListeners) {
    const active = new Map();
    w.__activeListeners = active;
    const origAdd = w.addEventListener.bind(w);
    const origRemove = w.removeEventListener.bind(w);
    w.addEventListener = (type, fn, opts) => {
      if (!active.has(type)) active.set(type, new Set());
      active.get(type).add(fn);
      return origAdd(type, fn, opts);
    };
    w.removeEventListener = (type, fn, opts) => {
      active.get(type)?.delete(fn);
      return origRemove(type, fn, opts);
    };
  }

  const messages = [];
  w.__messages = messages;
  w.browser = {
    runtime: {
      id: "synthid-check@test",
      sendMessage: (m) => (messages.push(m), Promise.resolve()),
    },
    ...(storage !== undefined && { storage }),
  };
  Object.defineProperties(w, {
    innerWidth: { value: width, configurable: true },
    innerHeight: { value: height, configurable: true },
  });
  w.eval(RESOLVE_SRC);
  if (load) w.eval(DROPZONE_SRC);

  return {
    dom,
    w,
    messages,
    storage,
    flushIO: (isIntersecting, rect) => {
      const q = ioQueue.splice(0);
      for (const emit of q) emit([{ isIntersecting, intersectionRect: rect }]);
    },
    close: () => {
      activeDoms.delete(dom);
      try { dom.window.close(); } catch {}
    },
  };
}

const trusted = (e) => ((implForWrapper(e).isTrusted = true), e);
const dispatchTrusted = (t, e) => (implForWrapper(t) || t)._dispatch(implForWrapper(trusted(e)));
const hostEl = (w) => w.document.querySelector(HOST);
const byId = (w, id) => w.document.getElementById(id);
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

function fire(w, target, type, { types, effectAllowed, buttons = 0, clientX = 10, clientY = 10, isTrusted = true, composed = false } = {}) {
  const e = new w.MouseEvent(type, { bubbles: true, composed, cancelable: true, clientX, clientY, buttons });
  if (types !== undefined || effectAllowed !== undefined) {
    Object.defineProperty(e, "dataTransfer", {
      value: { types: types || [], effectAllowed: effectAllowed || "uninitialized", dropEffect: "none" },
    });
  }
  if (isTrusted === false) target.dispatchEvent(e);
  else dispatchTrusted(target, e);
  return e;
}

async function startDrag(w, sel = "#img", opts) {
  const e = fire(w, w.document.querySelector(sel), "dragstart", opts);
  await tick();
  return e;
}

function expectedBox(area, point, corner) {
  const boxIn = (a, c) => {
    const width = Math.min(ZONE_W, a.right - a.left - 2 * MARGIN);
    const left = c.endsWith("left") ? a.left + MARGIN : a.right - MARGIN - width;
    const top = c.startsWith("top") ? a.top + MARGIN : a.bottom - MARGIN - ZONE_H;
    return { left, top, width };
  };
  let b = boxIn(area, corner);
  if (point && point.x >= b.left && point.x <= b.left + b.width && point.y >= b.top && point.y <= b.top + ZONE_H) {
    b = boxIn(area, corner.replace(/^(top|bottom)/, (m) => (m === "top" ? "bottom" : "top")));
  }
  return b;
}

// ---------------------------------------------------------------------------
// Properties
// ---------------------------------------------------------------------------

test("[b797523] dropping on the zone never sends unless armed by a trusted non-zone enter/over, and always swallows the drop", async () => {
  const stepArb = fc.constantFrom(
    "enter-page", "over-page", "untrusted-over-page",
    "enter-zone", "over-zone", "leave-zone", "untrusted-drop-zone", "restart-drag",
  );
  await fc.assert(
    fc.asyncProperty(fc.array(stepArb, { maxLength: 12 }), async (steps) => {
      const ctx = createWindow({ html: `${IMG_HTML}<div id="other"></div>` });
      try {
        const { w, messages } = ctx;
        let pageDrops = 0;
        w.addEventListener("drop", () => pageDrops++);
        await startDrag(w);
        assert.ok(hostEl(w));

        let armed = false;
        for (const step of steps) {
          const host = hostEl(w);
          const other = byId(w, "other");
          if (step === "enter-page") {
            fire(w, other, "dragenter", { types: [] });
            armed = true;
          } else if (step === "over-page") {
            fire(w, other, "dragover", { types: [] });
            armed = true;
          } else if (step === "untrusted-over-page") {
            fire(w, other, "dragover", { types: [], isTrusted: false });
          } else if (step === "enter-zone") {
            const ev = fire(w, host, "dragenter", { types: [], effectAllowed: "all" });
            assert.equal(ev.defaultPrevented, armed);
          } else if (step === "over-zone") {
            const ev = fire(w, host, "dragover", { types: [], effectAllowed: "all" });
            assert.equal(ev.defaultPrevented, armed);
          } else if (step === "leave-zone") {
            fire(w, host, "dragleave");
          } else if (step === "untrusted-drop-zone") {
            const ev = fire(w, host, "drop", { isTrusted: false });
            assert.equal(ev.defaultPrevented, false);
            assert.ok(hostEl(w), "untrusted drop must not hide zone");
            assert.equal(messages.length, 0);
          } else if (step === "restart-drag") {
            await startDrag(w);
            armed = false;
            assert.ok(hostEl(w));
          }
        }

        const pageDropsBefore = pageDrops;
        const dropEv = fire(w, hostEl(w), "drop");
        assert.equal(dropEv.defaultPrevented, true, "drop on zone is always swallowed");
        assert.equal(pageDrops, pageDropsBefore, "drop on zone never reaches page");
        assert.equal(hostEl(w), null, "zone is removed on drop");
        assert.equal(messages.length, armed ? 1 : 0);
      } finally {
        ctx.close();
      }
    }),
    runs(20),
  );
});

test("[b797523,0e195aa,1c78385] subframe intersection clamping and same-side vertical flip keep the zone inside roomy areas and off the pointer", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.record({
        vpW: fc.integer({ min: 100, max: 1400 }),
        vpH: fc.integer({ min: 100, max: 1200 }),
        rLeft: fc.integer({ min: -200, max: 400 }),
        rTop: fc.integer({ min: -200, max: 400 }),
        rW: fc.integer({ min: 0, max: 1600 }),
        rH: fc.integer({ min: 0, max: 1400 }),
        intersecting: fc.boolean(),
        corner: fc.constantFrom(...CORNERS),
        px: fc.integer({ min: -50, max: 1450 }),
        py: fc.integer({ min: -50, max: 1250 }),
      }),
      async ({ vpW, vpH, rLeft, rTop, rW, rH, intersecting, corner, px, py }) => {
        const storage = makeStorage({ dropZoneCorner: corner });
        const ctx = createWindow({ width: vpW, height: vpH, storage, trackShadow: true, subframe: true });
        try {
          const { w, flushIO } = ctx;
          fire(w, byId(w, "img"), "dragstart", { clientX: px, clientY: py });
          await tick();
          flushIO(intersecting, { left: rLeft, top: rTop, right: rLeft + rW, bottom: rTop + rH });

          assert.equal(w.document.querySelector(PROBE), null, "probe always removed");

          const clamped = intersecting ? {
            left: Math.max(rLeft, 0),
            top: Math.max(rTop, 0),
            right: Math.min(rLeft + rW, vpW),
            bottom: Math.min(rTop + rH, vpH),
          } : null;
          const isRoomy = Boolean(clamped && clamped.right - clamped.left >= MIN_W && clamped.bottom - clamped.top >= MIN_H);

          const host = hostEl(w);
          assert.equal(Boolean(host), isRoomy);
          if (!isRoomy) return;

          const zone = w.__shadowRoot.querySelector(".zone");
          const exp = expectedBox(clamped, { x: px, y: py }, corner);
          assert.equal(zone.style.left, exp.left + "px");
          assert.equal(zone.style.top, exp.top + "px");
          assert.equal(zone.style.width, exp.width + "px");
          assert.equal(zone.style.right, "auto");
          assert.equal(zone.style.bottom, "auto");

          assert.ok(exp.left >= clamped.left && exp.left + exp.width <= clamped.right);
          assert.ok(exp.top >= clamped.top && exp.top + ZONE_H <= clamped.bottom);
          if (clamped.bottom - clamped.top >= 2 * ZONE_H + 2 * MARGIN) {
            const insideFinal = px >= exp.left && px <= exp.left + exp.width && py >= exp.top && py <= exp.top + ZONE_H;
            assert.equal(insideFinal, false, "flipped box must not cover start pointer when tall enough");
          }
        } finally {
          ctx.close();
        }
      },
    ),
    runs(25),
  );
});

test("[b797523] stale setTimeout, getCorner, and IntersectionObserver callbacks never revive a cancelled or superseded drag", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom("before-timer", "while-getCorner", "while-io"),
      fc.constantFrom("hide", "dragend", "pagehide", "supersede"),
      async (stage, action) => {
        let resolveCorner1, resolveCorner2;
        let getCount = 0;
        const storage = makeStorage();
        storage.sync.get = () => {
          getCount++;
          return new Promise((r) => {
            if (getCount === 1) resolveCorner1 = () => r({ dropZoneCorner: "top-right" });
            else resolveCorner2 = () => r({ dropZoneCorner: "bottom-left" });
          });
        };
        const html = `<img id="img1" src="https://example.com/1.png"><img id="img2" src="https://example.com/2.png">`;
        const ctx = createWindow({ html, width: 1000, height: 800, storage, subframe: true });
        try {
          const { w, messages, flushIO } = ctx;
          const doAction = () => {
            if (action === "hide") w.SynthIDDropZone.hide();
            else if (action === "dragend") fire(w, byId(w, "img1"), "dragend");
            else if (action === "pagehide") dispatchTrusted(w, new w.Event("pagehide"));
            else fire(w, byId(w, "img2"), "dragstart");
          };

          fire(w, byId(w, "img1"), "dragstart");
          if (stage === "before-timer") {
            doAction();
            await tick();
            resolveCorner1?.();
            await tick();
            flushIO(true, { left: 0, top: 0, right: 800, bottom: 600 });
          } else if (stage === "while-getCorner") {
            await tick();
            doAction();
            resolveCorner1();
            await tick();
            flushIO(true, { left: 0, top: 0, right: 800, bottom: 600 });
          } else {
            await tick();
            resolveCorner1();
            await tick();
            doAction();
            await tick();
            resolveCorner2?.();
            await tick();
            flushIO(true, { left: 0, top: 0, right: 800, bottom: 600 });
          }

          if (action === "supersede") {
            // Note: getCorner() caches cornerSetting on drag 1, so drag 2 reuses cornerSetting!
            await tick();
            flushIO(true, { left: 0, top: 0, right: 800, bottom: 600 });
            assert.ok(hostEl(w), "superseding drag shows zone");
            fire(w, w.document.body, "dragover", { types: [] });
            fire(w, hostEl(w), "drop");
            assert.deepEqual(JSON.parse(JSON.stringify(messages)), [
              { type: "synthid:dropped", media: { kind: "image", url: "https://example.com/2.png", isBlob: false, isMediaSource: false } },
            ]);
          } else {
            assert.equal(hostEl(w), null, "cancelled drag never shows zone");
            assert.equal(w.document.querySelector(PROBE), null, "probe cleaned up");
          }
        } finally {
          ctx.close();
        }
      },
    ),
    runs(20),
  );
});

test("[b797523] host is a plain div with shadow-internal popover, mounted inside the topmost modal dialog when present", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.boolean(), { minLength: 0, maxLength: 3 }),
      async (modalFlags) => {
        const dialogs = modalFlags.map((_, i) => `<dialog id="d${i}"></dialog>`).join("");
        const ctx = createWindow({ html: `${IMG_HTML}${dialogs}`, trackShadow: true });
        try {
          const { w } = ctx;
          let expectedParent = w.document.documentElement;
          modalFlags.forEach((isModal, i) => {
            const d = byId(w, `d${i}`);
            if (isModal) {
              // jsdom doesn't implement showModal/:modal fully; stub showModal or querySelectorAll if needed
              d.setAttribute("open", "");
              expectedParent = d;
            }
          });
          // Ensure :modal selector matches the flagged modal dialogs in jsdom if supported, else check non-modal path
          const modals = modalFlags.map((m, i) => (m ? byId(w, `d${i}`) : null)).filter(Boolean);
          const origQSA = w.document.querySelectorAll.bind(w.document);
          w.document.querySelectorAll = (sel) => (sel === "dialog:modal" ? modals : origQSA(sel));

          await startDrag(w);
          const host = hostEl(w);
          assert.ok(host);
          assert.equal(host.localName, "div");
          assert.equal(host.shadowRoot, null);
          assert.equal(host.hasAttribute("popover"), false);
          assert.equal(host.parentNode, expectedParent);
          const zone = w.__shadowRoot.querySelector(".zone");
          assert.equal(zone.getAttribute("popover"), "manual");
        } finally {
          ctx.close();
        }
      },
    ),
    runs(15),
  );
});

test("[b797523] only http(s), data, and blob URLs show the zone, including images inside open shadow roots", async () => {
  const validSchemes = fc.constantFrom("http://example.com/a.png", "https://example.com/a.png", "HTTPS://EXAMPLE.COM/A.PNG", "data:image/png;base64,AAAA", "blob:https://example.com/123");
  const invalidSchemes = fc.constantFrom("file:///tmp/a.png", "about:blank", "ftp://example.com/a.png", "javascript:void(0)", "chrome://favicon/a.png", "moz-extension://id/a.png", "");
  const urlArb = fc.oneof(
    validSchemes.map((u) => ({ url: u, valid: true })),
    invalidSchemes.map((u) => ({ url: u, valid: false })),
  );

  await fc.assert(
    fc.asyncProperty(urlArb, fc.integer({ min: 0, max: 3 }), async ({ url, valid }, shadowDepth) => {
      const ctx = createWindow({ html: `<div id="mount"></div>` });
      try {
        const { w } = ctx;
        let container = byId(w, "mount");
        for (let i = 0; i < shadowDepth; i++) {
          const host = w.document.createElement("div");
          container.appendChild(host);
          container = host.attachShadow({ mode: "open" });
        }
        const img = w.document.createElement("img");
        if (url) img.setAttribute("src", url);
        container.appendChild(img);

        fire(w, img, "dragstart", { composed: true });
        await tick();
        assert.equal(Boolean(hostEl(w)), valid, `depth=${shadowDepth} url=${url}`);
      } finally {
        ctx.close();
      }
    }),
    runs(25),
  );
});

test("[b797523,bf5e325] trusted dragend/pagehide/mouseup/zero-button mousemove hide the zone and detach mouse listeners; untrusted ones never do", async () => {
  const keepStep = fc.constantFrom(
    { type: "dragend", isTrusted: false },
    { type: "pagehide", isTrusted: false },
    { type: "mouseup", isTrusted: false, buttons: 0 },
    { type: "mousemove", isTrusted: false, buttons: 0 },
    { type: "mousemove", isTrusted: true, buttons: 1 },
    { type: "mousemove", isTrusted: true, buttons: 2 },
  );
  const hideStep = fc.constantFrom(
    { type: "dragend", isTrusted: true },
    { type: "pagehide", isTrusted: true },
    { type: "mouseup", isTrusted: true, buttons: 0 },
    { type: "mousemove", isTrusted: true, buttons: 0 },
  );

  await fc.assert(
    fc.asyncProperty(fc.array(keepStep, { maxLength: 8 }), hideStep, async (keeps, ender) => {
      const ctx = createWindow({ trackListeners: true });
      try {
        const { w } = ctx;
        assert.equal(w.__activeListeners.get("mousemove")?.size || 0, 0, "no mousemove before drag");
        assert.equal(w.__activeListeners.get("mouseup")?.size || 0, 0, "no mouseup before drag");

        await startDrag(w);
        assert.ok(hostEl(w));
        assert.equal(w.__activeListeners.get("mousemove")?.size, 1);
        assert.equal(w.__activeListeners.get("mouseup")?.size, 1);

        for (const s of keeps) {
          const target = s.type === "pagehide" ? w : byId(w, "img");
          fire(w, target, s.type, { isTrusted: s.isTrusted, buttons: s.buttons ?? 0 });
          assert.ok(hostEl(w), `keep step ${JSON.stringify(s)} must not hide`);
        }

        const endTarget = ender.type === "pagehide" ? w : byId(w, "img");
        fire(w, endTarget, ender.type, { isTrusted: true, buttons: ender.buttons ?? 0 });
        assert.equal(hostEl(w), null, `ender ${ender.type} must hide`);
        assert.equal(w.__activeListeners.get("mousemove")?.size || 0, 0, "mousemove detached after hide");
        assert.equal(w.__activeListeners.get("mouseup")?.size || 0, 0, "mouseup detached after hide");
      } finally {
        ctx.close();
      }
    }),
    runs(20),
  );
});

test("[eb9f015,1c78385] corner setting is read at dragstart, cached, invalidated only by sync dropZoneCorner changes, and resilient to invalid/failing storage", async () => {
  const cornerValArb = fc.oneof(
    fc.constantFrom(...CORNERS),
    fc.string({ maxLength: 15 }),
    fc.constantFrom(null, undefined, 42),
  );
  const opArb = fc.oneof(
    fc.record({ kind: fc.constant("drag") }),
    fc.record({ kind: fc.constant("change"), area: fc.constantFrom("sync", "local"), key: fc.constantFrom("dropZoneCorner", "openInForeground"), val: cornerValArb }),
  );

  await fc.assert(
    fc.asyncProperty(cornerValArb, fc.array(opArb, { minLength: 1, maxLength: 8 }), fc.constantFrom("ok", "reject", "throw", "missing"), async (initial, ops, mode) => {
      const storage = mode === "missing" ? undefined : makeStorage({ dropZoneCorner: initial });
      let currentStoreCorner = initial;
      if (storage) {
        if (mode === "throw") {
          storage.sync.get = () => {
            storage.gets.push({ dropZoneCorner: "top-right" });
            throw new Error("sync throw");
          };
        } else if (mode === "reject") {
          storage.sync.get = async (d) => {
            storage.gets.push(d);
            throw new Error("async denied");
          };
        } else {
          storage.sync.get = async (d) => {
            storage.gets.push(d);
            return { ...d, dropZoneCorner: currentStoreCorner };
          };
        }
      }

      const ctx = createWindow({ storage, trackShadow: true, width: 1000, height: 800 });
      try {
        const { w } = ctx;
        let expectedGets = 0;
        let cachedCorner = null;
        const norm = (v) => (CORNERS.includes(v) ? v : "top-right");

        for (const op of ops) {
          if (op.kind === "drag") {
            // Verify getCorner is triggered synchronously at dragstart (before setTimeout(0))
            const getsBefore = storage ? storage.gets.length : 0;
            fire(w, byId(w, "img"), "dragstart", { clientX: 500, clientY: 400 });
            if (storage && cachedCorner === null) {
              expectedGets++;
              assert.equal(storage.gets.length, getsBefore + 1, "corner read initiated at dragstart");
              cachedCorner = mode === "ok" ? norm(currentStoreCorner) : "top-right";
            }
            await tick();
            const host = hostEl(w);
            assert.ok(host, "zone shows regardless of storage errors or invalid corner");
            const activeCorner = cachedCorner ?? "top-right";
            const exp = expectedBox({ left: 0, top: 0, right: 1000, bottom: 800 }, { x: 500, y: 400 }, activeCorner);
            const zone = w.__shadowRoot.querySelector(".zone");
            assert.equal(zone.style.left, exp.left + "px");
            assert.equal(zone.style.top, exp.top + "px");
          } else if (storage) {
            if (op.area === "sync" && op.key === "dropZoneCorner") {
              currentStoreCorner = op.val;
              cachedCorner = null;
            }
            storage.change({ [op.key]: { newValue: op.val } }, op.area);
          }
        }
        if (storage) assert.equal(storage.gets.length, expectedGets);
      } finally {
        ctx.close();
      }
    }),
    runs(20),
  );
});

test("[a057379] non-image drags without native image type never show the zone, and native image drags query fromPoint at exact clientX/clientY", async () => {
  const containerArb = fc.constantFrom("link-with-text", "link-only-img", "link-sr-only", "draggable-card", "bg-link");
  await fc.assert(
    fc.asyncProperty(
      containerArb,
      fc.boolean(),
      fc.integer({ min: 0, max: 500 }),
      fc.integer({ min: 0, max: 500 }),
      fc.integer({ min: 0, max: 500 }),
      fc.integer({ min: 0, max: 500 }),
      async (kind, hasNativeType, downX, downY, cx, cy) => {
        const htmlMap = {
          "link-with-text": `<a id="t" href="${IMG_URL}">hello ${IMG_HTML}</a>`,
          "link-only-img": `<a id="t" href="${IMG_URL}">${IMG_HTML}</a>`,
          "link-sr-only": `<a id="t" href="${IMG_URL}"><span>Profile</span><img id="img" style="pointer-events:none" src="${IMG_URL}"></a>`,
          "draggable-card": `<div id="t" draggable="true">${IMG_HTML}</div>`,
          "bg-link": `<a id="t" href="${IMG_URL}" style="background-image:url(${IMG_URL})">bg</a>`,
        };
        const ctx = createWindow({ html: htmlMap[kind] });
        try {
          const { w } = ctx;
          const img = byId(w, "img");
          if (img) {
            img.getBoundingClientRect = () => ({ left: 0, top: 0, right: 600, bottom: 600, width: 600, height: 600, x: 0, y: 0 });
          }
          const asked = [];
          w.document.elementsFromPoint = (x, y) => {
            asked.push([x, y]);
            return img && kind !== "bg-link" ? [img, byId(w, "t"), w.document.body] : [byId(w, "t"), w.document.body];
          };

          fire(w, w.document.body, "mousedown", { buttons: 1, clientX: downX, clientY: downY });
          await startDrag(w, "#t", {
            types: hasNativeType ? ["text/uri-list", NATIVE_IMAGE] : ["text/uri-list"],
            clientX: cx,
            clientY: cy,
          });

          assert.equal(Boolean(hostEl(w)), hasNativeType);
          if (hasNativeType) assert.deepEqual(asked[0], [cx, cy]);
        } finally {
          ctx.close();
        }
      },
    ),
    runs(20),
  );
});

test("[e4b37f6] dropZone storage changes in sync apply immediately and toggle subsequent drags", async () => {
  const stepArb = fc.oneof(
    fc.record({ kind: fc.constant("drag") }),
    fc.record({ kind: fc.constant("change"), area: fc.constantFrom("sync", "local"), key: fc.constantFrom("dropZone", "dropZoneCorner"), val: fc.constantFrom(true, false, undefined) }),
  );
  await fc.assert(
    fc.asyncProperty(fc.array(stepArb, { minLength: 1, maxLength: 10 }), async (steps) => {
      const storage = makeStorage();
      const ctx = createWindow({ storage });
      try {
        const { w } = ctx;
        let enabled = true;
        for (const s of steps) {
          if (s.kind === "drag") {
            await startDrag(w);
            assert.equal(Boolean(hostEl(w)), enabled);
          } else {
            if (s.area === "sync" && s.key === "dropZone") enabled = s.val !== false;
            storage.change({ [s.key]: { newValue: s.val } }, s.area);
            if (!enabled) assert.equal(hostEl(w), null, "turning off hides active zone immediately");
          }
        }
      } finally {
        ctx.close();
      }
    }),
    runs(20),
  );
});

test("[33f1849] plain-object re-injection guard ignores non-plain spoofs and stays idempotent on real re-load (X3)", async () => {
  const spoofKindArb = fc.constantFrom("div", "function", "array", "date", "string", "null");
  await fc.assert(
    fc.asyncProperty(spoofKindArb, async (spoofKind) => {
      const ctx = createWindow({ load: false });
      try {
        const { w, messages } = ctx;
        let spoof;
        if (spoofKind === "div") spoof = Object.assign(w.document.createElement("div"), { hide: () => {} });
        else if (spoofKind === "function") spoof = Object.assign(() => {}, { hide: () => {} });
        else if (spoofKind === "array") spoof = Object.assign([], { hide: () => {} });
        else if (spoofKind === "date") spoof = Object.assign(new w.Date(), { hide: () => {} });
        else if (spoofKind === "string") spoof = "fake";
        else spoof = null;

        w.SynthIDDropZone = spoof;
        w.eval(DROPZONE_SRC);
        const first = w.SynthIDDropZone;
        assert.equal(Object.prototype.toString.call(first), "[object Object]");
        assert.notEqual(first, spoof, `spoof (${spoofKind}) must not block initialization`);

        // Second real load must be idempotent
        w.eval(DROPZONE_SRC);
        assert.equal(w.SynthIDDropZone, first);

        await startDrag(w);
        assert.equal(w.document.querySelectorAll(HOST).length, 1);
        fire(w, w.document.body, "dragover", { types: [] });
        fire(w, hostEl(w), "drop");
        assert.equal(messages.length, 1);
      } finally {
        ctx.close();
      }
    }),
    runs(18),
  );
});

test("[33f1849,bf5e325] invalidated extension context removes all listeners cleanly, and throwing/rejecting drop sendMessage never leaks or wedges (X7)", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom("missing-id", "throwing-id"),
      fc.constantFrom("sync-throw", "async-reject"),
      fc.string({ minLength: 1, maxLength: 30 }),
      async (idFailure, dropFailure, errText) => {
        // Part A: invalidated context on dragstart
        const ctxA = createWindow({ trackListeners: true });
        try {
          const { w } = ctxA;
          const errors = [];
          w.addEventListener("error", (e) => errors.push(e.error));
          if (idFailure === "missing-id") delete w.browser.runtime.id;
          else Object.defineProperty(w.browser.runtime, "id", { get() { throw new Error(errText); }, configurable: true });

          await startDrag(w);
          assert.equal(hostEl(w), null);
          assert.deepEqual(errors, []);
          for (const type of ["dragstart", "dragenter", "dragover", "dragleave", "drop", "dragend", "pagehide", "mousemove", "mouseup"]) {
            assert.equal(w.__activeListeners.get(type)?.size || 0, 0, `${type} listener removed on invalidated context`);
          }
          // Even if runtime.id returns, listeners remain removed
          Object.defineProperty(w.browser.runtime, "id", { value: "synthid-check@test", configurable: true });
          await startDrag(w);
          assert.equal(hostEl(w), null);
        } finally {
          ctxA.close();
        }

        // Part B: sendMessage failure on drop
        const ctxB = createWindow();
        try {
          const { w, messages } = ctxB;
          const errors = [];
          w.addEventListener("error", (e) => errors.push(e.error));
          await startDrag(w);
          fire(w, w.document.body, "dragover", { types: [] });
          w.browser.runtime.sendMessage = () => {
            if (dropFailure === "sync-throw") throw new Error(errText);
            return Promise.reject(new Error(errText));
          };
          const dropEv = fire(w, hostEl(w), "drop");
          await tick();
          assert.equal(dropEv.defaultPrevented, true);
          assert.equal(hostEl(w), null);
          assert.deepEqual(errors, []);

          // Recovery on subsequent drag
          w.browser.runtime.sendMessage = (m) => (messages.push(m), Promise.resolve());
          await startDrag(w);
          assert.ok(hostEl(w));
        } finally {
          ctxB.close();
        }
      },
    ),
    runs(12),
  );
});

test("[3edfc13] dropzone never initializes on https://synthid.com regardless of path/query/hash, and does on other origins", async () => {
  const pathArb = fc.stringMatching(/^[a-z0-9/_-]{0,20}$/).map((p) => "/" + p);
  await fc.assert(
    fc.asyncProperty(
      fc.boolean(),
      pathArb,
      fc.stringMatching(/^[a-z0-9=&]{0,12}$/),
      async (isSynthidOrigin, path, query) => {
        const origin = isSynthidOrigin ? "https://synthid.com" : "https://synthid.com.example.com";
        const url = `${origin}${path}${query ? "?" + query : ""}`;
        const ctx = createWindow({ url });
        try {
          const { w } = ctx;
          assert.equal(w.SynthIDDropZone !== undefined, !isSynthidOrigin);
          await startDrag(w);
          assert.equal(Boolean(hostEl(w)), !isSynthidOrigin);
        } finally {
          ctx.close();
        }
      },
    ),
    runs(16),
  );
});

test("[3edfc13] SynthIDDropZone.disable() disables only before a dropZone storage change has been heard", async () => {
  const opArb = fc.oneof(
    fc.record({ kind: fc.constant("disable") }),
    fc.record({ kind: fc.constant("drag") }),
    fc.record({ kind: fc.constant("storage"), area: fc.constantFrom("sync", "local"), key: fc.constantFrom("dropZone", "dropZoneCorner"), val: fc.boolean() }),
  );
  await fc.assert(
    fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 10 }), async (ops) => {
      const storage = makeStorage();
      const ctx = createWindow({ storage });
      try {
        const { w } = ctx;
        let enabled = true;
        let heardSetting = false;
        for (const op of ops) {
          if (op.kind === "disable") {
            w.SynthIDDropZone.disable();
            if (!heardSetting) {
              enabled = false;
              assert.equal(hostEl(w), null);
            }
          } else if (op.kind === "storage") {
            if (op.area === "sync" && op.key === "dropZone") {
              heardSetting = true;
              enabled = op.val !== false;
            }
            storage.change({ [op.key]: { newValue: op.val } }, op.area);
            if (!enabled) assert.equal(hostEl(w), null);
          } else {
            await startDrag(w);
            assert.equal(Boolean(hostEl(w)), enabled);
          }
        }
      } finally {
        ctx.close();
      }
    }),
    runs(20),
  );
});

test("[6fda783] dropEffect on an armed zone respects any standard effectAllowed value", async () => {
  const cases = [
    ["none", "none"],
    ["copy", "copy"],
    ["copyLink", "copy"],
    ["copyMove", "copy"],
    ["link", "link"],
    ["linkMove", "link"],
    ["move", "move"],
    ["all", "copy"],
    ["uninitialized", "copy"],
  ];
  await fc.assert(
    fc.asyncProperty(fc.array(fc.constantFrom(...cases), { minLength: 1, maxLength: 9 }), async (seq) => {
      const ctx = createWindow();
      try {
        const { w } = ctx;
        await startDrag(w);
        fire(w, w.document.body, "dragover", { types: [] });
        for (const [allowed, expected] of seq) {
          const ev = fire(w, hostEl(w), "dragover", { types: [], effectAllowed: allowed });
          assert.equal(ev.dataTransfer.dropEffect, expected, `effectAllowed=${allowed}`);
        }
      } finally {
        ctx.close();
      }
    }),
    runs(10),
  );
});
