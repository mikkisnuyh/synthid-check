"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("fs");
const { join } = require("path");
const { JSDOM } = require("jsdom");
const { IDBFactory } = require("fake-indexeddb");
const { fc, runs } = require("./helpers/fc");

const read = (f) => readFileSync(join(__dirname, "..", "src", "content", f), "utf8");
const BANNER = read("banner.js");
const SYNTHID = read("synthid.js");

const FAST_TIMEOUTS = {
  500: 20,
  4000: 60,
  5000: 60,
  15000: 70,
  30000: 70,
  60000: 70,
  180000: 70,
  600000: 1500,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(fn, what, timeout = 2500) {
  for (const start = Date.now(); Date.now() - start < timeout; await sleep(5)) {
    if (fn()) return;
  }
  assert.fail("timed out waiting for " + what);
}

const withStore = (idb, fn) => new Promise((resolve, reject) => {
  const req = idb.open("firebaseLocalStorageDb", 1);
  req.onupgradeneeded = () => req.result.createObjectStore("firebaseLocalStorage", { keyPath: "fbase_key" });
  req.onerror = () => reject(req.error);
  req.onsuccess = () => {
    const db = req.result;
    const tx = db.transaction("firebaseLocalStorage", "readwrite");
    fn(tx.objectStore("firebaseLocalStorage"));
    tx.oncomplete = () => { db.close(); resolve(); };
    tx.onerror = () => reject(tx.error);
  };
});

function createEnv({
  url = "https://synthid.com/",
  hasInput = true,
  termsAccepted = true,
  termsDialog = false,
  termsVisible = true,
  siteState = true,
  signInOnAttach = false,
  siteReacts = true,
  keepInput = false,
  backLink = false,
  allowHistoryBack = true,
  autoAttach = true,
  fileName = "a.png",
  fileType = "image/png",
  sourceUrl = "https://example.com/a.png",
  pendingFound = true,
  timeouts = FAST_TIMEOUTS,
  enablePaste = false,
  enableXray = false,
  onAttachAttempt = null,
} = {}) {
  const dom = new JSDOM(`<!doctype html><body>${hasInput ? '<input type="file" hidden>' : ""}</body>`, {
    url,
    runScripts: "outside-only",
    pretendToBeVisual: true,
  });
  const w = dom.window;
  const log = [];
  const messages = [];
  const site = { signInOnAttach, siteReacts, allowHistoryBack };
  let clockOffset = 0;

  const RealDate = w.Date;
  w.Date = class extends RealDate {
    static now() { return RealDate.now() + clockOffset; }
  };

  const realST = w.setTimeout.bind(w);
  w.setTimeout = (fn, ms, ...a) => realST(fn, ms in timeouts ? timeouts[ms] : ms, ...a);

  const el = (t, p) => Object.assign(w.document.createElement(t), p);
  const add = (t, p) => w.document.body.appendChild(el(t, p));
  const defProp = (p, k, get, set) => Object.defineProperty(p, k, { configurable: true, get, set });

  w.DataTransfer = class {
    constructor() {
      const f = [];
      f.item = (i) => f[i];
      this.files = f;
      this.items = { add: (x) => f.push(x) };
    }
  };
  defProp(w.HTMLInputElement.prototype, "files", function () { return this._files; }, function (v) { this._files = v; });

  // Simulate layout-aware innerText: block tags (<br>, <div>, <p>) separate text with newlines,
  // inline whitespace collapses to a single space, whereas textContent keeps raw template text
  // and concatenates across tags without inserting whitespace.
  const extractInnerText = (node) => {
    if (!node) return "";
    if (node.nodeType === 3) return (node.nodeValue || "").replace(/\s+/g, " ");
    if (node.nodeType !== 1) return "";
    if (node.hidden || node.style?.display === "none" || node.style?.visibility === "hidden") return "";
    if (node.tagName === "BR") return "\n";
    let out = "";
    for (const c of node.childNodes) out += extractInnerText(c);
    const block = /^(DIV|P|SECTION|ARTICLE|H[1-6]|LI|TR)$/.test(node.tagName);
    return block ? "\n" + out + "\n" : out;
  };
  defProp(w.HTMLElement.prototype, "innerText", function () { return extractInnerText(this); });

  w.Element.prototype.getClientRects = function () {
    if (this.hidden || this.style?.display === "none" || this.dataset?.noRect === "1") return [];
    return [1];
  };
  w.indexedDB = new IDBFactory();

  const MockClipboardEvent = class extends w.Event {
    constructor(type, init) {
      super(type, init);
      this.clipboardData = init?.clipboardData;
    }
  };
  if (enablePaste) w.ClipboardEvent = MockClipboardEvent;
  if (enableXray) {
    w.cloneInto = (v) => v;
    w.wrappedJSObject = {
      Object: w.Object,
      DataTransfer: w.DataTransfer,
      File: w.File,
      Event: w.Event,
      ClipboardEvent: enableXray === "with-paste" ? MockClipboardEvent : undefined,
      document: w.document,
    };
  }

  const setFirstTime = (v) => {
    if (v === null) w.localStorage.removeItem("firstTime");
    else if (typeof v === "string") w.localStorage.setItem("firstTime", v);
    else w.localStorage.setItem("firstTime", JSON.stringify(v));
  };
  if (siteState !== false) {
    setFirstTime(siteState === true ? { isInitialized: true, termsAccepted } : siteState);
  }
  if (termsDialog) {
    const btn = add("button", { textContent: "Agree and continue", id: "agree" });
    if (!termsVisible) btn.style.display = "none";
  }

  let detection = null;
  const showUploadPage = () => {
    detection = (detection?.remove(), null);
    if (!w.document.querySelector("input[type=file]")) add("input", { type: "file", hidden: true });
  };
  w.addEventListener("popstate", showUploadPage);
  if (!allowHistoryBack) {
    w.history.back = () => {};
  }

  const recordAttach = (kind, ev) => {
    log.push(kind);
    if (onAttachAttempt) onAttachAttempt(kind, ev);
    if (!site.siteReacts) return;
    if (site.signInOnAttach) return add("div", { textContent: "Please sign in before detection." });
    w.setTimeout(() => {
      if (!w.location.pathname.endsWith("-detection")) w.history.pushState({}, "", "/image-detection");
      if (!keepInput) w.document.querySelector("input[type=file]")?.remove();
      detection?.remove();
      detection = add("div", { textContent: "Detecting..." });
      if (backLink) {
        const link = el("a", { innerHTML: "<mat-icon>arrow_back</mat-icon> Back" });
        const prev = detection.remove.bind(detection);
        link.addEventListener("click", () => {
          log.push("back-link");
          w.history.replaceState({}, "", "/");
          showUploadPage();
        });
        detection.after(link);
        detection.remove = () => { link.remove(); prev(); };
      }
    }, 10);
  };

  w.document.addEventListener("change", (ev) => recordAttach("change", ev), true);
  w.document.addEventListener("paste", (ev) => recordAttach("paste", ev), true);

  const attachShadowOrig = w.Element.prototype.attachShadow;
  w.Element.prototype.attachShadow = function (i) {
    const r = attachShadowOrig.call(this, i);
    if (this.localName === "synthid-check-banner") w.__bannerRoot = r;
    return r;
  };

  w.browser = {
    runtime: {
      sendMessage: async (m) => {
        messages.push(m);
        log.push(m.type + (m.type === "synthid:attached" ? ":" + m.signInRequired : ""));
        if (m.type !== "synthid:getPending") return { ok: true };
        if (!pendingFound) return { found: false };
        return {
          found: true,
          blob: new w.Blob(["data"], { type: fileType }),
          name: fileName,
          type: fileType,
          autoAttach,
          sourceUrl,
        };
      },
    },
  };

  const banner = () => {
    const box = w.__bannerRoot?.querySelector(".box");
    if (!box || box.hidden) return null;
    return {
      state: box.getAttribute("data-state"),
      text: box.textContent,
      buttons: [...box.querySelectorAll(".actions button")].map((b) => b.textContent),
    };
  };
  const hasBanner = (re) => Boolean(banner() && re.test(banner().text));

  return {
    w, log, messages, site, banner, hasBanner, setFirstTime, add, el,
    advanceClock: (ms) => { clockOffset += ms; },
    seedSession: () => withStore(w.indexedDB, (s) => s.put({ fbase_key: "firebase:authUser:KEY:[DEFAULT]", value: {} })),
    clearSession: () => withStore(w.indexedDB, (s) => s.clear()),
    deleteAuthDb: () => new Promise((res, rej) => {
      const req = w.indexedDB.deleteDatabase("firebaseLocalStorageDb");
      req.onsuccess = () => res();
      req.onerror = () => rej(req.error);
    }),
    dbNames: async () => (await w.indexedDB.databases()).map((d) => d.name),
    showDetection: (htmlOrText, isHtml = false) => {
      if (!w.location.pathname.endsWith("-detection")) w.history.pushState({}, "", "/image-detection");
      if (!detection) detection = add("div");
      if (isHtml) detection.innerHTML = htmlOrText;
      else detection.textContent = htmlOrText;
    },
    onDetectionPage: () => /-detection\b/.test(w.location.pathname),
    waitBanner: (re, what = String(re), t) => until(() => (re ? hasBanner(re) : banner() === null), what, t),
    waitAttach: (n = 1, what = "attach", t) => until(() => log.filter((e) => e === "change" || e === "paste").length === n, what, t),
    attachCount: () => log.filter((e) => e === "change" || e === "paste").length,
    clickAction: (label) => {
      const b = [...w.__bannerRoot.querySelectorAll(".actions button")].find((x) => x.textContent === label);
      assert.ok(b, `button ${label} should exist`);
      b.click();
    },
    dismiss: () => w.__bannerRoot.querySelector(".close").click(),
    accept: (state, btn) => {
      setFirstTime(state);
      (btn || w.document.getElementById("agree"))?.remove();
    },
    showAvatar: () => add("sid-account-avatar").append(el("img", { className: "profile-image" })),
    startBanner: () => w.eval(BANNER),
    startSynthid: () => w.eval(SYNTHID),
    start: () => { w.eval(BANNER); w.eval(SYNTHID); },
    close: () => w.close(),
  };
}

// ---------------------------------------------------------------------------
// 1. [ddb9d1e] Non-spoofable __synthidCheckLoaded === true guard
// ---------------------------------------------------------------------------

test("[ddb9d1e] non-spoofable __synthidCheckLoaded === true guard ignores DOM elements and truthy non-true values", async () => {
  const spoofArb = fc.oneof(
    fc.constant("dom-element"),
    fc.constant(1),
    fc.constant("true"),
    fc.constant({}),
    fc.constant([]),
    fc.integer({ min: 1, max: 100 }),
    fc.string({ minLength: 1, maxLength: 16 }),
  );
  await fc.assert(fc.asyncProperty(spoofArb, async (spoof) => {
    const env = createEnv({ pendingFound: false });
    try {
      if (spoof === "dom-element") {
        env.add("div", { id: "__synthidCheckLoaded" });
      } else {
        env.w.__synthidCheckLoaded = spoof;
      }
      env.start();
      await until(() => env.messages.some((m) => m.type === "synthid:getPending"), "first getPending");
      assert.equal(env.w.__synthidCheckLoaded, true);
      // Second injection when === true must be a no-op
      env.startSynthid();
      await sleep(10);
      assert.equal(env.messages.filter((m) => m.type === "synthid:getPending").length, 1);
    } finally {
      env.close();
    }
  }), runs(15));
});

// ---------------------------------------------------------------------------
// 2. [ddb9d1e] Honour dismiss at every stage
// ---------------------------------------------------------------------------

test("[ddb9d1e] dismissing the banner at any stage prevents attaching, silences later banners, and clears pending", async () => {
  const stageArb = fc.constantFrom("before-input", "during-terms", "during-auth", "during-outcome", "after-error");
  await fc.assert(fc.asyncProperty(stageArb, async (stage) => {
    const opts = {
      hasInput: stage !== "before-input",
      termsDialog: stage === "during-terms",
      siteState: stage === "during-terms" ? false : true,
    };
    const env = createEnv(opts);
    try {
      if (stage === "during-auth") await env.seedSession();
      env.start();

      if (stage === "before-input") {
        await env.waitBanner(/Attaching your file/);
        env.dismiss();
        env.add("input", { type: "file", hidden: true });
      } else if (stage === "during-terms") {
        await env.waitBanner(/Accept the terms/);
        env.dismiss();
        env.accept({ termsVersion: 2 });
      } else if (stage === "during-auth") {
        await env.waitBanner(/sign you in/);
        env.dismiss();
        env.showAvatar();
      } else if (stage === "during-outcome") {
        await env.waitAttach(1);
        await env.waitBanner(/File attached/);
        env.dismiss();
        env.showDetection("Something went wrong! Please wait and try again later");
      } else if (stage === "after-error") {
        await env.waitAttach(1);
        await env.waitBanner(/File attached/);
        env.showDetection("Something went wrong! Please wait and try again later");
        await env.waitBanner(/Unexpected error/);
        env.dismiss();
      }

      await until(() => env.log.includes("synthid:clear"), "synthid:clear");
      await sleep(80);
      if (stage === "before-input" || stage === "during-terms" || stage === "during-auth") {
        assert.equal(env.attachCount(), 0, "must never attach after dismiss");
      } else {
        assert.equal(env.attachCount(), 1, "must never re-attach after dismiss");
      }
      assert.equal(env.banner(), null, "banner must remain hidden after dismiss");
    } finally {
      env.close();
    }
  }), runs(10));
});

// ---------------------------------------------------------------------------
// 3. [ddb9d1e, 918f0ab, f980d16] Terms gating across formats & DOM interleavings
// ---------------------------------------------------------------------------

test("[ddb9d1e, 918f0ab, f980d16] never attaches while Terms dialog is visible or state rejects Terms for any DOM/localStorage interleaving", async () => {
  const unacceptedStateArb = fc.oneof(
    fc.constant({ isInitialized: true, termsAccepted: false }),
    fc.constant({ termsVersion: 0 }),
    fc.constant({ termsVersion: -1 }),
    fc.constant({ termsVersion: "2" }),
  );
  const acceptedStateArb = fc.oneof(
    fc.constant({ isInitialized: true, termsAccepted: true }),
    fc.integer({ min: 1, max: 10 }).map((v) => ({ termsVersion: v })),
  );
  const seqArb = fc.record({
    inputDelayFirst: fc.boolean(),
    initialDialogVisible: fc.boolean(),
    dialogBeforeAccept: fc.boolean(),
    unaccepted: unacceptedStateArb,
    accepted: acceptedStateArb,
    reappearAfterAuth: fc.boolean(),
  });

  await fc.assert(fc.asyncProperty(seqArb, async (cfg) => {
    const env = createEnv({
      hasInput: !cfg.inputDelayFirst,
      siteState: cfg.unaccepted,
      termsDialog: cfg.initialDialogVisible,
      termsVisible: true,
    });
    try {
      if (cfg.reappearAfterAuth) await env.seedSession();
      env.start();

      if (cfg.inputDelayFirst) {
        await sleep(25);
        assert.equal(env.attachCount(), 0);
        env.add("input", { type: "file", hidden: true });
      }

      await env.waitBanner(/Accept the terms/);
      await sleep(35);
      assert.equal(env.attachCount(), 0, "must not attach while Terms are unaccepted");

      let btn = env.w.document.getElementById("agree");
      if (!btn && cfg.dialogBeforeAccept) {
        btn = env.add("button", { textContent: "Agree and continue" });
        await sleep(25);
        assert.equal(env.attachCount(), 0);
      }

      // Even if accepted state is written while the dialog button is STILL visible, must not attach!
      env.setFirstTime(cfg.accepted);
      if (btn) {
        await sleep(30);
        assert.equal(env.attachCount(), 0, "visible Agree button must block attach even with accepted localStorage");
        btn.remove();
      }

      if (cfg.reappearAfterAuth) {
        await env.waitBanner(/sign you in/);
        // Terms reappear during auth restore
        const lateBtn = env.add("button", { textContent: "Agree and continue" });
        env.setFirstTime(cfg.unaccepted);
        env.showAvatar();
        await env.waitBanner(/Accept the terms/);
        await sleep(30);
        assert.equal(env.attachCount(), 0, "reappearing Terms after auth restore must block attach");
        env.accept(cfg.accepted, lateBtn);
      }

      await env.waitAttach(1, "attach after Terms accepted");
    } finally {
      env.close();
    }
  }), runs(10));
});

// ---------------------------------------------------------------------------
// 4. [f980d16, PR#21, #20] Unknown Terms format falls back once per page
// ---------------------------------------------------------------------------

test("[f980d16, PR#21, #20] unknown Terms format falls back once per page instead of stalling on every check", async () => {
  const unknownStateArb = fc.oneof(
    fc.constant(null),
    fc.constant("not-json{"),
    fc.record({ someOtherKey: fc.integer({ min: 0, max: 100 }) }),
  );
  await fc.assert(fc.asyncProperty(unknownStateArb, async (unknownState) => {
    const env = createEnv({
      siteState: unknownState === null ? false : unknownState,
      siteReacts: false,
      timeouts: { ...FAST_TIMEOUTS, 30000: 120 },
    });
    try {
      env.start();
      // First check waits SITE_STATE_MAX_MS (120 ms) before setting termsFormatUnknown = true
      await env.waitAttach(1, "first attach after fallback", 1000);
      await env.waitBanner(/hasn't reacted/);
      // Second check on the same page should not wait SITE_STATE_MAX_MS (120 ms) again
      const t0 = Date.now();
      env.clickAction("Attach again");
      await env.waitAttach(2, "second attach fast", 100);
      assert.ok(Date.now() - t0 < 100, `expected fast second attach, took ${Date.now() - t0}ms`);
    } finally {
      env.close();
    }
  }), runs(8));
});

// ---------------------------------------------------------------------------
// 5. [918f0ab] Firebase saved session restore & read-only DB invariant
// ---------------------------------------------------------------------------

test("[918f0ab] saved Firebase session waits for avatar or session expiry without creating a missing database", async () => {
  const scenarioArb = fc.constantFrom("no-db", "empty-db", "saved-then-avatar", "saved-then-expired", "already-avatar");
  await fc.assert(fc.asyncProperty(scenarioArb, async (scenario) => {
    const env = createEnv({ signInOnAttach: scenario === "no-db" || scenario === "empty-db" || scenario === "saved-then-expired" });
    try {
      if (scenario === "empty-db") {
        await withStore(env.w.indexedDB, () => {});
      } else if (scenario === "saved-then-avatar" || scenario === "saved-then-expired" || scenario === "already-avatar") {
        await env.seedSession();
      }
      if (scenario === "already-avatar") env.showAvatar();

      env.start();

      if (scenario === "no-db" || scenario === "empty-db" || scenario === "already-avatar") {
        await env.waitAttach(1, `fast attach for ${scenario}`, 500);
        if (scenario === "no-db") {
          const names = await env.dbNames();
          assert.ok(!names.includes("firebaseLocalStorageDb"), "must never create firebaseLocalStorageDb");
        }
      } else if (scenario === "saved-then-avatar") {
        await env.waitBanner(/sign you in/);
        await sleep(30);
        assert.equal(env.attachCount(), 0, "must wait for avatar when session exists");
        env.showAvatar();
        await env.waitAttach(1, "attach after avatar");
      } else if (scenario === "saved-then-expired") {
        await env.waitBanner(/sign you in/);
        await env.clearSession();
        env.advanceClock(1000);
        await env.waitAttach(1, "attach after session expiry");
        await env.waitBanner(/Sign in required/);
      }
    } finally {
      env.close();
    }
  }), runs(10));
});

// ---------------------------------------------------------------------------
// 6. [bf5e325] authDbKnown cache recovers when Firebase DB is deleted
// ---------------------------------------------------------------------------

test("[bf5e325] deleting firebaseLocalStorageDb after authDbKnown was cached recovers cleanly to false", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 3 }), async () => {
    const env = createEnv({ signInOnAttach: true });
    try {
      await env.seedSession();
      env.start();
      await env.waitBanner(/sign you in/);
      // Delete the entire database while authDbKnown === true
      await env.deleteAuthDb();
      env.advanceClock(1000);
      await env.waitAttach(1, "attach after DB deletion");
      await env.waitBanner(/Sign in required/);
      const names = await env.dbNames();
      assert.ok(!names.includes("firebaseLocalStorageDb"), "deleted DB must not be recreated");
    } finally {
      env.close();
    }
  }), runs(6));
});

