"use strict";

const { test, afterEach } = require("node:test"), assert = require("node:assert/strict");
const { readFileSync } = require("node:fs"), { join } = require("node:path");
const { JSDOM } = require("jsdom"), { implForWrapper } = require("jsdom/lib/generated/idl/utils.js");

const read = (p) => readFileSync(join(__dirname, "../src/content", p), "utf8");
const RESOLVE_SRC = read("resolve.js"), DROPZONE_SRC = read("dropzone.js");
const NATIVE_IMAGE = "application/x-moz-nativeimage";
const HOST = '[data-synthid-picker="dropzone"]', PROBE = '[data-synthid-picker="probe"]';
const U = "https://example.com/", IMG = `<img id="img" src="${U}cat.png">`;
const mkLink = (inner, attr = "") => `<a id="a" href="${U}x"${attr}>${inner}</a>`;
const LINK_IMG = mkLink(`words ${IMG}`);
const EXPECTED_MEDIA = { kind: "image", url: `${U}cat.png`, isBlob: false, isMediaSource: false };
const AT5 = { types: ["text/uri-list"], clientX: 5, clientY: 5 };

let dom, messages;
afterEach(() => { dom?.window.close(); dom = null; });

function makeStorage(store = {}) {
  const s = { store, gets: [], listeners: [], change: (c, a = "sync") => s.listeners.forEach((fn) => fn(c, a)) };
  s.sync = { get: async (d) => (s.gets.push(d), { ...d, ...s.store }) };
  s.onChanged = { addListener: (fn) => s.listeners.push(fn) };
  return s;
}

function initWin(w, width, height, storage, load = true) {
  messages = [];
  w.browser = { runtime: { id: "synthid-check@test", sendMessage: (m) => (messages.push(m), Promise.resolve()) }, ...(storage !== undefined && { storage }) };
  Object.defineProperties(w, { innerWidth: { value: width, configurable: true }, innerHeight: { value: height, configurable: true } });
  w.eval(RESOLVE_SRC);
  if (load) w.eval(DROPZONE_SRC);
  return w;
}

function setup(html = "", { width = 1024, height = 768, load = true, storage = makeStorage() } = {}) {
  dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, { url: `${U}dir/page.html`, runScripts: "outside-only" });
  return initWin(dom.window, width, height, storage, load);
}

function setupFrame({ rect: r, intersecting = true, noObserver = false }) {
  dom = new JSDOM("<!doctype html><body></body>", { url: U, runScripts: "outside-only" });
  const w = dom.window.document.body.appendChild(dom.window.document.createElement("iframe")).contentWindow;
  assert.notEqual(w, w.top, "the iframe window is a subframe");
  w.__probes = [];
  if (!noObserver) {
    w.IntersectionObserver = class {
      constructor(cb) { this.cb = cb; }
      observe(el) { w.__probes.push(el.getAttribute("data-synthid-picker")); Promise.resolve().then(() => !this.off && this.cb([{ isIntersecting: intersecting, intersectionRect: r }])); }
      disconnect() { this.off = true; }
    };
  }
  initWin(w, 1000, 800, undefined).document.body.innerHTML = IMG;
  return w;
}

const trusted = (e) => ((implForWrapper(e).isTrusted = true), e);
const dispatchTrusted = (t, e) => (implForWrapper(t) || t)._dispatch(implForWrapper(trusted(e)));
const tick = () => new Promise((r) => setTimeout(r, 5));
const hostEl = (w) => w.document.querySelector(HOST);
const byId = (w, id) => w.document.getElementById(id);
const clone = (v) => JSON.parse(JSON.stringify(v));
const rect = (left, top, right, bottom) => ({ left, top, right, bottom });
const setPts = (w, ...ids) => { w.document.elementsFromPoint = () => ids.map((id) => (id === "body" ? w.document.body : byId(w, id))); };

function fire(w, target, type, { types, effectAllowed, buttons = 0, clientX = 10, clientY = 10, isTrusted = true, composed = false } = {}) {
  const e = new w.MouseEvent(type, { bubbles: true, composed, cancelable: true, clientX, clientY, buttons });
  if (types || effectAllowed) Object.defineProperty(e, "dataTransfer", { value: { types: types || [], effectAllowed: effectAllowed || "uninitialized", dropEffect: "none" } });
  if (isTrusted === false) target.dispatchEvent(e); else dispatchTrusted(target, e);
  return e;
}

