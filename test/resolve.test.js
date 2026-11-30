const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { JSDOM } = require("jsdom");

let dom;
function setup(html) {
  dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, {
    url: "https://example.com/dir/page.html",
  });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
  return dom.window.document;
}
const R = require("../src/content/resolve.js");

beforeEach(() => setup(""));

test("img uses currentSrc, falling back to src", () => {
  const doc = setup('<img id="a" src="a.png" srcset="b.png 2x"><img id="b" src="c.png">');
  const a = doc.getElementById("a");
  Object.defineProperty(a, "currentSrc", { value: "https://example.com/dir/b.png" });
  assert.deepEqual({ ...R.fromElement(a) }, {
    kind: "image", url: "https://example.com/dir/b.png", isBlob: false, isMediaSource: false,
  });
  assert.equal(R.fromElement(doc.getElementById("b")).url, "https://example.com/dir/c.png");
});

test("element property is non-enumerable", () => {
  const doc = setup('<img id="a" src="a.png">');
  const hit = R.fromElement(doc.getElementById("a"));
  assert.equal(hit.element, doc.getElementById("a"));
  assert.deepEqual(Object.keys(hit), ["kind", "url", "isBlob", "isMediaSource"]);
});

test("picture and source resolve to the img", () => {
  const doc = setup('<picture id="p"><source id="s" srcset="x.webp 1x"><img src="/y.jpg"></picture>');
  assert.equal(R.fromElement(doc.getElementById("p")).url, "https://example.com/y.jpg");
  assert.equal(R.fromElement(doc.getElementById("s")).url, "https://example.com/y.jpg");
});

test("picture without img uses source", () => {
  const doc = setup('<picture id="p"><source srcset="x.webp 1x, x2.webp 2x"></picture>');
  assert.equal(R.fromElement(doc.getElementById("p")).url, "https://example.com/dir/x.webp");
});

test("video with source child; poster ignored", () => {
  const doc = setup('<video id="v" poster="p.jpg"><source src="m.mp4" type="video/mp4"></video><video id="w" poster="p.jpg"></video>');
  const hit = R.fromElement(doc.getElementById("v"));
  assert.equal(hit.kind, "video");
  assert.equal(hit.url, "https://example.com/dir/m.mp4");
  assert.equal(R.fromElement(doc.getElementById("w")), null);
});

test("audio and blob/mediasource flags", () => {
  const doc = setup('<audio id="a" src="s.mp3"></audio><video id="v" src="blob:https://example.com/abc"></video>');
  assert.equal(R.fromElement(doc.getElementById("a")).kind, "audio");
  const v = doc.getElementById("v");
  assert.equal(R.fromElement(v).isBlob, true);
  assert.equal(R.fromElement(v).isMediaSource, false);
  Object.defineProperty(v, "srcObject", { value: {} });
  assert.equal(R.fromElement(v).isMediaSource, true);
});

test("svg image href", () => {
  const doc = setup('<svg xmlns="http://www.w3.org/2000/svg"><image id="i" href="v.png"/></svg>');
  assert.equal(R.fromElement(doc.getElementById("i")).url, "https://example.com/dir/v.png");
});

test("background-image on ancestor, quoted and relative", () => {
  const doc = setup('<div style="background-image:url(\'bg.jpg\')"><div><span id="t">x</span></div></div>');
  const hit = R.fromElement(doc.getElementById("t"));
  assert.equal(hit.url, "https://example.com/dir/bg.jpg");
  assert.equal(hit.kind, "image");
});

test("gradient-only background and plain div return null", () => {
  const doc = setup('<div id="g" style="background-image:linear-gradient(red, blue)"></div><div id="n" style="background-image:none"></div><div id="d"></div>');
  assert.equal(R.fromElement(doc.getElementById("g")), null);
  assert.equal(R.fromElement(doc.getElementById("n")), null);
  assert.equal(R.fromElement(doc.getElementById("d")), null);
});

test("overlay div above an img resolves via elementsFromPoint", () => {
  const doc = setup('<img id="i" src="a.png"><div id="o"></div>');
  const img = doc.getElementById("i");
  const o = doc.getElementById("o");
  o.getBoundingClientRect = () => ({ left: 10, top: 20, width: 100, height: 50 });
  let seen;
  doc.elementsFromPoint = (x, y) => { seen = [x, y]; return [o, img, doc.body]; };
  assert.equal(R.fromElement(o).url, "https://example.com/dir/a.png");
  assert.deepEqual(seen, [60, 45]);
});

test("fromElement hit-tests the visible part of a box with an off-screen center", () => {
  const doc = setup('<img id="i" src="a.png"><div id="o"></div>');
  const img = doc.getElementById("i");
  const o = doc.getElementById("o");
  const { innerWidth, innerHeight } = dom.window;
  // Box starts on screen but extends far below the viewport.
  o.getBoundingClientRect = () => ({ left: 0, top: 100, width: 200, height: 10000 });
  let seen;
  doc.elementsFromPoint = (x, y) => { seen = [x, y]; return [o, img, doc.body]; };
  assert.equal(R.fromElement(o).url, "https://example.com/dir/a.png");
  assert.deepEqual(seen, [100, (100 + innerHeight) / 2]);
  // Box straddling the left edge: x is clamped to 0.
  o.getBoundingClientRect = () => ({ left: -400, top: 0, width: 600, height: 50 });
  R.fromElement(o);
  assert.deepEqual(seen, [100, 25]);
  assert.ok(innerWidth > 0);
});