// ---------------------------------------------------------------------------
// 7. [2497249] document_start before document.documentElement exists
// ---------------------------------------------------------------------------

test("[2497249] document_start waits for documentElement before mounting banner or attaching", async () => {
  await fc.assert(fc.asyncProperty(fc.boolean(), async (autoAttach) => {
    const env = createEnv({ hasInput: false, autoAttach });
    try {
      const savedRoot = env.w.document.documentElement;
      savedRoot.remove();
      assert.equal(env.w.document.documentElement, null);

      env.start();
      await until(() => env.messages.some((m) => m.type === "synthid:getPending"), "getPending sent");
      await sleep(20);
      assert.equal(env.w.__bannerRoot, undefined, "no banner mounted before documentElement exists");

      env.w.document.appendChild(savedRoot);
      if (autoAttach) {
        env.add("input", { type: "file", hidden: true });
        await env.waitAttach(1, "attached once documentElement restored");
      } else {
        await env.waitBanner(/is ready\./);
        assert.equal(env.attachCount(), 0);
      }
    } finally {
      env.close();
    }
  }), runs(8));
});

// ---------------------------------------------------------------------------
// 8. [2497249, 33f1849] hideTimer auto-hides on result & never hides newer banner
// ---------------------------------------------------------------------------

test("[2497249, 33f1849] success banner auto-hides and clears pending on result, but hideTimer never hides a newer banner", async () => {
  const followArb = fc.constantFrom("result", "late-error", "late-signin");
  await fc.assert(fc.asyncProperty(followArb, async (follow) => {
    const env = createEnv({ timeouts: { ...FAST_TIMEOUTS, 4000: 80 } });
    try {
      env.start();
      await env.waitAttach(1);
      await env.waitBanner(/File attached/);

      if (follow === "result") {
        env.showDetection("Analysis Results SynthID was not detected");
        await env.waitBanner(null, "success auto-hides");
        await until(() => env.log.includes("synthid:clear"), "pending cleared");
      } else if (follow === "late-error") {
        // Trigger error before SUCCESS_HIDE_MS (80ms) fires, then wait past 80ms
        env.showDetection("Something went wrong! Please wait and try again later");
        await env.waitBanner(/Unexpected error/);
        await sleep(110);
        assert.ok(env.hasBanner(/Unexpected error/), "old hideTimer must not hide newer error banner");
        assert.ok(!env.log.includes("synthid:clear"), "must not clear pending on error");
      } else {
        env.showDetection("Please sign in before detection.");
        await env.waitBanner(/Sign in required/);
        await sleep(110);
        assert.ok(env.hasBanner(/Sign in required/), "old hideTimer must not hide newer sign-in banner");
      }
    } finally {
      env.close();
    }
  }), runs(9));
});

