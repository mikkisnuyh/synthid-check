"use strict";

const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");
const { fc, runs } = require("./helpers/fc");

const RESOLVE_SRC = fs.readFileSync(path.join(__dirname, "../src/content/resolve.js"), "utf8");
const MAX_BLOB_BYTES = 200 * 1024 * 1024;

let dom;
let origFetch;

function setup(html = "", { vw = 1024, vh = 768 } = {}) {
  dom?.window.close();
  dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, {
    url: "https://example.com/dir/page.html",
    runScripts: "outside-only",
  });
  Object.defineProperty(dom.window, "innerWidth", { value: vw, configurable: true });
  Object.defineProperty(dom.window, "innerHeight", { value: vh, configurable: true });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
  return dom.window.document;
}

const R = (() => {
  setup("");
  return require("../src/content/resolve.js");
})();

beforeEach(() => {
  origFetch = globalThis.fetch;
  setup("");
});

afterEach(() => {
  globalThis.fetch = origFetch;
  dom?.window.close();
  dom = null;
});

const safePathSeg = fc.stringMatching(/^[a-z0-9_-]{1,12}$/);
const imageUrlArb = safePathSeg.map((s) => `https://cdn.example/${s}.png`);

test("[da24479] fromElement hit-tests the clamped on-screen center for any intersecting box, even when the raw center is off-screen", () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 100, max: 2000 }),
      fc.integer({ min: 100, max: 2000 }),
      fc.integer({ min: -2000, max: 2500 }),
      fc.integer({ min: -2000, max: 2500 }),
      fc.integer({ min: 1, max: 5000 }),
      fc.integer({ min: 1, max: 5000 }),
      imageUrlArb,
      (vw, vh, left, top, width, height, url) => {
        const l = Math.max(left, 0);
        const t = Math.max(top, 0);
        const ri = Math.min(left + width, vw);
        const b = Math.min(top + height, vh);
        fc.pre(ri > l && b > t);

        const doc = setup(`<img id="i" src="${url}"><div id="o"></div>`, { vw, vh });
        const o = doc.getElementById("o");
        const img = doc.getElementById("i");
        o.getBoundingClientRect = () => ({ left, top, width, height });
        let seen = null;
        doc.elementsFromPoint = (x, y) => {
          seen = [x, y];
          return [o, img, doc.body];
        };

        const hit = R.fromElement(o);
        assert.ok(hit);
        assert.equal(hit.url, url);
        assert.deepEqual(seen, [(l + ri) / 2, (t + b) / 2]);
        assert.ok(seen[0] >= 0 && seen[0] <= vw);
        assert.ok(seen[1] >= 0 && seen[1] <= vh);
      },
    ),
    runs(25),
  );
});

test("[da24479] fromElement skips elementsFromPoint and returns null for any box wholly outside the viewport or zero-sized", () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 100, max: 1600 }),
      fc.integer({ min: 100, max: 1600 }),
      fc.constantFrom("left", "right", "top", "bottom", "zero"),
      fc.integer({ min: 1, max: 500 }),
      fc.integer({ min: 1, max: 500 }),
      (vw, vh, side, w, h) => {
        const doc = setup('<img id="i" src="a.png"><div id="o"></div>', { vw, vh });
        const o = doc.getElementById("o");
        const rect =
          side === "left"
            ? { left: -w - 1, top: 0, width: w, height: h }
            : side === "right"
              ? { left: vw + 1, top: 0, width: w, height: h }
              : side === "top"
                ? { left: 0, top: -h - 1, width: w, height: h }
                : side === "bottom"
                  ? { left: 0, top: vh + 1, width: w, height: h }
                  : { left: 10, top: 10, width: 0, height: 0 };
        o.getBoundingClientRect = () => rect;
        let calls = 0;
        doc.elementsFromPoint = () => {
          calls++;
          return [o, doc.getElementById("i")];
        };

        assert.equal(R.fromElement(o), null);
        assert.equal(calls, 0);
      },
    ),
    runs(25),
  );
});

