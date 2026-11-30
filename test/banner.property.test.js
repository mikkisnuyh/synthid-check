"use strict";

const { test, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { JSDOM } = require("jsdom");
const { fc, runs } = require("./helpers/fc");

const BANNER_SRC = readFileSync(join(__dirname, "../src/content/banner.js"), "utf8");
const VALID_STATES = ["info", "working", "warn", "error", "success"];

let dom;
afterEach(() => {
  dom?.window.close();
  dom = null;
});

function setup(markup = "<!doctype html><body></body>", contentType = "text/html") {
  dom?.window.close();
  dom = new JSDOM(markup, { url: "https://example.com/", runScripts: "outside-only", contentType });
  const w = dom.window;
  const attach = w.Element.prototype.attachShadow;
  w.Element.prototype.attachShadow = function (init) {
    const r = attach.call(this, init);
    if (this.localName === "synthid-check-banner") w.__bannerRoot = r;
    return r;
  };
  return w;
}

const box = (w) => w.__bannerRoot?.querySelector(".box");
const normOwner = (o) => (typeof o === "string" ? o : null);

test("[ddb9d1e][33f1849] named DOM elements and incomplete/non-plain SynthIDBanner spoofs never stop or hijack banner.js", () => {
  fc.assert(
    fc.property(
      fc.constantFrom("div", "form", "embed", "object"),
      fc.constantFrom("none", "callable", "missingHide", "missingOnAction"),
      fc.string({ maxLength: 30 }),
      (tag, spoofKind, msg) => {
        const w = setup(`<!doctype html><body><${tag} id="SynthIDBanner" name="SynthIDBanner"></${tag}></body>`);
        if (spoofKind === "callable") {
          w.SynthIDBanner = Object.assign(() => {}, { show() {}, hide() {}, onAction() {} });
        } else if (spoofKind === "missingHide") {
          w.SynthIDBanner = { show() {}, onAction() {} };
        } else if (spoofKind === "missingOnAction") {
          w.SynthIDBanner = { show() {}, hide() {} };
        }

        w.eval(BANNER_SRC);
        assert.equal(Object.prototype.toString.call(w.SynthIDBanner), "[object Object]");
        const first = w.SynthIDBanner;
        const fired = [];
        first.onAction((id) => fired.push(id));

        // Second injection keeps the first banner instance and its handler.
        w.eval(BANNER_SRC);
        assert.equal(w.SynthIDBanner, first);

        w.SynthIDBanner.show({ message: msg, actions: [{ id: "go", label: "Go" }] });
        assert.equal(box(w).hidden, false);
        assert.equal(box(w).querySelector(".msg").textContent, msg);
        box(w).querySelector(".actions button").click();
        assert.deepEqual(fired, ["go"]);
      },
    ),
    runs(15),
  );
});

test("[33f1849] per-owner isolation: show, hide, onAction, action clicks, and dismiss never leak across owners", () => {
  const ownerArb = fc.constantFrom(undefined, null, 42, "", "notice", "other");
  const actionArb = fc.record({
    id: fc.stringMatching(/^[a-z0-9_-]{1,8}$/),
    label: fc.string({ minLength: 1, maxLength: 12 }),
    primary: fc.boolean(),
  });
  const opArb = fc.oneof(
    fc.record({
      kind: fc.constant("show"),
      owner: ownerArb,
      state: fc.constantFrom(...VALID_STATES, "bogus"),
      title: fc.string({ maxLength: 15 }),
      message: fc.string({ maxLength: 20 }),
      actions: fc.array(actionArb, { maxLength: 3 }),
    }),
    fc.record({ kind: fc.constant("hide"), owner: ownerArb }),
    fc.record({ kind: fc.constant("hideAny") }),
    fc.record({ kind: fc.constant("setHandler"), owner: ownerArb, clear: fc.boolean() }),
    fc.record({ kind: fc.constant("clickAction"), idx: fc.integer({ min: 0, max: 2 }) }),
    fc.record({ kind: fc.constant("clickClose") }),
  );

  fc.assert(
    fc.property(fc.array(opArb, { minLength: 1, maxLength: 30 }), (ops) => {
      const w = setup();
      w.eval(BANNER_SRC);
      const B = w.SynthIDBanner;

      let modelVisible = false;
      let modelOwner = null;
      let modelShownActions = [];
      const modelHandlers = new Map();
      const observedEvents = [];
      const modelEvents = [];
      let handlerCounter = 0;

      for (const op of ops) {
        if (op.kind === "show") {
          B.show({
            owner: op.owner,
            state: op.state,
            title: op.title,
            message: op.message,
            actions: op.actions,
          });
          modelVisible = true;
          modelOwner = normOwner(op.owner);
          modelShownActions = op.actions;
        } else if (op.kind === "hide") {
          B.hide(op.owner);
          // hide(undefined) is hide(): it hides whatever is shown, regardless of owner.
          if (op.owner === undefined || normOwner(op.owner) === modelOwner) modelVisible = false;
        } else if (op.kind === "hideAny") {
          B.hide();
          modelVisible = false;
        } else if (op.kind === "setHandler") {
          const key = normOwner(op.owner);
          if (op.clear) {
            B.onAction(null, op.owner);
            modelHandlers.delete(key);
          } else {
            const tag = ++handlerCounter;
            B.onAction((id) => observedEvents.push([key, tag, id]), op.owner);
            modelHandlers.set(key, tag);
          }
        } else if (op.kind === "clickAction") {
          if (modelVisible && modelShownActions.length > 0) {
            const i = op.idx % modelShownActions.length;
            const btns = box(w).querySelectorAll(".actions button");
            btns[i].click();
            const tag = modelHandlers.get(modelOwner);
            if (tag !== undefined) modelEvents.push([modelOwner, tag, modelShownActions[i].id]);
          }
        } else if (op.kind === "clickClose") {
          if (box(w)) {
            box(w).querySelector(".close").click();
            const tag = modelHandlers.get(modelOwner);
            if (tag !== undefined) modelEvents.push([modelOwner, tag, "dismiss"]);
            modelVisible = false;
          }
        }

        if (box(w)) assert.equal(!box(w).hidden, modelVisible);
        assert.deepEqual(observedEvents, modelEvents);
      }
    }),
    runs(25),
  );
});

test("[bf5e325] identical-banner deduplication skips DOM rebuild for the same owner, but updates for a new owner or after hide()", () => {
  fc.assert(
    fc.property(
      fc.constantFrom(...VALID_STATES),
      fc.string({ minLength: 1, maxLength: 20 }),
      fc.string({ minLength: 1, maxLength: 20 }),
      (state, title, message) => {
        const w = setup();
        w.eval(BANNER_SRC);
        const B = w.SynthIDBanner;
        const fired = [];
        B.onAction((id) => fired.push(["a", id]), "a");
        B.onAction((id) => fired.push(["b", id]), "b");

        const payload = { state, title, message, actions: [{ id: "act", label: "Act" }] };
        B.show({ ...payload, owner: "a" });
        const firstBtn = box(w).querySelector(".actions button");

        // Exact same payload & owner: no rebuild.
        B.show({ ...payload, owner: "a" });
        assert.equal(box(w).querySelector(".actions button"), firstBtn);

        // Exact same payload but different owner: must switch owner so hide("a") won't hide "b" and action fires "b".
        B.show({ ...payload, owner: "b" });
        B.hide("a");
        assert.equal(box(w).hidden, false);
        box(w).querySelector(".actions button").click();
        assert.deepEqual(fired, [["b", "act"]]);

        // After hide(), showing identical payload & owner re-shows the banner.
        B.hide("b");
        assert.equal(box(w).hidden, true);
        B.show({ ...payload, owner: "b" });
        assert.equal(box(w).hidden, false);
      },
    ),
    runs(15),
  );
});

test("[cb4cb03] title, message, and action labels are rendered via textContent only and never parsed as HTML", () => {
  const htmlLike = fc
    .array(
      fc.oneof(
        fc.constant("<img src=x onerror=alert(1)>"),
        fc.constant("<script>window.__xss=1</script>"),
        fc.constant("<svg onload=alert(1)>"),
        fc.constant("<b>bold</b>"),
        fc.string({ maxLength: 15 }),
      ),
      { minLength: 1, maxLength: 4 },
    )
    .map((parts) => parts.join(""));

  fc.assert(
    fc.property(htmlLike, htmlLike, htmlLike, (title, message, label) => {
      const w = setup();
      w.eval(BANNER_SRC);
      const safeLabel = label || "fallback";
      w.SynthIDBanner.show({ title, message, actions: [{ id: "id", label }] });

      const titleSpan = box(w).querySelector(".title span:last-child");
      const msgEl = box(w).querySelector(".msg");
      const btn = box(w).querySelector(".actions button");
      assert.equal(titleSpan.textContent, title);
      assert.equal(titleSpan.children.length, 0);
      assert.equal(msgEl.textContent, message);
      assert.equal(msgEl.children.length, 0);
      assert.equal(btn.textContent, label ? label : "id");
      assert.equal(btn.children.length, 0);
      assert.ok(safeLabel.length > 0);
    }),
    runs(20),
  );
});

test("[33f1849] host CSS forces display:block !important and normalizes arbitrary state values", () => {
  fc.assert(
    fc.property(fc.string({ maxLength: 16 }), (rawState) => {
      const w = setup();
      w.eval(BANNER_SRC);
      w.SynthIDBanner.show({ state: rawState, message: "m" });
      const css = w.__bannerRoot.querySelector("style").textContent;
      assert.match(css, /:host\s*\{\s*all:\s*initial\s*!important;\s*display:\s*block\s*!important;\s*\}/);
      const expected = VALID_STATES.includes(rawState) ? rawState : "info";
      assert.equal(box(w).getAttribute("data-state"), expected);
    }),
    runs(20),
  );
});

test("[33f1849] banner uses HTML-namespaced elements across HTML/SVG/XHTML, recovers from host detachment, and is safe without a root", () => {
  fc.assert(
    fc.property(
      fc.constantFrom(
        { ct: "text/html", markup: "<!doctype html><body></body>" },
        { ct: "image/svg+xml", markup: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>' },
        { ct: "application/xhtml+xml", markup: '<html xmlns="http://www.w3.org/1999/xhtml"><body/></html>' },
      ),
      fc.boolean(),
      ({ ct, markup }, detachFirst) => {
        const w = setup(markup, ct);
        w.eval(BANNER_SRC);
        w.SynthIDBanner.show({ title: "T", message: "hello", actions: [{ id: "ok", label: "OK" }] });
        const host = w.document.querySelector("synthid-check-banner");
        assert.equal(host.namespaceURI, "http://www.w3.org/1999/xhtml");
        assert.equal(box(w).namespaceURI, "http://www.w3.org/1999/xhtml");
        assert.equal(box(w).hidden, false);

        if (detachFirst) {
          host.remove();
          w.SynthIDBanner.show({ message: "reattached" });
          const host2 = w.document.querySelector("synthid-check-banner");
          assert.ok(host2 && host2.isConnected);
          assert.equal(box(w).querySelector(".msg").textContent, "reattached");
        }

        w.document.documentElement.remove();
        w.SynthIDBanner.show({ message: "no root" });
        w.SynthIDBanner.hide();
        w.SynthIDBanner.hide("notice");
      },
    ),
    runs(12),
  );
});
