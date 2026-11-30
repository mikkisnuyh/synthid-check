"use strict";

// Tests for src/content/picker.js, loaded into a fresh jsdom window per test.

const { test, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");
const { implForWrapper } = require("jsdom/lib/generated/idl/utils.js");

const RESOLVE_SRC = fs.readFileSync(path.join(__dirname, "../src/content/resolve.js"), "utf8");
const PICKER_SRC = fs.readFileSync(path.join(__dirname, "../src/content/picker.js"), "utf8");
const SWALLOWED = ["mousedown", "mouseup", "pointerdown", "pointerup", "auxclick", "dblclick"];

let dom;
let messages;

afterEach(() => {
  dom?.window.close();
  dom = null;
});

function setup(html = "") {
  dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, {
    url: "https://example.com/",
    runScripts: "outside-only",
  });
  const w = dom.window;
  messages = [];
  w.browser = { runtime: { sendMessage: (m) => (messages.push(m), Promise.resolve()) } };
  w.eval(RESOLVE_SRC);
  w.eval(PICKER_SRC);
  return w;
}

// Script-created events are untrusted; dispatch through jsdom's impl with the flag set.
function fire(target, event) {
  implForWrapper(event).isTrusted = true;
  implForWrapper(target)._dispatch(implForWrapper(event));
  return event;
}

const mouse = (w, type) => new w.MouseEvent(type, { bubbles: true, cancelable: true, clientX: 5, clientY: 5 });
const plain = (w, type, bubbles = true) => new w.Event(type, { bubbles, cancelable: true });
const armed = (w) => !!w.document.querySelector('[data-synthid-picker="hint"]');

function pageListener(w) {
  const seen = [];
  for (const type of [...SWALLOWED, "touchstart"]) w.document.body.addEventListener(type, (e) => seen.push(e.type));
  return seen;
}

test("while picking, pointer input around the click never reaches the page", () => {
  const w = setup();
  const seen = pageListener(w);
  w.SynthIDPicker.start();
  assert.ok(armed(w));
  for (const type of SWALLOWED) {
    const e = fire(w.document.body, mouse(w, type));
    assert.ok(e.defaultPrevented, type + " is cancelled");
  }
  const touch = fire(w.document.body, plain(w, "touchstart"));
  // Not cancelled: that would also cancel the tap's click, which is the pick.
  assert.ok(!touch.defaultPrevented);
  assert.deepEqual(seen, []);
  assert.ok(armed(w), "none of them ends the picker");
});

test("after Escape the listeners are gone: the page gets its input again", () => {
  const w = setup();
  const seen = pageListener(w);
  w.SynthIDPicker.start();
  fire(w.document.body, new w.KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" }));
  assert.ok(!armed(w));
  for (const type of SWALLOWED) assert.ok(!fire(w.document.body, mouse(w, type)).defaultPrevented);
  fire(w.document.body, plain(w, "touchstart"));
  assert.deepEqual(seen, [...SWALLOWED, "touchstart"]);
  assert.deepEqual(messages, []);
});

test("leaving the page (pagehide) cancels the picker", () => {
  const w = setup();
  const seen = pageListener(w);
  w.SynthIDPicker.start();
  fire(w, plain(w, "pagehide", false));
  assert.ok(!armed(w));
  fire(w.document.body, mouse(w, "pointerdown"));
  assert.deepEqual(seen, ["pointerdown"]);
});

test("focus leaving the window (e.g. into a frame) cancels; an element's blur doesn't", () => {
  const w = setup('<input id="i">');
  w.SynthIDPicker.start();
  fire(w.document.getElementById("i"), plain(w, "blur", false));
  assert.ok(armed(w), "blur of an element inside the page");
  fire(w, plain(w, "blur", false));
  assert.ok(!armed(w));
  // Can be started again afterwards.
  w.SynthIDPicker.start();
  assert.ok(armed(w));
});

test("untrusted pagehide/blur from the page don't cancel", () => {
  const w = setup();
  w.SynthIDPicker.start();
  w.dispatchEvent(plain(w, "pagehide", false));
  w.dispatchEvent(plain(w, "blur", false));
  assert.ok(armed(w));
});

test("a page element named SynthIDPicker doesn't stop the script", () => {
  dom = new JSDOM('<!doctype html><html><body><embed name="SynthIDPicker"><div id="SynthIDPicker"></div></body></html>', {
    url: "https://example.com/",
    runScripts: "outside-only",
  });
  const w = dom.window;
  w.eval(RESOLVE_SRC);
  w.eval(PICKER_SRC);
  assert.equal(Object.prototype.toString.call(w.SynthIDPicker), "[object Object]");
  w.SynthIDPicker.start();
  assert.ok(armed(w));
});