const countEvents = (targets, type, capture = false) => { let n = 0; targets.forEach((t) => t.addEventListener(type, () => n++, capture)); return () => n; };
const arm = (w) => fire(w, w.document.body, "dragover", { types: [], effectAllowed: "all" });
const dropOnZone = (w, opts) => (arm(w), fire(w, hostEl(w), "drop", opts));
const startDrag = async (w, sel = "#img", opts) => { const e = fire(w, w.document.querySelector(sel), "dragstart", opts); await tick(); return e; };
const dragged = async (html = IMG, { armed = false, ...opts } = {}) => { const w = setup(html, opts); await startDrag(w); if (armed) arm(w); return w; };

test("trusted-event helper produces isTrusted events", () => {
  const w = setup("", { load: false }), seen = [], pagehide = [];
  assert.deepEqual([new w.Event("x").isTrusted, trusted(new w.Event("x")).isTrusted], [false, true]);
  w.document.addEventListener("x", (e) => seen.push(e.isTrusted));
  dispatchTrusted(w.document, new w.Event("x"));
  w.document.dispatchEvent(new w.Event("x"));
  w.addEventListener("y", (e) => pagehide.push(e.isTrusted));
  dispatchTrusted(w, new w.Event("y"));
  assert.deepEqual([seen, pagehide], [[true, false], [true]]);
});
test("dragging an image shows the zone after a tick, not synchronously", async () => {
  const w = setup(IMG);
  fire(w, byId(w, "img"), "dragstart");
  assert.equal(hostEl(w), null);
  await tick();
  const host = hostEl(w);
  assert.ok(host);
  assert.deepEqual([host.parentNode, host.getAttribute("data-synthid-picker"), host.shadowRoot], [w.document.documentElement, "dropzone", null]);
});

for (const [name, html, drags, init] of [
  ["dragging text or a plain link shows nothing", `<p id="p">hello</p>${mkLink("link")}`, [["#p", { types: ["text/plain"] }], ["#a", { types: ["text/uri-list", "text/plain"] }]]],
  ["a video drag shows nothing", `<video id="v" src="${U}v.mp4"></video>`, [["#v"]]],
  ["native image type with nothing resolvable under the point shows nothing", mkLink("x"), [["#a", { types: [NATIVE_IMAGE] }]], (w) => setPts(w, "a", "body")],
  ["an untrusted dragstart is ignored", IMG, [["#img", { isTrusted: false }]]],
  ["a link drag without the native type shows nothing, even with an img under the point", LINK_IMG, [["#a", AT5]],
    (w) => { byId(w, "img").getBoundingClientRect = () => ({ left: 0, top: 0, right: 50, bottom: 50, width: 50, height: 50, x: 0, y: 0 }); setPts(w, "img", "a", "body"); }],
  ["a link that is only one image shows nothing without the native type", mkLink(`<img src="${U}logo.png">`), [["#a", AT5]], (w) => setPts(w)],
  ["a draggable card containing an image under the point shows nothing", `<div id="card" draggable="true">${IMG}</div>`, [["#card", { types: ["text/plain"], clientX: 5, clientY: 5 }]], (w) => setPts(w, "img", "card")],
  ["a CSS background image under the point shows nothing without the native type", mkLink("text", ` style="background-image:url(${U}bg.png)"`), [["#a", AT5]], (w) => setPts(w, "a", "body")],
]) {
  test(name, async () => {
    const w = setup(html);
    init?.(w);
    for (const [sel, opts] of drags) fire(w, w.document.querySelector(sel), "dragstart", opts);
    await tick();
    assert.equal(hostEl(w), null);
  });
}