test("[da24479][bf5e325] readBlobUrl enforces the 200 MB cap via both Content-Length pre-check and blob.size without reading oversized bodies", async () => {
  await fc.assert(
    fc.asyncProperty(
      safePathSeg,
      fc.integer({ min: 0, max: MAX_BLOB_BYTES + 1_000_000 }),
      fc.boolean(),
      fc.constantFrom("image/png", "image/jpeg", "video/mp4", ""),
      async (id, size, hasContentLength, mime) => {
        setup("");
        const url = `blob:https://example.com/${id}`;
        const over = size > MAX_BLOB_BYTES;
        let blobCalled = false;
        globalThis.fetch = async () => ({
          headers: {
            get: (k) => (hasContentLength && String(k).toLowerCase() === "content-length" ? String(size) : null),
          },
          blob: async () => {
            blobCalled = true;
            return { size, type: mime };
          },
        });

        const res = await R.readBlobUrl(url);
        if (over) {
          assert.deepEqual(res, { ok: false, error: "too large" });
          if (hasContentLength) assert.equal(blobCalled, false);
        } else {
          assert.equal(res.ok, true);
          assert.equal(res.type, mime);
          assert.equal(res.blob.size, size);
        }
      },
    ),
    runs(30),
  );
});

test("[f980d16] a revoked blob: image in light DOM or nested open shadow roots resolves to a PNG for any canvas size", async () => {
  await fc.assert(
    fc.asyncProperty(
      safePathSeg,
      fc.integer({ min: 1, max: 4096 }),
      fc.integer({ min: 1, max: 4096 }),
      fc.integer({ min: 0, max: 5 }),
      fc.boolean(),
      fc.integer({ min: 1, max: 50_000 }),
      async (id, natW, natH, shadowDepth, useCurrentSrc, pngSize) => {
        const doc = setup("");
        const blobUrl = `blob:https://example.com/${id}`;
        let parent = doc.body;
        for (let d = 0; d < shadowDepth; d++) {
          const host = doc.createElement("div");
          parent.appendChild(host);
          parent = host.attachShadow({ mode: "open" });
        }
        const img = doc.createElement("img");
        if (useCurrentSrc) Object.defineProperty(img, "currentSrc", { value: blobUrl });
        else img.src = blobUrl;
        Object.defineProperty(img, "complete", { value: true });
        Object.defineProperty(img, "naturalWidth", { value: natW });
        Object.defineProperty(img, "naturalHeight", { value: natH });
        parent.appendChild(img);

        let drawn = null;
        let canvasSize = null;
        let requestedMime = null;
        const origCreate = doc.createElement.bind(doc);
        doc.createElement = (tag) => {
          const el = origCreate(tag);
          if (String(tag).toLowerCase() === "canvas") {
            el.getContext = (ctxType) => {
              assert.equal(ctxType, "2d");
              return {
                drawImage: (source, dx, dy) => {
                  drawn = { source, dx, dy };
                  canvasSize = [el.width, el.height];
                },
              };
            };
            el.toBlob = (cb, mime) => {
              requestedMime = mime;
              cb({ size: pngSize, type: mime });
            };
          }
          return el;
        };

        globalThis.fetch = async () => {
          throw new TypeError("Failed to fetch");
        };

        const res = await R.readBlobUrl(blobUrl);
        assert.equal(res.ok, true);
        assert.equal(res.type, "image/png");
        assert.equal(res.blob.size, pngSize);
        assert.deepEqual(canvasSize, [natW, natH]);
        assert.equal(drawn.source, img);
        assert.deepEqual([drawn.dx, drawn.dy], [0, 0]);
        assert.equal(requestedMime, "image/png");
      },
    ),
    runs(20),
  );
});

