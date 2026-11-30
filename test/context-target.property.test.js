"use strict";

const { test, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { JSDOM } = require("jsdom");
const { implForWrapper } = require("jsdom/lib/generated/idl/utils.js");
const { fc, runs } = require("./helpers/fc");

const CTX_SRC = readFileSync(join(__dirname, "../src/content/context-target.js"), "utf8");

let dom;
afterEach(() => {
  dom?.window.close();
  dom = null;
});

function setup(html = "<!doctype html><body></body>") {
  dom?.window.close();
  dom = new JSDOM(html, { url: "https://example.com/", runScripts: "outside-only" });
  const w = dom.window;
  w.eval(CTX_SRC);
  return w;
}

function fireContextMenu(target, { trusted, composed } = {}) {
  const w = target.ownerDocument?.defaultView || target;
  const ev = new w.MouseEvent("contextmenu", { bubbles: true, cancelable: true, composed: true });
  if (composed) ev.composedPath = () => composed;
  if (trusted) implForWrapper(ev).isTrusted = true;
  implForWrapper(target)._dispatch(implForWrapper(ev));
}

test("[5da1130] context-target tracks only the latest trusted contextmenu element (including open shadow roots), one-shot and connected-only", () => {
  const opArb = fc.oneof(
    fc.record({ kind: fc.constant("menu"), trusted: fc.boolean(), inShadow: fc.boolean(), isText: fc.boolean() }),
    fc.record({ kind: fc.constant("detach") }),
    fc.record({ kind: fc.constant("take") }),
  );

  fc.assert(
    fc.property(fc.array(opArb, { minLength: 1, maxLength: 20 }), (ops) => {
      const w = setup('<div id="host"></div><img id="light">');
      const doc = w.document;
      const host = doc.getElementById("host");
      const light = doc.getElementById("light");
      const shadow = host.attachShadow({ mode: "open" });
      const shadowImg = doc.createElement("img");
      shadow.appendChild(shadowImg);
      const textNode = doc.createTextNode("hi");
      doc.body.appendChild(textNode);

      // Freshly injected (including into an already-open tab) starts empty.
      assert.equal(w.SynthIDContextTarget.take(), null);

      let expected = null;
      for (const op of ops) {
        if (op.kind === "menu") {
          if (op.isText) {
            fireContextMenu(textNode, { trusted: op.trusted, composed: [textNode, doc.body] });
            if (op.trusted) expected = null;
          } else if (op.inShadow) {
            if (!shadowImg.isConnected) shadow.appendChild(shadowImg);
            fireContextMenu(host, { trusted: op.trusted, composed: [shadowImg, shadow, host, doc.body] });
            if (op.trusted) expected = shadowImg;
          } else {
            if (!light.isConnected) doc.body.appendChild(light);
            fireContextMenu(light, { trusted: op.trusted, composed: [light, doc.body] });
            if (op.trusted) expected = light;
          }
        } else if (op.kind === "detach") {
          if (expected) expected.remove();
        } else {
          const got = w.SynthIDContextTarget.take();
          const want = expected && expected.isConnected ? expected : null;
          assert.equal(got, want);
          // Always one-shot: a second take() without an intervening trusted contextmenu is null.
          assert.equal(w.SynthIDContextTarget.take(), null);
          expected = null;
        }
      }
    }),
    runs(25),
  );
});

test("[33f1849] named DOM elements and non-plain spoofed globals named SynthIDContextTarget cannot block or hijack context-target.js", () => {
  fc.assert(
    fc.property(fc.constantFrom("div", "embed", "object", "form"), fc.boolean(), (tag, setSpoof) => {
      dom?.window.close();
      dom = new JSDOM(
        `<!doctype html><body><${tag} id="SynthIDContextTarget" name="SynthIDContextTarget"></${tag}><img id="i"></body>`,
        { url: "https://example.com/", runScripts: "outside-only" },
      );
      const w = dom.window;
      if (setSpoof) {
        const fake = () => {};
        fake.take = () => w.document.getElementById("i");
        w.SynthIDContextTarget = fake;
      }
      w.eval(CTX_SRC);
      assert.equal(Object.prototype.toString.call(w.SynthIDContextTarget), "[object Object]");
      const first = w.SynthIDContextTarget;
      w.eval(CTX_SRC);
      assert.equal(w.SynthIDContextTarget, first);

      const img = w.document.getElementById("i");
      fireContextMenu(img, { trusted: true });
      assert.equal(w.SynthIDContextTarget.take(), img);
      assert.equal(w.SynthIDContextTarget.take(), null);
    }),
    runs(12),
  );
});