for (const [name, html, x, y] of [
  ["a link drag with the native image type uses the image under the point", mkLink(IMG), 33, 44],
  ["a link drag with the native type uses the image from fromPoint at clientX/clientY", LINK_IMG, 12, 34],
]) {
  test(name, async () => {
    const w = setup(html), asked = [];
    w.document.elementsFromPoint = (px, py) => (asked.push([px, py]), [byId(w, "img"), byId(w, "a"), w.document.body]);
    await startDrag(w, "#a", { types: ["text/uri-list", NATIVE_IMAGE], clientX: x, clientY: y });
    assert.deepEqual([asked[0], Boolean(hostEl(w))], [[x, y], true]);
    dropOnZone(w);
    assert.deepEqual(clone(messages), [{ type: "synthid:dropped", media: EXPECTED_MEDIA }]);
  });
}
test("the point is always clientX/clientY: a prior mousedown does not substitute for (0, 0)", async () => {
  const w = setup(LINK_IMG), asked = [];
  w.document.elementsFromPoint = (x, y) => (asked.push([x, y]), [byId(w, "img")]);
  fire(w, w.document.body, "mousedown", { buttons: 1, clientX: 20, clientY: 30 });
  await startDrag(w, "#a", { types: [NATIVE_IMAGE], clientX: 0, clientY: 0 });
  assert.deepEqual(asked[0], [0, 0]);
});
test("a dragstart cancelled by the page shows nothing", async () => {
  const w = setup(IMG);
  byId(w, "img").addEventListener("dragstart", (e) => e.preventDefault());
  assert.deepEqual([(await startDrag(w)).defaultPrevented, hostEl(w)], [true, null]);
});
test("a frame smaller than 240x160 shows nothing; exactly 240x160 does", async () => {
  for (const [width, height, shown] of [[239, 400, false], [400, 159, false], [100, 100, false], [240, 160, true]]) {
    const w = await dragged(IMG, { width, height }); assert.equal(Boolean(hostEl(w)), shown, `${width}x${height}`); w.close();
  }
});
test("dragover on the zone is cancelled, gets a drop effect, and never reaches the page", async () => {
  const w = await dragged(IMG, { armed: true }), seen = [countEvents([w], "dragover"), countEvents([w], "dragover", true)];
  const over = fire(w, hostEl(w), "dragover", { types: ["text/uri-list"], effectAllowed: "all" });
  const enter = fire(w, hostEl(w), "dragenter", { types: [], effectAllowed: "move" });
  assert.deepEqual([over.defaultPrevented, over.dataTransfer.dropEffect, seen[0]() + seen[1]()], [true, "copy", 0]);
  assert.deepEqual([enter.defaultPrevented, enter.dataTransfer.dropEffect], [true, "move"]);
});
test("the drop effect respects effectAllowed", async () => {
  const w = await dragged(IMG, { armed: true });
  for (const [allowed, effect] of Object.entries({ none: "none", copy: "copy", copyMove: "copy", link: "link", linkMove: "link", move: "move", uninitialized: "copy" }))
    assert.equal(fire(w, hostEl(w), "dragover", { types: [], effectAllowed: allowed }).dataTransfer.dropEffect, effect, allowed);
});

for (const [name, setupFn, targetFn, opts, afterFn] of [
  ["dragover elsewhere on the page is untouched", () => dragged(IMG + "<div id='other'></div>"), (w) => byId(w, "other"), {}],
  ["dragover on the zone does nothing when no zone is shown (no drag)", () => setup(IMG), (w) => {
    const p = w.document.body.appendChild(w.document.createElement("div")); p.setAttribute("data-synthid-picker", "dropzone"); return p;
  }, {}],
  ["untrusted dragover on the zone is not accepted", () => dragged(IMG, { armed: true }), hostEl, { isTrusted: false }],
  ["dragover on the zone before arming is not cancelled and reaches the page", () => dragged(), hostEl, {},
    (w) => { arm(w); assert.equal(fire(w, hostEl(w), "dragenter", { types: [], effectAllowed: "all" }).defaultPrevented, true); }],
]) {
  test(name, async () => {
    const w = await setupFn(), seen = countEvents([w], "dragover");
    const e = fire(w, targetFn(w), "dragover", { types: [], effectAllowed: "all", ...opts });
    assert.deepEqual([e.defaultPrevented, e.dataTransfer.dropEffect], [false, "none"]);
    if (opts.isTrusted !== false) assert.equal(seen(), 1);
    afterFn?.(w);
  });
}