// ---------------------------------------------------------------------------
// 9. [dc7fe2c, f980d16, 33f1849, bf5e325] Outcome/error classification & MAYBE
// ---------------------------------------------------------------------------

test("[dc7fe2c, f980d16, 33f1849, bf5e325] pageOutcome classifies errors, quota cards (<=300 chars), results, and FAQ paths across HTML tag splits", async () => {
  const errorKindArb = fc.constantFrom("something", "quotaAgain", "quotaMultiShort", "quotaMultiTooLong");
  const resultKindArb = fc.constantFrom("analysis", "detected", "notDetected", "unable", "unsure", "lowQuality");
  const pathArb = fc.constantFrom("/", "/faq", "/image-detection", "/video-detection", "/audio-detection");
  const padLenArb = fc.integer({ min: 1, max: 120 });

  await fc.assert(fc.asyncProperty(
    fc.oneof(
      fc.record({ cat: fc.constant("error"), kind: errorKindArb, path: pathArb, padLen: padLenArb }),
      fc.record({ cat: fc.constant("result"), kind: resultKindArb, path: pathArb, padLen: fc.constant(0) }),
    ),
    async ({ cat, kind, path, padLen }) => {
      const env = createEnv({ url: "https://synthid.com" + path, siteReacts: false });
      try {
        env.start();
        await env.waitAttach(1);

        if (cat === "error") {
          let html;
          if (kind === "something") {
            html = "<div>Something</div><div>went</div><div>wrong!</div>";
          } else if (kind === "quotaAgain") {
            html = "<div>You will start having quota</div><div>again</div><div>in 2 hours</div>";
          } else if (kind === "quotaMultiShort") {
            const filler = "x\n".repeat(Math.floor(padLen / 2));
            html = `<div>Quota Exceeded</div><div>The quota for images ${filler} has been exceeded</div>`;
          } else {
            const filler = "x ".repeat(160); // > 300 chars
            html = `<div>Quota Exceeded</div><div>The quota for ${filler} has been exceeded</div>`;
          }
          env.showDetection(html, true);
          if (kind === "quotaMultiTooLong") {
            await env.waitBanner(/hasn't reacted/);
            assert.ok(!env.hasBanner(/Unexpected error/), ">300 char gap must not match quota error");
          } else {
            await env.waitBanner(/Unexpected error/);
            assert.doesNotMatch(env.banner().text, /limit|quota/i, "error banner must stay neutral");
            assert.ok(env.banner().buttons.includes("Try again"));
          }
        } else {
          const resultHtml = {
            analysis: "<span>Analysis\n  Results</span>",
            detected: "<span>SynthID\n  was\n  detected</span>",
            notDetected: "<span>SynthID\n  was not\n  detected</span>",
            unable: "<span>Unable\n  to\n  determine</span>",
            unsure: "<span>We\n  are\n  unsure if</span>",
            lowQuality: "<span>Please select\n  a higher\n  quality file</span>",
          }[kind];
          // Inject directly on current path without switching to -detection unless path already is
          env.add("div").innerHTML = resultHtml;
          if (/-detection\b/.test(path)) {
            await env.waitBanner(/File attached/);
            assert.ok(!env.hasBanner(/Unexpected error/));
          } else {
            await env.waitBanner(/hasn't reacted/);
            assert.ok(!env.hasBanner(/File attached/), "result wording off detection page must not count");
          }
        }
      } finally {
        env.close();
      }
    },
  ), runs(15));
});

// ---------------------------------------------------------------------------
// 10. [33f1849] S9: No File attached on reaction timeout
// ---------------------------------------------------------------------------

test("[33f1849] site never reacting to attach warns instead of reporting File attached or clearing pending", async () => {
  await fc.assert(fc.asyncProperty(fc.boolean(), async (signedIn) => {
    const env = createEnv({ siteReacts: false });
    try {
      if (signedIn) { await env.seedSession(); env.showAvatar(); }
      env.start();
      await env.waitAttach(1);
      await env.waitBanner(/hasn't reacted/);
      assert.doesNotMatch(env.banner().text, /File attached/);
      assert.ok(env.banner().buttons.includes("Attach again"));
      assert.ok(!env.log.includes("synthid:clear"));
    } finally {
      env.close();
    }
  }), runs(6));
});

// ---------------------------------------------------------------------------
// 11. [6323666, 33f1849] Try again navigation, stale error guard & S11 wait check
// ---------------------------------------------------------------------------

test("[6323666, 33f1849] Try again navigates back before attaching, ignores stale pre-attach outcomes, and halts if stuck", async () => {
  const navArb = fc.constantFrom("back-link", "history-back", "stuck-on-error");
  const nextOutcomeArb = fc.constantFrom("result", "new-error");
  await fc.assert(fc.asyncProperty(navArb, nextOutcomeArb, async (nav, nextOutcome) => {
    const env = createEnv({
      keepInput: true,
      backLink: nav === "back-link",
      allowHistoryBack: nav !== "stuck-on-error",
    });
    try {
      env.start();
      await env.waitAttach(1);
      await env.waitBanner(/File attached/);
      env.showDetection("Something went wrong! Please wait and try again later");
      await env.waitBanner(/Unexpected error/);

      env.clickAction("Try again");

      if (nav === "stuck-on-error") {
        await env.waitBanner(/Couldn't go back to the upload page/);
        await sleep(30);
        assert.equal(env.attachCount(), 1, "must not re-attach on the old error page");
        assert.ok(env.banner().buttons.includes("Attach file"));
        return;
      }

      await env.waitAttach(2, "second attach after Try again");
      if (nav === "back-link") assert.ok(env.log.includes("back-link"));
      assert.ok(!env.hasBanner(/Unexpected error/), "stale error must not re-appear before site reacts");
      await env.waitBanner(/File attached/);

      if (nextOutcome === "result") {
        env.showDetection("Analysis Results SynthID was detected");
        await env.waitBanner(null, "hides after result");
      } else {
        env.showDetection("Something went wrong! Please wait and try again later");
        await env.waitBanner(/Unexpected error/);
      }
    } finally {
      env.close();
    }
  }), runs(10));
});

// ---------------------------------------------------------------------------
// 12. [33f1849] S7/S8: Attempt token cancels stale sign-in/outcome watchers
// ---------------------------------------------------------------------------

test("[33f1849] attempt token prevents older sign-in or outcome watchers from overwriting a newer retry", async () => {
  const triggerArb = fc.constantFrom("retry-after-signin", "attach-after-no-reaction");
  await fc.assert(fc.asyncProperty(triggerArb, async (trigger) => {
    const env = createEnv({
      signInOnAttach: trigger === "retry-after-signin",
      siteReacts: trigger === "retry-after-signin",
    });
    try {
      env.start();
      await env.waitAttach(1);

      if (trigger === "retry-after-signin") {
        await env.waitBanner(/Sign in required/);
        env.site.signInOnAttach = false;
        for (const d of env.w.document.querySelectorAll("div")) {
          if (/Please sign in/.test(d.textContent)) d.remove();
        }
        env.clickAction("Retry");
        await env.waitAttach(2);
        await env.waitBanner(/File attached/);
        // First attempt's sign-in watcher would have seen this avatar
        env.showAvatar();
        await sleep(40);
        assert.ok(!env.hasBanner(/Signed in/), "older attempt sign-in watcher must stay silent");
        assert.ok(env.hasBanner(/File attached/));
      } else {
        await env.waitBanner(/hasn't reacted/);
        env.site.siteReacts = true;
        env.clickAction("Attach again");
        await env.waitAttach(2);
        await env.waitBanner(/File attached/);
      }
    } finally {
      env.close();
    }
  }), runs(8));
});

// ---------------------------------------------------------------------------
// 13. [33f1849, ae2b2dc] S10 disconnected input & 4-step attach fallback chain
// ---------------------------------------------------------------------------

test("[33f1849, ae2b2dc] attach skips disconnected inputs and falls back across input, input-xray, paste, and paste-xray", async () => {
  const cfgArb = fc.record({
    disconnectOriginal: fc.boolean(),
    hasReplacementInput: fc.boolean(),
    inputWorks: fc.boolean(),
    inputXrayWorks: fc.boolean(),
    pasteWorks: fc.boolean(),
    pasteXrayWorks: fc.boolean(),
    xrayPresent: fc.boolean(),
    fileType: fc.constantFrom("image/png", "video/mp4", "audio/mpeg"),
  });

  await fc.assert(fc.asyncProperty(cfgArb, async (cfg) => {
    let detachedTouched = false;
    const env = createEnv({
      fileType: cfg.fileType,
      enablePaste: cfg.pasteWorks,
      enableXray: cfg.xrayPresent ? (cfg.pasteXrayWorks ? "with-paste" : true) : false,
      siteReacts: false,
    });
    try {
      await env.seedSession();
      env.start();
      await env.waitBanner(/sign you in/);

      const origInput = env.w.document.querySelector("input[type=file]");
      let activeInput = origInput;

      if (cfg.disconnectOriginal) {
        Object.defineProperty(origInput, "files", {
          configurable: true,
          get: () => origInput._files,
          set: (v) => { detachedTouched = true; origInput._files = v; },
        });
        origInput.remove();
        activeInput = cfg.hasReplacementInput ? env.add("input", { type: "file", hidden: true }) : null;
      }

      if (activeInput && !cfg.inputWorks) {
        // Make standard input assignment fail while optionally allowing xray via wrappedJSObject
        Object.defineProperty(activeInput, "files", {
          configurable: true,
          get: () => activeInput._files,
          set: () => { throw new Error("standard input.files blocked"); },
        });
        if (cfg.xrayPresent && cfg.inputXrayWorks) {
          const xrayTarget = env.el("input", { type: "file" });
          xrayTarget.addEventListener("change", () => env.log.push("change"));
          activeInput.wrappedJSObject = xrayTarget;
        }
      }

      env.showAvatar();

      const connected = activeInput !== null;
      const canInput = connected && (cfg.inputWorks || (cfg.xrayPresent && cfg.inputXrayWorks));
      const canPaste = cfg.pasteWorks || (cfg.xrayPresent && cfg.pasteXrayWorks);

      if (canInput || canPaste) {
        await env.waitAttach(1, "attach succeeded via fallback");
        assert.equal(detachedTouched, false, "must never assign files to a disconnected input");
      } else {
        await env.waitBanner(/Couldn't attach the file/);
        assert.equal(detachedTouched, false, "must never assign files to a disconnected input");
        assert.equal(env.banner().buttons.includes("Copy image"), /^image\//.test(cfg.fileType));
      }
    } finally {
      env.close();
    }
  }), runs(15));
});

// ---------------------------------------------------------------------------
// 14. [40a1d77, bf5e325, ae2b2dc] Safe ACTIONS dispatch, autoAttach:false, firstTime cache
// ---------------------------------------------------------------------------

test("[40a1d77, bf5e325, ae2b2dc] non-action prototype keys are ignored, autoAttach:false respects sourceUrl, and Copy image is image-only", async () => {
  const protoKeyArb = fc.constantFrom("toString", "constructor", "valueOf", "hasOwnProperty", "__proto__", "nonexistent");
  const sourceArb = fc.oneof(
    fc.domain().map((d) => ({ url: `https://${d}/img.png`, expectedHost: d })),
    fc.constantFrom("", "not-a-url", "javascript:void(0)").map((u) => ({ url: u, expectedHost: null })),
  );
  const mimeArb = fc.constantFrom("image/png", "image/jpeg", "video/mp4", "audio/ogg");

  await fc.assert(fc.asyncProperty(protoKeyArb, sourceArb, mimeArb, async (badAction, src, mime) => {
    let capturedActionCb = null;
    const env = createEnv({
      autoAttach: false,
      sourceUrl: src.url,
      fileType: mime,
      siteReacts: false,
    });
    try {
      env.startBanner();
      const origOnAction = env.w.SynthIDBanner.onAction;
      env.w.SynthIDBanner.onAction = (fn) => { capturedActionCb = fn; return origOnAction(fn); };
      env.startSynthid();

      await env.waitBanner(/is ready\./);
      assert.equal(env.attachCount(), 0, "autoAttach:false must never attach without click");
      if (src.expectedHost) {
        assert.ok(env.banner().text.includes(`File from ${src.expectedHost} is ready.`));
      } else {
        assert.ok(env.banner().text.includes("Your file is ready."));
      }
      assert.equal(env.banner().buttons.includes("Copy image"), /^image\//.test(mime));

      // Prototype / unknown action IDs must be safely ignored without throwing or attaching
      capturedActionCb(badAction);
      await sleep(15);
      assert.equal(env.attachCount(), 0);

      // localStorage.firstTime cache invalidation: toggling between invalid -> unaccepted -> accepted
      env.setFirstTime("{bad");
      env.setFirstTime({ termsVersion: 0 });
      env.setFirstTime({ termsVersion: 3 });
      env.clickAction("Attach again");
      await env.waitAttach(1, "attach after firstTime cache update");
    } finally {
      env.close();
    }
  }), runs(15));
});
