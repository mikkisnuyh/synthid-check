"use strict";
const { test, afterEach } = require("node:test"), assert = require("node:assert/strict");
const { readFileSync } = require("node:fs"), { join } = require("node:path");
const { JSDOM } = require("jsdom"), { implForWrapper } = require("jsdom/lib/generated/idl/utils.js");

const read = (f) => readFileSync(join(__dirname, "../src/content", f), "utf8");
const RESOLVE_SRC = read("resolve.js"), PICKER_SRC = read("picker.js");
const SWALLOWED = ["mousedown", "mouseup", "pointerdown", "pointerup", "auxclick", "dblclick"];

let dom, messages;
afterEach(() => { dom?.window.close(); dom = null; });
function setup(html = "") {
  dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, { url: "https://example.com/", runScripts: "outside-only" });
  const w = dom.window; messages = [];
  w.browser = { runtime: { sendMessage: (m) => (messages.push(m), Promise.resolve()) } };
  w.eval(RESOLVE_SRC); w.eval(PICKER_SRC);
  return w;
}
function fire(target, event) {
  implForWrapper(event).isTrusted = true;
  implForWrapper(target)._dispatch(implForWrapper(event));
  return event;
}
const mouse = (w, type) => new w.MouseEvent(type, { bubbles: true, cancelable: true, clientX: 5, clientY: 5 });
const plain = (w, type, bubbles = true) => new w.Event(type, { bubbles, cancelable: true });
const armed = (w) => !!w.document.querySelector('[data-synthid-picker="hint"]');
const pageListener = (w) => {
  const seen = [];
  for (const t of [...SWALLOWED, "touchstart"]) w.document.body.addEventListener(t, (e) => seen.push(e.type));
  return seen;
};

test("while picking, pointer input around the click never reaches the page", () => {
  const w = setup(), seen = pageListener(w); w.SynthIDPicker.start(); assert.ok(armed(w));
  for (const t of SWALLOWED) assert.ok(fire(w.document.body, mouse(w, t)).defaultPrevented, t + " is cancelled");
  assert.ok(!fire(w.document.body, plain(w, "touchstart")).defaultPrevented);
  assert.deepEqual(seen, []); assert.ok(armed(w));
});
test("after Escape the listeners are gone: the page gets its input again", () => {
  const w = setup(), seen = pageListener(w); w.SynthIDPicker.start();
  fire(w.document.body, new w.KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" }));
  assert.ok(!armed(w));
  for (const t of SWALLOWED) assert.ok(!fire(w.document.body, mouse(w, t)).defaultPrevented);
  fire(w.document.body, plain(w, "touchstart"));
  assert.deepEqual(seen, [...SWALLOWED, "touchstart"]); assert.deepEqual(messages, []);
});
test("leaving the page (pagehide) cancels the picker", () => {
  const w = setup(), seen = pageListener(w); w.SynthIDPicker.start();
  fire(w, plain(w, "pagehide", false)); assert.ok(!armed(w));
  fire(w.document.body, mouse(w, "pointerdown")); assert.deepEqual(seen, ["pointerdown"]);
});
test("focus leaving the window (e.g. into a frame) cancels; an element's blur doesn't", () => {
  const w = setup('<input id="i">'); w.SynthIDPicker.start();
  fire(w.document.getElementById("i"), plain(w, "blur", false)); assert.ok(armed(w));
  fire(w, plain(w, "blur", false)); assert.ok(!armed(w));
  w.SynthIDPicker.start(); assert.ok(armed(w));
});
test("untrusted pagehide/blur from the page don't cancel", () => {
  const w = setup(); w.SynthIDPicker.start();
  w.dispatchEvent(plain(w, "pagehide", false)); w.dispatchEvent(plain(w, "blur", false));
  assert.ok(armed(w));
});
test("a page element named SynthIDPicker doesn't stop the script", () => {
  const w = setup('<embed name="SynthIDPicker"><div id="SynthIDPicker"></div>');
  assert.equal(Object.prototype.toString.call(w.SynthIDPicker), "[object Object]");
  w.SynthIDPicker.start(); assert.ok(armed(w));
});