test("[f980d16] revoked blob: canvas fallback rejects incomplete, zero-width, overlay, or failed/oversized captures", async () => {
  await fc.assert(
    fc.asyncProperty(
      safePathSeg,
      fc.constantFrom("incomplete", "zeroWidth", "overlay", "tainted", "emptyBlob", "oversized"),
      async (id, mode) => {
        const doc = setup("");
        const blobUrl = `blob:https://example.com/${id}`;
        const wrap = doc.createElement("div");
        if (mode === "overlay") wrap.setAttribute("data-synthid-picker", "outline");
        const img = doc.createElement("img");
        img.src = blobUrl;
        Object.defineProperty(img, "complete", { value: mode !== "incomplete" });
        Object.defineProperty(img, "naturalWidth", { value: mode === "zeroWidth" ? 0 : 64 });
        Object.defineProperty(img, "naturalHeight", { value: 64 });
        wrap.appendChild(img);
        doc.body.appendChild(wrap);

        const origCreate = doc.createElement.bind(doc);
        doc.createElement = (tag) => {
          const el = origCreate(tag);
          if (String(tag).toLowerCase() === "canvas") {
            el.getContext = () => ({
              drawImage: () => {
                if (mode === "tainted") throw new Error("SecurityError");
              },
            });
            el.toBlob = (cb, mime) => {
              if (mode === "emptyBlob") cb(null);
              else if (mode === "oversized") cb({ size: MAX_BLOB_BYTES + 1, type: mime });
              else cb({ size: 100, type: mime });
            };
          }
          return el;
        };

        globalThis.fetch = async () => {
          throw new Error("revoked");
        };

        const res = await R.readBlobUrl(blobUrl);
        assert.equal(res.ok, false);
        assert.match(res.error, /revoked/);
      },
    ),
    runs(20),
  );
});

test("[33f1849] fromPoint traverses nested open shadow roots, filters retargeted outer nodes, and falls back behind host", () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 1, max: 6 }),
      fc.boolean(),
      imageUrlArb,
      imageUrlArb,
      (depth, hasShadowMedia, shadowUrl, behindUrl) => {
        const doc = setup('<div id="host0"></div><img id="behind">');
        const behind = doc.getElementById("behind");
        behind.src = behindUrl;
        const hosts = [doc.getElementById("host0")];
        const roots = [hosts[0].attachShadow({ mode: "open" })];
        for (let i = 1; i < depth; i++) {
          const nextHost = doc.createElement("div");
          roots[i - 1].appendChild(nextHost);
          hosts.push(nextHost);
          roots.push(nextHost.attachShadow({ mode: "open" }));
        }
        let targetImg = null;
        if (hasShadowMedia) {
          targetImg = doc.createElement("img");
          targetImg.src = shadowUrl;
          roots[depth - 1].appendChild(targetImg);
        }

        // Light DOM reports the outer host above `behind`.
        doc.elementsFromPoint = () => [hosts[0], behind, doc.body, doc.documentElement];
        // Each shadow root includes retargeted outer nodes (`behind`, outer hosts, body) alongside its own nodes.
        for (let i = 0; i < depth; i++) {
          const own = i < depth - 1 ? [hosts[i + 1]] : targetImg ? [targetImg] : [];
          roots[i].elementsFromPoint = () => [...own, ...hosts.slice(0, i + 1).reverse(), behind, doc.body];
        }

        const hit = R.fromPoint(10, 10);
        assert.ok(hit);
        assert.equal(hit.url, hasShadowMedia ? shadowUrl : behindUrl);
      },
    ),
    runs(20),
  );
});