test("dropping on the zone sends one synthid:dropped message, removes the zone and hides the drop from the page", async () => {
  const w = await dragged(IMG, { armed: true }), seen = countEvents([w, w.document], "drop");
  assert.deepEqual([fire(w, hostEl(w), "drop").defaultPrevented, seen(), hostEl(w)], [true, 0, null]);
  assert.deepEqual(clone(messages), [{ type: "synthid:dropped", media: EXPECTED_MEDIA }]);
  fire(w, w.document.body, "drop");
  assert.equal(messages.length, 1);
});
test("a rejected sendMessage promise is swallowed", async () => {
  const w = await dragged(IMG, { armed: true });
  w.browser.runtime.sendMessage = () => Promise.reject(new Error("no receiver"));
  fire(w, hostEl(w), "drop");
  await tick();
  assert.equal(hostEl(w), null);
});

for (const [name, html, armed, pre, targetFn, opts, expected] of [
  ["dropping elsewhere hides the zone without sending", IMG + "<div id='other'></div>", false, null, (w) => byId(w, "other"), {}, [false, 1, false]],
  ["an untrusted drop on the zone is ignored", IMG, true, null, hostEl, { isTrusted: false }, [false, 1, true]],
  ["drop on the zone before arming is swallowed, hides the zone and sends nothing", IMG, false, null, hostEl, {}, [true, 0, false]],
  ["arming needs a trusted enter/over: an untrusted one elsewhere does not arm", IMG, false, (w) => fire(w, w.document.body, "dragover", { isTrusted: false }), hostEl, {}, [true, 0, false]],
  ["a new drag resets arming", IMG, true, (w) => startDrag(w), hostEl, {}, [true, 0, false]],
]) {
  test(name, async () => {
    const w = await dragged(html, { armed });
    if (pre) await pre(w);
    const seen = countEvents([w], "drop");
    assert.deepEqual([fire(w, targetFn(w), "drop", opts).defaultPrevented, seen(), Boolean(hostEl(w)), messages], [...expected, []]);
  });
}

for (const [name, trigger, remains, checkMsgs] of [
  ["dragend hides the zone", (w) => fire(w, byId(w, "img"), "dragend"), false, true],
  ["an untrusted dragend does not hide the zone", (w) => fire(w, byId(w, "img"), "dragend", { isTrusted: false }), true],
  ["pagehide hides the zone", (w) => dispatchTrusted(w, new w.Event("pagehide")), false],
  ["an untrusted pagehide does not hide the zone", (w) => w.dispatchEvent(new w.Event("pagehide")), true],
  ["SynthIDDropZone.hide removes the zone", (w) => { w.SynthIDDropZone.hide(); w.SynthIDDropZone.hide(); }, false],
]) {
  test(name, async () => {
    const w = await dragged();
    assert.ok(hostEl(w));
    trigger(w);
    assert.equal(Boolean(hostEl(w)), remains);
    if (checkMsgs) assert.deepEqual(messages, []);
  });
}
for (const [name, cancel] of [
  ["dragend before the zone shows cancels the pending show", (w) => fire(w, byId(w, "img"), "dragend")],
  ["the zone is not shown if the drag ends before the deferred show", (w) => w.SynthIDDropZone.hide()],
]) test(name, async () => { const w = setup(IMG); fire(w, byId(w, "img"), "dragstart"); cancel(w); await tick(); assert.equal(hostEl(w), null); });
for (const [name, type, steps] of [
  ["mousemove with no buttons hides the zone; with a button down it stays", "mousemove", [[{ buttons: 1 }, true], [{ buttons: 0, isTrusted: false }, true], [{ buttons: 0 }, false]]],
  ["a trusted mouseup hides the zone; an untrusted one does not", "mouseup", [[{ buttons: 0, isTrusted: false }, true], [{ buttons: 0 }, false]]],
]) {
  test(name, async () => {
    const w = await dragged();
    for (const [opts, stays] of steps) { fire(w, w.document.body, type, opts); assert.equal(Boolean(hostEl(w)), stays); }
  });
}

