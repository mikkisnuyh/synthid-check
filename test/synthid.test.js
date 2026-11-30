"use strict";
const { test, afterEach } = require("node:test"), assert = require("node:assert");
const { readFileSync } = require("fs"), { join } = require("path");
const { JSDOM } = require("jsdom"), { IDBFactory } = require("fake-indexeddb");

const read = (f) => readFileSync(join(__dirname, "..", "src", "content", f), "utf8");
const BANNER = read("banner.js"), SYNTHID = read("synthid.js");
const OUTCOMES = {
  result: "Analysis Results SynthID was not detected",
  error: "error Something went wrong! Please wait and try again later",
  quota: "You will start having image quota again in 3 hours",
  quotaExceeded: "Quota Exceeded The quota for images similar to this one has been exceeded Please wait for 2 hours and try again",
  quotaExceededMultiline: "Quota Exceeded\nThe quota for images\nsimilar to this one has been\nexceeded\nPlease wait for 2 hours and try again",
  unsure: "Unsure We are unsure if the image has been made with AI from a SynthID partner.",
  lowQuality: "Low quality Please select a higher quality file",
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let activeEnv;
afterEach(() => { activeEnv?.close(); activeEnv = null; });

async function until(fn, what, timeout = 3000) {
  for (const start = Date.now(); Date.now() - start < timeout; await sleep(20)) if (fn()) return;
  assert.fail("timed out waiting for " + what);
}
const withStore = (idb, fn) => new Promise((resolve, reject) => {
  const req = idb.open("firebaseLocalStorageDb", 1);
  req.onupgradeneeded = () => req.result.createObjectStore("firebaseLocalStorage", { keyPath: "fbase_key" });
  req.onerror = () => reject(req.error);
  req.onsuccess = () => {
    const db = req.result, tx = db.transaction("firebaseLocalStorage", "readwrite");
    fn(tx.objectStore("firebaseLocalStorage"));
    tx.oncomplete = () => (db.close(), resolve());
    tx.onerror = () => reject(tx.error);
  };
});

function setup({ termsAccepted = true, termsDialog, signInOnAttach, siteState = true, faqText, keepInput, backLink, siteReacts = true, timeouts = {} } = {}) {
  const w = new JSDOM(`<!doctype html><body><input type="file" hidden></body>`, {
    url: "https://synthid.com/", runScripts: "outside-only", pretendToBeVisual: true,
  }).window;
  const log = [], site = { signInOnAttach, siteReacts };
  const realST = w.setTimeout.bind(w);
  w.setTimeout = (fn, ms, ...a) => realST(fn, ms in timeouts ? timeouts[ms] : ms, ...a);
  const el = (t, p) => Object.assign(w.document.createElement(t), p), add = (t, p) => w.document.body.appendChild(el(t, p));
  const defProp = (p, k, get, set) => Object.defineProperty(p, k, { configurable: true, get, set });

  w.DataTransfer = class { constructor() { const f = []; f.item = (i) => f[i]; this.files = f; this.items = { add: (x) => f.push(x) }; } };
  defProp(w.HTMLInputElement.prototype, "files", function () { return this._files; }, function (v) { this._files = v; });
  defProp(w.HTMLElement.prototype, "innerText", function () { return this.textContent; });
  w.Element.prototype.getClientRects = () => [1];
  w.indexedDB = new IDBFactory();

  const setFirstTime = (v) => w.localStorage.setItem("firstTime", JSON.stringify(v));
  if (siteState) setFirstTime(siteState === true ? { isInitialized: true, termsAccepted } : siteState);
  if (faqText) add("div", { textContent: faqText });
  if (termsDialog) add("button", { textContent: "Agree and continue", id: "agree" });

  let detection = null;
  const showUploadPage = () => {
    detection = (detection?.remove(), null);
    if (!w.document.querySelector("input[type=file]")) add("input", { type: "file", hidden: true });
  };
  w.addEventListener("popstate", showUploadPage);
  w.document.addEventListener("change", () => {
    log.push("change");
    if (!site.siteReacts) return;
    if (site.signInOnAttach) return add("div", { textContent: "Please sign in before detection." });
    w.setTimeout(() => {
      if (!w.location.pathname.endsWith("-detection")) w.history.pushState({}, "", "/image-detection");
      if (!keepInput) w.document.querySelector("input[type=file]").remove();
      detection?.remove();
      detection = add("div", { textContent: "Detecting..." });
      if (backLink) {
        const link = el("a", { innerHTML: "<mat-icon>arrow_back</mat-icon> Back" }), prev = detection.remove.bind(detection);
        link.addEventListener("click", () => (log.push("back-link"), w.history.replaceState({}, "", "/"), showUploadPage()));
        detection.after(link); detection.remove = () => (link.remove(), prev());
      }
    }, 20);
  }, true);

  const attach = w.Element.prototype.attachShadow;
  w.Element.prototype.attachShadow = function (i) { const r = attach.call(this, i); if (this.localName === "synthid-check-banner") w.__bannerRoot = r; return r; };
  w.browser = { runtime: { sendMessage: async (m) => {
    log.push(m.type + (m.type === "synthid:attached" ? ":" + m.signInRequired : ""));
    return m.type !== "synthid:getPending" ? { ok: true } : {
      found: true, blob: new w.Blob(["png"], { type: "image/png" }), name: "a.png",
      type: "image/png", autoAttach: true, sourceUrl: "https://example.com/a.png",
    };
  } } };

  const banner = () => {
    const box = w.__bannerRoot?.querySelector(".box");
    return !box || box.hidden ? null : { text: box.textContent, buttons: [...box.querySelectorAll(".actions button")].map((b) => b.textContent) };
  };
  const hasBanner = (re) => Boolean(banner() && re.test(banner().text));
  return (activeEnv = {
    w, log, site, banner, hasBanner, setFirstTime, add,
    seedSession: () => withStore(w.indexedDB, (s) => s.put({ fbase_key: "firebase:authUser:KEY:[DEFAULT]", value: {} })),
    clearSession: () => withStore(w.indexedDB, (s) => s.clear()),
    showOutcome: (kind) => (detection.textContent = OUTCOMES[kind]),
    onDetectionPage: () => !!detection,
    waitBanner: (re, what = String(re), t) => until(() => (re ? hasBanner(re) : banner() === null), what, t),
    waitChange: (n = 1, what = "attach", t) => until(() => log.filter((e) => e === "change").length === n, what, t),
    clickAction: (label) => [...w.__bannerRoot.querySelectorAll(".actions button")].find((b) => b.textContent === label).click(),
    accept: (state, btn) => { setFirstTime(state); (btn || w.document.getElementById("agree")).remove(); },
    showAvatar: () => add("sid-account-avatar").append(el("img", { className: "profile-image" })),
    start: () => { w.eval(BANNER); w.eval(SYNTHID); },
    close: () => w.close(),
  });
}

async function startEnv(opts, { seed, avatar, waitDetection, start = true } = {}) {
  const env = setup(opts);
  if (seed) await env.seedSession();
  if (avatar) env.showAvatar();
  if (start) env.start();
  if (waitDetection) await until(() => env.onDetectionPage(), "detection page");
  return env;
}
const attachedSignedIn = (opts) => startEnv(opts, { seed: true, avatar: true, waitDetection: true });
const failAndRetry = async (opts) => { const env = await attachedSignedIn(opts); env.showOutcome("error"); await env.waitBanner(/Unexpected error/); env.clickAction("Try again"); return env; };

test("signed in: waits for the session to be restored, then attaches and shows a button-less success that hides itself", async () => {
  const env = await startEnv({}, { seed: true });
  await env.waitBanner(/sign you in/); await sleep(300);
  assert.ok(!env.log.includes("change"), "not attached before the session is restored");
  env.showAvatar(); await env.waitChange(1, "attach after restore");
  await until(() => env.onDetectionPage(), "detection page");
  await env.waitBanner(/File attached/);
  assert.deepEqual([env.banner().buttons, env.log.includes("synthid:attached:false")], [[], true]);
  await env.waitBanner(null, "banner hides itself", 6000);
  await until(() => env.log.includes("synthid:clear"), "pending file cleared");
});
test("signed in and already restored: attaches right away", async () => {
  const env = await startEnv({}, { seed: true, avatar: true, start: false }), t0 = Date.now();
  env.start(); await env.waitChange();
  assert.ok(Date.now() - t0 < 500, "attached within 500 ms, took " + (Date.now() - t0));
});
test("signed out: attaches right away, shows Sign in + Retry, then notices the sign-in", async () => {
  const t0 = Date.now(), env = await startEnv({ signInOnAttach: true });
  await env.waitChange();
  assert.ok(Date.now() - t0 < 500, "no waiting when there is no saved session");
  await env.waitBanner(/Sign in required/);
  assert.ok(env.banner().buttons.includes("Retry") && env.log.includes("synthid:attached:true"));
  await sleep(4500);
  assert.ok(env.hasBanner(/Sign in required/) && !env.log.includes("synthid:clear"), "sign-in banner stays");
  env.showAvatar(); await env.waitBanner(/Signed in/); assert.ok(env.banner().buttons.includes("Retry"));
});
test("expired saved session: attaches as soon as the site drops it, without waiting for a timeout", async () => {
  const env = await startEnv({ signInOnAttach: true }, { seed: true });
  await env.waitBanner(/sign you in/); await env.clearSession();
  await env.waitChange(1, "attach after sign-out", 3000); await env.waitBanner(/Sign in required/);
});
test("current site format: Terms accepted as {termsVersion: 2} attaches without waiting for a timeout", async () => {
  await (await startEnv({ siteState: { termsVersion: 2 } })).waitChange(1, "attach", 1500);
});
for (const [name, siteState, midState, waitMs, finalState, msg, timeout] of [
  ["first visit: waits for the site's state and never attaches while the Terms dialog is showing",
    false, { isInitialized: true, termsAccepted: false }, 1500, { isInitialized: true, termsAccepted: true }, "not attached before acceptance"],
  ["current site format, first visit: attaches right after the user accepts the Terms",
    false, null, 500, { termsVersion: 2 }, "not attached before acceptance", 1500],
  ["current site format with an outdated Terms version: no attach while the dialog shows",
    { termsVersion: 1 }, null, 500, { termsVersion: 2 }, "not attached while the dialog shows", 1500],
]) {
  test(name, async () => {
    const env = await startEnv({ siteState, termsDialog: true });
    await env.waitBanner(/Accept the terms/);
    if (midState) env.setFirstTime(midState);
    await sleep(waitMs); assert.ok(!env.log.includes("change"), msg);
    env.accept(finalState); await env.waitChange(1, "attach after acceptance", timeout);
  });
}
test("Terms not accepted yet but the dialog renders late: still no attach", async () => {
  const env = await startEnv({ termsAccepted: false });
  await sleep(800); assert.ok(!env.log.includes("change"), "stored termsAccepted:false blocks attaching");
  const b = env.add("button", { textContent: "Agree and continue" });
  await env.waitBanner(/Accept the terms/);
  env.accept({ isInitialized: true, termsAccepted: true }, b);
  await env.waitChange(1, "attach after acceptance");
});
test("dismissing while waiting for the sign-in cancels the attach", async () => {
  const env = await startEnv({}, { seed: true });
  await env.waitBanner(/sign you in/);
  env.w.__bannerRoot.querySelector(".close").click(); env.showAvatar();
  await sleep(600); assert.ok(!env.log.includes("change") && env.log.includes("synthid:clear"));
});
test("detecting, then a result: success without buttons that hides itself, no error", async () => {
  const env = await attachedSignedIn();
  await env.waitBanner(/File attached/); assert.deepEqual(env.banner().buttons, []);
  env.showOutcome("result"); await env.waitBanner(null, "banner hides itself", 6000);
  await sleep(300); assert.equal(env.banner(), null, "no error banner after a result");
});
test("detecting, then the site's error card: neutral error banner with Try again, which re-attaches", async () => {
  const env = await attachedSignedIn();
  await env.waitBanner(/File attached/); env.showOutcome("error"); await env.waitBanner(/Unexpected error/);
  assert.match(env.banner().text, /couldn't check your file\. Please try again later\./);
  assert.doesNotMatch(env.banner().text, /limit|quota/i, "doesn't claim a rate limit");
  assert.ok(env.banner().buttons.includes("Try again"));
  await sleep(4500); assert.ok(env.hasBanner(/Unexpected error/), "error banner stays");
  env.clickAction("Try again"); await env.waitChange(2, "second attach after Try again");
});
test("an error after the success banner already hid still shows the error banner", async () => {
  const env = await attachedSignedIn();
  await env.waitBanner(/File attached/); await env.waitBanner(null, "success hides", 6000);
  env.showOutcome("error"); await env.waitBanner(/Unexpected error/);
});
for (const [name, kind, isErr] of [
  ["the site's quota message gets the same neutral error banner", "quota", true],
  ["the site's Quota Exceeded card gets the same neutral error banner", "quotaExceeded", true],
  ["a multi-line Quota Exceeded card gets the neutral error banner", "quotaExceededMultiline", true],
  ["the site's unsure card counts as a result, not an error", "unsure", false],
  ["the site's lowQuality card counts as a result, not an error", "lowQuality", false],
]) {
  test(name, async () => {
    const env = await attachedSignedIn(); env.showOutcome(kind);
    if (isErr) await env.waitBanner(/Unexpected error/);
    else { await sleep(300); assert.ok(!env.hasBanner(/Unexpected error/), "no error banner"); }
  });
}
test("result wording on the home page (FAQ) is never taken as a result", async () => {
  const env = await startEnv({ faqText: "How do I interpret detection results? Analysis Results SynthID was detected" }, { seed: true, avatar: true });
  await env.waitChange(); assert.ok(!env.hasBanner(/File attached/));
  await until(() => env.onDetectionPage(), "detection page"); await env.waitBanner(/File attached/);
});
for (const [name, opts] of [["browser back", { keepInput: true }], ["the site's Back link", { keepInput: true, backLink: true }]]) {
  test(`Try again doesn't re-show the old error before the site reacts (${name})`, async () => {
    const env = await failAndRetry(opts);
    await env.waitChange(2, "second attach");
    if (opts.backLink) assert.ok(env.log.includes("back-link"), "used the site's Back link");
    await sleep(10); assert.ok(!env.hasBanner(/Unexpected error/), "old error not reported again");
    await env.waitBanner(/File attached/); env.showOutcome("result"); await env.waitBanner(null, "banner hides", 6000);
  });
}
test("Try again when the site fails again: the new error is reported after the site reacts", async () => {
  const env = await failAndRetry({ keepInput: true });
  await env.waitBanner(/File attached/); env.showOutcome("error"); await env.waitBanner(/Unexpected error/);
});
test("the site never reacting to the file: a warning with Attach again, not File attached", async () => {
  const env = await startEnv({ siteReacts: false, timeouts: { 180000: 300 } }, { seed: true, avatar: true });
  await env.waitChange(); await env.waitBanner(/hasn't reacted/);
  assert.doesNotMatch(env.banner().text, /File attached/); assert.ok(env.banner().buttons.includes("Attach again"));
  await sleep(4500); assert.ok(env.hasBanner(/hasn't reacted/) && !env.log.includes("synthid:clear"));
});
test("signed out, the site never showing its sign-in prompt: no success either", async () => {
  const env = await startEnv({ siteReacts: false, timeouts: { 15000: 300 } });
  await env.waitChange(); await env.waitBanner(/hasn't reacted/);
});
test("an upload field the site removed before attaching isn't used", async () => {
  const env = await startEnv({}, { seed: true });
  await env.waitBanner(/sign you in/);
  const input = env.w.document.querySelector("input[type=file]"); let filesSet = false;
  Object.defineProperty(input, "files", { get: () => input._files, set: (v) => ((filesSet = true), (input._files = v)) });
  input.remove(); env.showAvatar();
  await env.waitBanner(/Couldn't attach the file/); assert.equal(filesSet, false);
});
test("Try again when the site doesn't go back to the upload page: no attach on the old error page", async () => {
  const env = await attachedSignedIn({ keepInput: true, timeouts: { 60000: 300 } });
  env.showOutcome("error"); await env.waitBanner(/Unexpected error/);
  env.w.history.back = () => {}; env.clickAction("Try again");
  await env.waitBanner(/Couldn't go back to the upload page/);
  await sleep(300); assert.equal(env.log.filter((e) => e === "change").length, 1);
  assert.ok(env.banner().buttons.includes("Attach file"));
});
test("an older attempt's sign-in watcher can't overwrite a newer attempt's banner", async () => {
  const env = await startEnv({ signInOnAttach: true });
  await env.waitBanner(/Sign in required/);
  env.site.signInOnAttach = false;
  for (const d of env.w.document.querySelectorAll("div")) if (/Please sign in/.test(d.textContent)) d.remove();
  env.clickAction("Retry"); await env.waitBanner(/File attached/);
  env.showAvatar(); await sleep(700);
  assert.ok(!env.hasBanner(/Signed in/) && env.hasBanner(/File attached/));
});
