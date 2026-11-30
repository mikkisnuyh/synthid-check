"use strict";

const { test, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { JSDOM } = require("jsdom");
const { implForWrapper } = require("jsdom/lib/generated/idl/utils.js");
const { fc, runs } = require("./helpers/fc");

const read = (f) => readFileSync(join(__dirname, "../src/content", f), "utf8");
const RESOLVE_SRC = read("resolve.js");
const PICKER_SRC = read("picker.js");
const SWALLOWED = ["mousedown", "mouseup", "pointerdown", "pointerup", "touchstart", "auxclick", "dblclick"];

let dom;
afterEach(() => {
  dom?.window.close();
  dom = null;
});

function setup(html = "", contentType = "text/html") {
  dom?.window.close();
  dom = new JSDOM(html || "<!doctype html><html><body></body></html>", {
    url: "https://example.com/",
    runScripts: "outside-only",
    contentType,
  });
  const w = dom.window;
  const messages = [];
  w.browser = { runtime: { sendMessage: (m) => (messages.push(m), Promise.resolve()) } };
  w.eval(RESOLVE_SRC);
  w.eval(PICKER_SRC);
  return { w, messages };
}

function fireTrusted(target, event) {
  implForWrapper(event).isTrusted = true;
  implForWrapper(target)._dispatch(implForWrapper(event));
  return event;
}

const armed = (w) => !!w.document.querySelector('[data-synthid-picker="hint"]');
const outlineEl = (w) => w.document.querySelector('[data-synthid-picker="outline"]');

test("[da24479][33f1849] named DOM elements and non-plain objects named SynthIDPicker never block or replace the picker", () => {
  fc.assert(
    fc.property(
      fc.constantFrom("div", "embed", "object", "form"),
      fc.boolean(),
      (tag, setCallableSpoof) => {
        dom?.window.close();
        dom = new JSDOM(
          `<!doctype html><body><${tag} id="SynthIDPicker" name="SynthIDPicker"></${tag}></body>`,
          { url: "https://example.com/", runScripts: "outside-only" },
        );
        const w = dom.window;
        w.browser = { runtime: { sendMessage: () => Promise.resolve() } };
        if (setCallableSpoof) {
          const fake = () => {};
          fake.start = () => {};
          w.SynthIDPicker = fake;
        }
        w.eval(RESOLVE_SRC);
        w.eval(PICKER_SRC);
        assert.equal(Object.prototype.toString.call(w.SynthIDPicker), "[object Object]");
        const first = w.SynthIDPicker;
        w.eval(PICKER_SRC);
        assert.equal(w.SynthIDPicker, first);

        w.SynthIDPicker.start();
        assert.ok(armed(w));
      },
    ),
    runs(12),
  );
});

test("[da24479][33f1849] untrusted events never pick, swallow, or disarm the picker", () => {
  const untrustedKind = fc.constantFrom(...SWALLOWED, "click", "escape", "pagehide", "blur");

  fc.assert(
    fc.property(
      fc.array(untrustedKind, { minLength: 1, maxLength: 12 }),
      fc.integer({ min: 0, max: 500 }),
      fc.integer({ min: 0, max: 500 }),
      (kinds, x, y) => {
        const { w, messages } = setup('<img id="i" src="https://example.com/a.png">');
        w.document.elementsFromPoint = () => [w.document.getElementById("i")];
        const seen = [];
        for (const t of [...SWALLOWED, "click"]) w.document.body.addEventListener(t, (e) => seen.push(e.type));

        w.SynthIDPicker.start();
        assert.ok(armed(w));

        for (const k of kinds) {
          if (k === "pagehide" || k === "blur") {
            const ev = new w.Event(k, { bubbles: false, cancelable: true });
            w.dispatchEvent(ev);
            assert.equal(ev.defaultPrevented, false);
          } else if (k === "escape") {
            const ev = new w.KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" });
            w.document.body.dispatchEvent(ev);
            assert.equal(ev.defaultPrevented, false);
          } else if (k === "touchstart") {
            const ev = new w.Event("touchstart", { bubbles: true, cancelable: true });
            w.document.body.dispatchEvent(ev);
            assert.equal(ev.defaultPrevented, false);
          } else {
            const ev = new w.MouseEvent(k, { bubbles: true, cancelable: true, clientX: x, clientY: y });
            w.document.body.dispatchEvent(ev);
            assert.equal(ev.defaultPrevented, false);
          }
        }

        assert.ok(armed(w));
        assert.deepEqual(messages, []);
        const expectedPageEvents = kinds.filter((k) => k !== "pagehide" && k !== "blur" && k !== "escape");
        assert.deepEqual(seen, expectedPageEvents);
      },
    ),
    runs(15),
  );
});

test("[33f1849] trusted pointer events are swallowed (with touchstart uncanceled) while armed, and restored after disarm", () => {
  fc.assert(
    fc.property(
      fc.array(fc.constantFrom(...SWALLOWED), { minLength: 1, maxLength: 12 }),
      fc.constantFrom("escape", "click"),
      (events, disarmBy) => {
        const { w, messages } = setup('<img id="i" src="https://example.com/a.png">');
        w.document.elementsFromPoint = () => [w.document.getElementById("i")];
        const seen = [];
        for (const t of SWALLOWED) w.document.body.addEventListener(t, (e) => seen.push(e.type));

        w.SynthIDPicker.start();
        // Starting twice is idempotent.
        w.SynthIDPicker.start();
        assert.equal(w.document.querySelectorAll('[data-synthid-picker="hint"]').length, 1);

        for (const t of events) {
          const ev =
            t === "touchstart"
              ? new w.Event("touchstart", { bubbles: true, cancelable: true })
              : new w.MouseEvent(t, { bubbles: true, cancelable: true, clientX: 5, clientY: 5 });
          fireTrusted(w.document.body, ev);
          assert.equal(ev.defaultPrevented, t !== "touchstart");
        }
        assert.deepEqual(seen, []);
        assert.ok(armed(w));

        if (disarmBy === "escape") {
          fireTrusted(w.document.body, new w.KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" }));
          assert.deepEqual(messages, []);
        } else {
          fireTrusted(w.document.body, new w.MouseEvent("click", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }));
          assert.equal(messages.length, 1);
          assert.equal(messages[0].type, "synthid:picked");
          assert.deepEqual({ ...messages[0].media }, {
            kind: "image",
            url: "https://example.com/a.png",
            isBlob: false,
            isMediaSource: false,
          });
        }
        assert.ok(!armed(w));

        for (const t of events) {
          const ev =
            t === "touchstart"
              ? new w.Event("touchstart", { bubbles: true, cancelable: true })
              : new w.MouseEvent(t, { bubbles: true, cancelable: true, clientX: 5, clientY: 5 });
          fireTrusted(w.document.body, ev);
          assert.equal(ev.defaultPrevented, false);
        }
        assert.deepEqual(seen, events);
      },
    ),
    runs(15),
  );
});

test("[33f1849] trusted element blur keeps picker armed, while window blur or pagehide disarms and allows restart", () => {
  fc.assert(
    fc.property(
      fc.array(fc.constantFrom("input", "div", "img"), { maxLength: 5 }),
      fc.constantFrom("pagehide", "windowBlur"),
      (blurTags, leaveEvent) => {
        const markup = blurTags.map((t, i) => `<${t} id="b${i}"></${t}>`).join("");
        const { w, messages } = setup(markup);
        w.SynthIDPicker.start();
        assert.ok(armed(w));

        for (let i = 0; i < blurTags.length; i++) {
          fireTrusted(w.document.getElementById(`b${i}`), new w.Event("blur", { bubbles: false }));
          assert.ok(armed(w));
        }

        fireTrusted(w, new w.Event(leaveEvent === "pagehide" ? "pagehide" : "blur", { bubbles: false }));
        assert.ok(!armed(w));
        assert.deepEqual(messages, []);

        // Can cleanly restart afterwards.
        w.SynthIDPicker.start();
        assert.ok(armed(w));
      },
    ),
    runs(15),
  );
});

test("[33f1849] picker creates HTML-namespaced overlay elements across HTML/SVG/XHTML and is safe when root is missing", () => {
  fc.assert(
    fc.property(
      fc.constantFrom(
        { ct: "text/html", markup: "<!doctype html><body></body>" },
        { ct: "image/svg+xml", markup: '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"></svg>' },
        { ct: "application/xhtml+xml", markup: '<html xmlns="http://www.w3.org/1999/xhtml"><body/></html>' },
      ),
      fc.boolean(),
      ({ ct, markup }, removeRoot) => {
        const { w } = setup(markup, ct);
        if (removeRoot) {
          w.document.documentElement.remove();
          w.SynthIDPicker.start();
          assert.ok(!armed(w));
          return;
        }
        w.SynthIDPicker.start();
        assert.ok(armed(w));
        const hint = w.document.querySelector('[data-synthid-picker="hint"]');
        const out = outlineEl(w);
        assert.equal(hint.namespaceURI, "http://www.w3.org/1999/xhtml");
        assert.equal(out.namespaceURI, "http://www.w3.org/1999/xhtml");
        assert.equal(typeof out.style.display, "string");
      },
    ),
    runs(12),
  );
});

test("[fb9a89d][bf5e325] hover outline tracks positive rects, hides on scroll or miss, and re-shows on subsequent move", () => {
  const stepArb = fc.oneof(
    fc.record({
      kind: fc.constant("hit"),
      left: fc.integer({ min: 0, max: 500 }),
      top: fc.integer({ min: 0, max: 500 }),
      width: fc.integer({ min: 1, max: 300 }),
      height: fc.integer({ min: 1, max: 300 }),
    }),
    fc.record({ kind: fc.constant("zero") }),
    fc.record({ kind: fc.constant("miss") }),
    fc.record({ kind: fc.constant("scroll") }),
  );

  fc.assert(
    fc.property(fc.array(stepArb, { minLength: 1, maxLength: 15 }), (steps) => {
      const { w } = setup('<img id="i" src="https://example.com/a.png">');
      const img = w.document.getElementById("i");
      let currentHit = null;
      w.document.elementsFromPoint = () => (currentHit ? [img] : []);

      w.SynthIDPicker.start();
      const out = outlineEl(w);
      let expectedShown = false;

      for (const s of steps) {
        if (s.kind === "scroll") {
          fireTrusted(w, new w.Event("scroll", { bubbles: false }));
          expectedShown = false;
        } else if (s.kind === "miss") {
          currentHit = null;
          fireTrusted(w.document.body, new w.MouseEvent("mousemove", { bubbles: true, clientX: 5, clientY: 5 }));
          expectedShown = false;
        } else if (s.kind === "zero") {
          currentHit = true;
          img.getBoundingClientRect = () => ({ left: 0, top: 0, width: 0, height: 0 });
          fireTrusted(w.document.body, new w.MouseEvent("mousemove", { bubbles: true, clientX: 5, clientY: 5 }));
          expectedShown = false;
        } else {
          currentHit = true;
          img.getBoundingClientRect = () => ({ left: s.left, top: s.top, width: s.width, height: s.height });
          fireTrusted(w.document.body, new w.MouseEvent("mousemove", { bubbles: true, clientX: 5, clientY: 5 }));
          expectedShown = true;
          assert.equal(out.style.transform, `translate3d(${s.left}px, ${s.top}px, 0px)`);
          assert.equal(out.style.width, `${s.width}px`);
          assert.equal(out.style.height, `${s.height}px`);
        }
        assert.equal(out.style.display, expectedShown ? "block" : "none");
      }
    }),
    runs(15),
  );
});