test("a new drag replaces the previous zone (one host at a time)", async () => {
  const w = await dragged(IMG + `<img id="img2" src="${U}dog.png">`);
  await startDrag(w, "#img2");
  assert.equal(w.document.querySelectorAll(HOST).length, 1);
  dropOnZone(w);
  assert.deepEqual([messages.length, messages[0].media.url], [1, `${U}dog.png`]);
});
test("loading the script twice is idempotent: one set of listeners", async () => {
  const w = setup(IMG), first = w.SynthIDDropZone;
  w.eval(DROPZONE_SRC);
  assert.equal(w.SynthIDDropZone, first);
  await startDrag(w);
  assert.equal(w.document.querySelectorAll(HOST).length, 1);
  dropOnZone(w);
  assert.equal(messages.length, 1);
});
test("an image inside an open shadow root is found through composedPath", async () => {
  const w = setup('<div id="h"></div>'), root = byId(w, "h").attachShadow({ mode: "open" });
  root.innerHTML = `<img id="inner" src="${U}inner.png">`;
  fire(w, root.getElementById("inner"), "dragstart", { composed: true });
  await tick();
  assert.ok(hostEl(w));
  dropOnZone(w);
  assert.deepEqual([messages.length, messages[0].media.url], [1, `${U}inner.png`]);
});
test("only http(s), data and blob image URLs show the zone", async () => {
  for (const [url, shown] of [
    ["file:///home/user/cat.png", false], ["about:blank", false], ["ftp://example.com/cat.png", false],
    [`${U}cat.png`, true], ["http://example.com/cat.png", true], ["data:image/png;base64,AAAA", true], [`blob:${U}abc`, true],
  ]) { const w = await dragged(`<img id="img" src="${url}">`); assert.equal(Boolean(hostEl(w)), shown, url); w.close(); }
});

// --- Subframes
for (const [name, opts, shown, extra] of [
  ["subframe: not intersecting shows nothing and removes the probe", { rect: rect(0, 0, 0, 0), intersecting: false }, false,
    (w) => assert.deepEqual([w.__probes, w.document.querySelector(PROBE)], [["probe"], null])],
  ["subframe: the visible area is clipped to the viewport", { rect: rect(0, 0, 5000, 100) }, false],
  ["subframe: a big enough visible area shows the zone and removes the probe", { rect: rect(0, 0, 400, 300) }, true,
    (w) => { assert.equal(w.document.querySelector(PROBE), null); dropOnZone(w); assert.equal(messages.length, 1); }],
  ["subframe without IntersectionObserver falls back to the viewport size", { rect: rect(0, 0, 0, 0), noObserver: true }, true],
]) test(name, async () => { const w = setupFrame(opts); await startDrag(w); assert.equal(Boolean(hostEl(w)), shown); extra?.(w); });

test("subframe: a visible area below 240x160 shows nothing", async () => {
  for (const r of [rect(0, 0, 239, 500), rect(0, 0, 500, 159)]) {
    const w = setupFrame({ rect: r }); await startDrag(w);
    assert.deepEqual([hostEl(w), w.document.querySelector(PROBE)], [null, null]); dom.window.close();
  }
});
test("subframe: hiding before the observer reports shows nothing", async () => {
  const w = setupFrame({ rect: rect(0, 0, 400, 300) });
  fire(w, byId(w, "img"), "dragstart");
  await new Promise((r) => setTimeout(r, 0));
  w.SynthIDDropZone.hide();
  await tick();
  assert.deepEqual([hostEl(w), w.document.querySelector(PROBE)], [null, null]);
});