test("fromElement skips the point lookup when the box is entirely off-screen", () => {
  const doc = setup('<img id="i" src="a.png"><div id="o"></div>');
  const o = doc.getElementById("o");
  o.getBoundingClientRect = () => ({ left: 0, top: 5000, width: 100, height: 100 });
  let called = false;
  doc.elementsFromPoint = () => { called = true; return [doc.getElementById("i")]; };
  assert.equal(R.fromElement(o), null);
  assert.equal(called, false);
});

test("fromPoint skips picker overlay", () => {
  const doc = setup('<img id="i" src="a.png"><div id="o" data-synthid-picker="outline"></div>');
  doc.elementsFromPoint = () => [doc.getElementById("o"), doc.getElementById("i")];
  assert.equal(R.fromPoint(1, 1).url, "https://example.com/dir/a.png");
  assert.equal(R.fromElement(doc.getElementById("o")), null);
});

test("readBlobUrl reports failure", async () => {
  const res = await R.readBlobUrl("blob:https://example.com/none");
  assert.equal(res.ok, false);
  assert.equal(typeof res.error, "string");
});

test("srcset: commas inside the first URL don't split it", () => {
  for (const [srcset, url] of [
    ["https://x.example/img.jpg?w=1,2 1x, b.jpg 2x", "https://x.example/img.jpg?w=1,2"],
    ["https://x.example/img.jpg?w=1,2", "https://x.example/img.jpg?w=1,2"],
    ["data:image/png;base64,iVBORw0KGgo= 1x, b.jpg 2x", "data:image/png;base64,iVBORw0KGgo="],
    ["a.jpg, b.jpg 2x", "https://example.com/dir/a.jpg"],
    ["a.jpg,, b.jpg 2x", "https://example.com/dir/a.jpg"],
    ["  ,\n a.jpg 1x,b.jpg 2x", "https://example.com/dir/a.jpg"],
    ["a.jpg 100w, b.jpg 200w", "https://example.com/dir/a.jpg"],
    ["a.jpg 1x (future, descriptor), b.jpg 2x", "https://example.com/dir/a.jpg"],
  ]) {
    const doc = setup(`<picture id="p"><source></picture>`);
    doc.querySelector("source").setAttribute("srcset", srcset);
    assert.equal(R.fromElement(doc.getElementById("p")).url, url, srcset);
  }
});

test("right-click on the page itself (body, html) doesn't hit-test the viewport center", () => {
  const doc = setup('<img id="i" src="a.png">');
  let called = false;
  doc.elementsFromPoint = () => {
    called = true;
    return [doc.getElementById("i"), doc.body, doc.documentElement];
  };
  for (const el of [doc.body, doc.documentElement]) {
    el.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 800 });
    assert.equal(R.fromElement(el), null);
  }
  assert.equal(called, false);
  // A page background image is still found.
  doc.body.style.backgroundImage = "url(bg.jpg)";
  assert.equal(R.fromElement(doc.body).url, "https://example.com/dir/bg.jpg");
});

test("media inside open shadow roots (nested) is found under the point", () => {
  const doc = setup('<div id="host"></div><img id="behind" src="behind.png">');
  const host = doc.getElementById("host");
  const outer = host.attachShadow({ mode: "open" });
  outer.innerHTML = '<span id="inner-host"></span>';
  const innerHost = outer.getElementById("inner-host");
  const inner = innerHost.attachShadow({ mode: "open" });
  inner.innerHTML = '<img id="deep" src="deep.png">';
  const deep = inner.getElementById("deep");
  const behind = doc.getElementById("behind");
  // Each scope lists its own elements, retargeted, plus the light-DOM ancestors.
  doc.elementsFromPoint = () => [host, behind, doc.body, doc.documentElement];
  outer.elementsFromPoint = () => [innerHost, host, doc.body, doc.documentElement];
  inner.elementsFromPoint = () => [deep, innerHost, host, doc.body, doc.documentElement];
  assert.equal(R.fromPoint(5, 5).url, "https://example.com/dir/deep.png");
  // An overlay host over a web component: fromElement finds it too.
  const o = doc.createElement("div");
  doc.body.append(o);
  o.getBoundingClientRect = () => ({ left: 0, top: 0, width: 10, height: 10 });
  doc.elementsFromPoint = () => [o, host, behind, doc.body, doc.documentElement];
  assert.equal(R.fromElement(o).url, "https://example.com/dir/deep.png");
  // Closed or missing shadow roots: falls through to what is behind.
  inner.elementsFromPoint = () => [innerHost, host];
  assert.equal(R.fromPoint(5, 5).url, "https://example.com/dir/behind.png");
});

test("page elements named SynthIDResolve or module don't stop the script or get written to", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const src = fs.readFileSync(path.join(__dirname, "../src/content/resolve.js"), "utf8");
  const page = new JSDOM(
    '<!doctype html><body><div id="SynthIDResolve"></div><div id="module"></div><img id="i" src="a.png"></body>',
    { url: "https://example.com/", runScripts: "outside-only" },
  );
  const w = page.window;
  assert.equal(w.SynthIDResolve, w.document.getElementById("SynthIDResolve"), "named property shadows the global");
  w.eval(src);
  assert.equal(Object.prototype.toString.call(w.SynthIDResolve), "[object Object]");
  assert.equal(typeof w.SynthIDResolve.fromElement, "function");
  assert.equal(w.document.getElementById("module").exports, undefined, "the element was not written to");
  assert.equal(w.SynthIDResolve.fromElement(w.document.getElementById("i")).url, "https://example.com/a.png");
  // Loading again keeps the first instance.
  const first = w.SynthIDResolve;
  w.eval(src);
  assert.equal(w.SynthIDResolve, first);
  w.close();
});