test("[33f1849] fromElement on body or html never calls elementsFromPoint, only resolving their own background-image", () => {
  fc.assert(
    fc.property(
      fc.constantFrom("body", "documentElement"),
      fc.option(imageUrlArb, { nil: null }),
      imageUrlArb,
      (rootProp, bgUrl, centerImgUrl) => {
        const doc = setup(`<img id="center" src="${centerImgUrl}">`);
        const rootEl = doc[rootProp];
        rootEl.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1200, height: 900 });
        if (bgUrl) rootEl.style.backgroundImage = `url("${bgUrl}")`;

        let hitTestCalls = 0;
        doc.elementsFromPoint = () => {
          hitTestCalls++;
          return [doc.getElementById("center"), doc.body, doc.documentElement];
        };

        const hit = R.fromElement(rootEl);
        assert.equal(hitTestCalls, 0);
        if (bgUrl) {
          assert.ok(hit);
          assert.equal(hit.url, bgUrl);
        } else {
          assert.equal(hit, null);
        }
      },
    ),
    runs(20),
  );
});

test("[33f1849] firstSrcsetUrl follows HTML srcset parsing: preserves internal commas and strips only leading separators and trailing commas", () => {
  const wsOrComma = fc.array(fc.constantFrom(" ", "\t", "\n", "\r", ","), { maxLength: 5 }).map((a) => a.join(""));
  const trailingCommas = fc.array(fc.constant(","), { maxLength: 3 }).map((a) => a.join(""));
  const urlWithCommas = fc.oneof(
    safePathSeg.map((s) => `https://x.example/${s}.jpg?w=1,2,3`),
    safePathSeg.map((s) => `data:image/png;base64,${s}==`),
    safePathSeg.map((s) => `${s}.webp`),
  );
  const descriptor = fc.constantFrom("", " 1x", " 2x", " 320w", " 1x (a, b)");

  fc.assert(
    fc.property(
      wsOrComma,
      urlWithCommas,
      trailingCommas,
      descriptor,
      fc.option(safePathSeg, { nil: null }),
      (lead, candidate, trail, desc, second) => {
        const srcset = `${lead}${candidate}${trail}${desc}${second ? `, ${second}.jpg 2x` : ""}`;
        const doc = setup('<picture id="p"><source></picture>');
        doc.querySelector("source").setAttribute("srcset", srcset);
        const expected = new URL(candidate, doc.baseURI).href;
        assert.equal(R.fromElement(doc.getElementById("p")).url, expected);
      },
    ),
    runs(40),
  );
});

test("[da24479][33f1849] named DOM elements (SynthIDResolve, module) and spoofed globals neither hijack nor break resolve.js", () => {
  fc.assert(
    fc.property(
      fc.constantFrom("div", "embed", "form", "img"),
      fc.boolean(),
      fc.boolean(),
      imageUrlArb,
      (spoofTag, spoofModule, alsoSetNonPlainGlobal, url) => {
        const moduleMarkup = spoofModule ? `<${spoofTag} id="module" name="module"></${spoofTag}>` : "";
        const localDom = new JSDOM(
          `<!doctype html><body><${spoofTag} id="SynthIDResolve" name="SynthIDResolve"></${spoofTag}>${moduleMarkup}<img id="i" src="${url}"></body>`,
          { url: "https://example.com/", runScripts: "outside-only" },
        );
        try {
          const w = localDom.window;
          if (alsoSetNonPlainGlobal) {
            const fake = () => {};
            fake.fromElement = () => null;
            fake.fromPoint = () => null;
            fake.readBlobUrl = async () => ({ ok: false });
            w.SynthIDResolve = fake;
          }
          w.eval(RESOLVE_SRC);
          assert.equal(Object.prototype.toString.call(w.SynthIDResolve), "[object Object]");
          assert.equal(w.SynthIDResolve.fromElement(w.document.getElementById("i")).url, url);
          if (spoofModule) assert.equal(w.document.getElementById("module").exports, undefined);

          const first = w.SynthIDResolve;
          w.eval(RESOLVE_SRC);
          assert.equal(w.SynthIDResolve, first);
        } finally {
          localDom.window.close();
        }
      },
    ),
    runs(12),
  );
});