// --- Corner setting and storage
test("the corner setting is read lazily, once, with the top-right default", async () => {
  const storage = makeStorage(), w = setup(IMG, { storage });
  assert.equal(storage.gets.length, 0, "nothing read at load");
  await startDrag(w);
  await startDrag(w);
  assert.deepEqual([clone(storage.gets), Boolean(hostEl(w))], [[{ dropZoneCorner: "top-right" }], true]);
});
test("a non-image drag does not read the corner setting", async () => {
  const storage = makeStorage();
  await startDrag(setup('<p id="p">x</p>', { storage }), "#p", { types: ["text/plain"] });
  assert.equal(storage.gets.length, 0);
});
test("storage.onChanged for dropZoneCorner makes the next drag re-read it", async () => {
  const storage = makeStorage(), w = await dragged(IMG, { storage });
  storage.change({ openInForeground: { newValue: false } });
  storage.change({ dropZoneCorner: { newValue: "bottom-left" } }, "local");
  await startDrag(w);
  assert.equal(storage.gets.length, 1, "unrelated changes keep the cache");
  storage.store.dropZoneCorner = "bottom-left";
  storage.change({ dropZoneCorner: { newValue: "bottom-left" } });
  await startDrag(w);
  assert.deepEqual([storage.gets.length, Boolean(hostEl(w))], [2, true]);
});
test("SynthIDDropZone.disable hides a shown zone and stops later drags; turning it on again resumes", async () => {
  const storage = makeStorage(), w = await dragged(IMG, { storage });
  assert.ok(hostEl(w));
  w.SynthIDDropZone.disable();
  assert.equal(hostEl(w), null);
  await startDrag(w);
  assert.equal(hostEl(w), null);
  storage.change({ dropZone: { oldValue: false, newValue: true } });
  await startDrag(w);
  assert.ok(hostEl(w));
});
test("a late SynthIDDropZone.disable after the page heard a newer setting change is ignored", async () => {
  const storage = makeStorage(), w = setup(IMG, { storage });
  storage.change({ dropZone: { oldValue: false, newValue: true } });
  w.SynthIDDropZone.disable();
  await startDrag(w);
  assert.ok(hostEl(w), "still on");
  storage.change({ dropZone: { oldValue: true, newValue: false } });
  await startDrag(w);
  assert.equal(hostEl(w), null, "turning it off still works");
});
test("nothing loads on synthid.com, which the registered script excludes", async () => {
  dom = new JSDOM(`<!doctype html><html><body>${IMG}</body></html>`, { url: "https://synthid.com/upload", runScripts: "outside-only" });
  const w = initWin(dom.window, 1024, 768, makeStorage());
  assert.equal(w.SynthIDDropZone, undefined);
  await startDrag(w);
  assert.equal(hostEl(w), null);
});
test("turning the drop zone off hides a shown zone and stops later drags; turning it on again resumes", async () => {
  const storage = makeStorage(), w = await dragged(IMG, { storage });
  storage.change({ dropZone: { newValue: false } }, "local");
  assert.ok(hostEl(w), "other storage areas are ignored");
  storage.change({ dropZone: { oldValue: true, newValue: false } });
  assert.equal(hostEl(w), null);
  await startDrag(w); assert.equal(hostEl(w), null);
  storage.change({ dropZone: { oldValue: false, newValue: true } });
  await startDrag(w); assert.ok(hostEl(w));
});
test("invalid corner values, a rejecting get and a missing or throwing storage API still show the zone", async () => {
  const badSync = (get) => Object.assign(makeStorage(), { sync: { get } });
  for (const [label, create] of [
    ["invalid value", () => setup(IMG, { storage: makeStorage({ dropZoneCorner: "middle" }) })],
    ["rejecting get", () => setup(IMG, { storage: badSync(() => Promise.reject(new Error("denied"))) })],
    ["throwing get", () => setup(IMG, { storage: badSync(() => { throw new Error("sync"); }) })],
    ["missing storage (set up after load, read lazily)", () => setup(IMG, { storage: undefined })],
    ["storage missing at load", () => { const w = setup(IMG, { load: false, storage: undefined }); w.eval(DROPZONE_SRC); return w; }],
  ]) { const w = create(); await startDrag(w); assert.ok(hostEl(w), label); w.close(); }
});
test("a sendMessage that throws synchronously (extension context invalidated) still removes the zone", async () => {
  const w = await dragged(), errors = [];
  arm(w);
  w.browser.runtime.sendMessage = () => { throw new Error("Extension context invalidated."); };
  w.addEventListener("error", (e) => errors.push(e.error));
  const drop = fire(w, hostEl(w), "drop");
  assert.deepEqual([drop.defaultPrevented, hostEl(w), errors], [true, null, []]);
  w.browser.runtime.sendMessage = (m) => (messages.push(m), Promise.resolve());
  await startDrag(w); assert.ok(hostEl(w));
});
test("after the extension context is invalidated, a drag shows nothing and the listeners are removed", async () => {
  const w = setup(IMG), errors = [];
  delete w.browser.runtime.id;
  w.browser.runtime.sendMessage = () => { throw new Error("Extension context invalidated."); };
  w.addEventListener("error", (e) => errors.push(e.error));
  await startDrag(w); assert.equal(hostEl(w), null);
  w.browser.runtime.id = "synthid-check@test";
  await startDrag(w); assert.deepEqual([hostEl(w), errors], [null, []]);
});
