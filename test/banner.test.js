"use strict";
const { test, afterEach } = require("node:test"), assert = require("node:assert/strict");
const { readFileSync } = require("node:fs"), { join } = require("node:path"), { JSDOM } = require("jsdom");
const BANNER = readFileSync(join(__dirname, "../src/content/banner.js"), "utf8");

let dom;
afterEach(() => { dom?.window.close(); dom = null; });
function setup(markup = "<!doctype html><body></body>", contentType = "text/html") {
  dom = new JSDOM(markup, { url: "https://example.com/", runScripts: "outside-only", contentType });
  const w = dom.window, attach = w.Element.prototype.attachShadow;
  w.Element.prototype.attachShadow = function (init) {
    const r = attach.call(this, init);
    if (this.localName === "synthid-check-banner") w.__bannerRoot = r;
    return r;
  };
  return w;
}
const load = (w) => w.eval(BANNER);
const box = (w) => w.__bannerRoot?.querySelector(".box");
const visible = (w) => !!box(w) && !box(w).hidden;
const text = (w) => box(w).querySelector(".msg").textContent;
const actionBtn = (w, label) => [...box(w).querySelectorAll(".actions button")].find((b) => b.textContent === label);

test("hide(owner) only hides that owner's banner; hide() hides any", () => {
  const w = setup(); load(w); const B = w.SynthIDBanner;
  B.show({ message: "from synthid.js" }); B.hide("notice");
  assert.ok(visible(w)); assert.equal(text(w), "from synthid.js");
  B.show({ message: "a notice", owner: "notice" }); B.hide(null);
  assert.ok(visible(w)); B.hide("notice"); assert.ok(!visible(w));
  B.show({ message: "from synthid.js" }); B.hide(); assert.ok(!visible(w));
  B.show({ message: "a notice", owner: "notice" }); B.hide(); assert.ok(!visible(w));
});
test("dismissing a notice doesn't fire the null-owner handler", () => {
  const w = setup(); load(w); const B = w.SynthIDBanner, seen = [];
  B.onAction((id) => seen.push("page:" + id));
  B.show({ message: "a notice", owner: "notice" }); box(w).querySelector(".close").click();
  assert.ok(!visible(w)); assert.deepEqual(seen, []);
  B.onAction((id) => seen.push("notice:" + id), "notice");
  B.show({ message: "a notice", owner: "notice" }); box(w).querySelector(".close").click();
  assert.deepEqual(seen, ["notice:dismiss"]);
  B.show({ message: "from synthid.js" }); box(w).querySelector(".close").click();
  assert.deepEqual(seen, ["notice:dismiss", "page:dismiss"]);
});
test("an action button fires the handler of the owner that showed it", () => {
  const w = setup(); load(w); const B = w.SynthIDBanner, seen = [];
  B.onAction((id) => seen.push("page:" + id)); B.onAction((id) => seen.push("notice:" + id), "notice");
  B.show({ message: "x", actions: [{ id: "retry", label: "Retry" }] }); actionBtn(w, "Retry").click();
  B.show({ message: "y", owner: "notice", actions: [{ id: "ok", label: "OK" }] }); actionBtn(w, "OK").click();
  assert.deepEqual(seen, ["page:retry", "notice:ok"]);
  B.onAction(null, "notice"); actionBtn(w, "OK").click();
  B.show({ message: "x", actions: [{ id: "retry", label: "Retry" }] }); actionBtn(w, "Retry").click();
  assert.deepEqual(seen, ["page:retry", "notice:ok", "page:retry"]);
});
test("page elements named SynthIDBanner don't stop the script", () => {
  const w = setup('<!doctype html><body><div id="SynthIDBanner"></div><form name="SynthIDBanner"></form></body>');
  assert.notEqual(w.SynthIDBanner, undefined);
  const fake = Object.assign(function () {}, { show() {}, hide() {}, onAction() {} });
  load(w); assert.equal(Object.prototype.toString.call(w.SynthIDBanner), "[object Object]");
  w.SynthIDBanner.show({ message: "hello" }); assert.ok(visible(w));
  const w2 = setup(); w2.SynthIDBanner = fake; load(w2);
  assert.notEqual(w2.SynthIDBanner, fake); w2.SynthIDBanner.show({ message: "hello" }); assert.ok(visible(w2));
});
test("loading twice keeps the first banner and its handlers", () => {
  const w = setup(); load(w); const first = w.SynthIDBanner; load(w); assert.equal(w.SynthIDBanner, first);
});
test("page CSS can't hide the host", () => {
  const w = setup(); load(w); w.SynthIDBanner.show({ message: "x" });
  assert.match(w.__bannerRoot.querySelector("style").textContent, /:host\s*\{\s*all:\s*initial\s*!important;\s*display:\s*block\s*!important;\s*\}/);
});
test("works in an SVG document (an image opened on its own)", () => {
  const w = setup('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>', "image/svg+xml");
  assert.equal(w.document.documentElement.localName, "svg"); load(w);
  w.SynthIDBanner.show({ title: "T", message: "in svg", actions: [{ id: "a", label: "A" }] });
  const host = w.document.querySelector("synthid-check-banner");
  assert.equal(host.parentNode, w.document.documentElement);
  assert.equal(host.namespaceURI, "http://www.w3.org/1999/xhtml");
  assert.ok(visible(w)); assert.equal(text(w), "in svg");
  w.SynthIDBanner.hide(); assert.ok(!visible(w));
});
test("no root element: show and hide don't throw", () => {
  const w = setup(); load(w); w.document.documentElement.remove();
  assert.equal(w.document.documentElement, null);
  w.SynthIDBanner.show({ message: "x" }); w.SynthIDBanner.hide(); w.SynthIDBanner.hide("notice");
});
