/* synthid.com content script: attaches the pending file to the site's upload form. */
(function () {
  "use strict";
  if (globalThis.__synthidCheckLoaded === true) return;
  globalThis.__synthidCheckLoaded = true;

  const FILE_INPUT_MAX_MS = 60000, SITE_STATE_MAX_MS = 30000, AUTH_RESTORE_MAX_MS = 30000;
  const SIGN_IN_PROMPT_MAX_MS = 15000, TERMS_WAIT_MS = 10 * 60 * 1000, OUTCOME_MAX_MS = 3 * 60 * 1000;
  const SUCCESS_HIDE_MS = 4000, POLL_MS = 500, SESSION_PROBE_MS = 500, SAVED_SESSION_REUSE_MS = 5000;
  const TITLE = "SynthID Check", AUTH_DB = "firebaseLocalStorageDb", AUTH_STORE = "firebaseLocalStorage";
  const UPLOAD_HINT = "Download the file and upload it on synthid.com yourself.";
  const ERROR_RE = /something\s+went\s+wrong|quota\s+again\s+in|quota\s+for\s[\s\S]{0,300}?has\s+been\s+exceeded/i;
  const RESULT_RE = /Analysis Results|SynthID was (not )?detected|Unable to determine|We are unsure if|select a higher quality file/i;
  const MAYBE = new RegExp(
    /something\s*went\s*wrong|quota\s*again\s*in|quota\s*for[\s\S]*has\s*been\s*exceeded|Analysis\s*Results/.source + "|" +
    /SynthID\s*was\s*(?:not\s*)?detected|Unable\s*to\s*determine|We\s*are\s*unsure\s*if|select\s*a\s*higher\s*quality\s*file/.source + "|" +
    /Detecting\.\.\.|please\s*sign\s*in\s*before\s*detection/.source,
    "i",
  );
  const OBSERVE = { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["class", "style", "hidden", "type", "open"] };

  const Banner = globalThis.SynthIDBanner;
  const send = (msg) => browser.runtime.sendMessage(msg).catch(() => {});
  let file = null, busy = false, dismissed = false, hideTimer = null, attempt = 0, snap = null;
  let termsFormatUnknown = false, siteRaw, siteVal = null, authDbKnown = false;

  const isImage = () => !!file && /^image\//.test(file.type || "");
  const button = (id, label, primary = false) =>
    [{ id, label, primary }].concat(isImage() ? [{ id: "copy", label: "Copy image" }] : []);
  const onDetectionPage = () => /-detection\b/.test(location.pathname);
  const fileInput = () => document.querySelector("input[type=file]");
  const avatarSignedIn = () => !!document.querySelector("sid-account-avatar .profile-image");
  const isVisible = (el) => {
    if (!el) return false;
    return typeof el.checkVisibility === "function"
      ? el.checkVisibility({ visibilityProperty: true })
      : !!(el.getClientRects().length && getComputedStyle(el).visibility !== "hidden");
  };
  const idbReq = (req) => new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });

  function show(state, title, message, actions) {
    if (dismissed) return;
    clearTimeout(hideTimer);
    try { Banner.show({ state, title, message, actions }); }
    catch (e) { console.warn("SynthID Check: banner failed", e); }
  }
  function termsShown() {
    if (snap && snap.terms !== undefined) return snap.terms;
    const shown = [...document.querySelectorAll("button, [role=button]")].some(
      (b) => /agree and continue/i.test(b.textContent || "") && isVisible(b),
    );
    if (snap) snap.terms = shown;
    return shown;
  }
  function readSiteState() {
    let raw;
    try { raw = localStorage.getItem("firstTime"); } catch { return null; }
    if (raw === siteRaw) return siteVal;
    let v = null;
    try { v = JSON.parse(raw || "null"); } catch {}
    siteRaw = raw;
    return (siteVal = v && typeof v === "object" ? v : null);
  }
  const siteState = () => (!snap ? readSiteState() : (snap.site === undefined ? (snap.site = readSiteState()) : snap.site));
  function termsAccepted() {
    const st = siteState();
    if (st && "termsVersion" in st) return typeof st.termsVersion === "number" && st.termsVersion > 0 && !termsShown();
    if (st && "termsAccepted" in st) return st.termsAccepted === true && !termsShown();
    return null;
  }

  async function savedSession() {
    try {
      const known = authDbKnown;
      if (!known) {
        if (typeof indexedDB.databases !== "function") return null;
        if (!(await indexedDB.databases()).some((d) => d.name === AUTH_DB)) return false;
        authDbKnown = true;
      }
      let db;
      try {
        const open = indexedDB.open(AUTH_DB);
        open.onupgradeneeded = () => open.transaction.abort();
        db = await idbReq(open);
      } catch (e) {
        authDbKnown = false;
        if (known) return savedSession();
        throw e;
      }
      db.onversionchange = () => db.close();
      try {
        if (!db.objectStoreNames.contains(AUTH_STORE)) return false;
        const keys = await idbReq(db.transaction(AUTH_STORE, "readonly").objectStore(AUTH_STORE).getAllKeys());
        return keys.some((k) => String(k).startsWith("firebase:authUser:"));
      } finally { db.close(); }
    } catch { return null; }
  }

  function pageText() {
    const s = snap;
    if (s && s.text !== undefined) return s.text;
    const b = document.body;
    const t = b && (!s || s.fullText || MAYBE.test(b.textContent || "")) ? b.innerText || b.textContent || "" : "";
    if (s) s.text = t;
    return t;
  }
  function pageOutcome() {
    const t = pageText();
    if (ERROR_RE.test(t)) return "error";
    if (!onDetectionPage()) return null;
    if (RESULT_RE.test(t)) return "result";
    return /Detecting\.\.\./i.test(t) ? "detecting" : null;
  }
  const signInShown = () => /please sign in before detection/i.test(pageText());

  // Shared MutationObserver + poll hub serving all pending waitFor() calls against one snapshot per round.
  const waiters = new Set();
  let hubMo = null, hubPoll = null, ticking = false, dirty = false, dirtyFull = false, rerunTimer = null;

  function hubSync() {
    if (waiters.size && !dismissed) {
      if (hubMo) return;
      hubMo = new MutationObserver(() => hubTick(false));
      hubMo.observe(document, OBSERVE);
      hubPoll = setInterval(() => hubTick(true), POLL_MS);
    } else if (hubMo || hubPoll || rerunTimer) {
      hubMo?.disconnect(); hubMo = null;
      clearInterval(hubPoll); hubPoll = null;
      clearTimeout(rerunTimer); rerunTimer = null;
      dirty = dirtyFull = false;
    }
  }
  const cancelWaiters = () => { for (const w of [...waiters]) w.finish(null); };
  const newAttempt = () => (attempt++, cancelWaiters(), attempt);

  function rerunSoon(fullText) {
    dirtyFull = dirtyFull || fullText;
    if (rerunTimer || !waiters.size) return;
    rerunTimer = setTimeout(() => { rerunTimer = null; const full = dirtyFull; dirtyFull = false; hubTick(full); }, 0);
  }

  function hubTick(fullText) {
    if (dismissed) return cancelWaiters();
    if (ticking) { dirty = true; dirtyFull = dirtyFull || fullText; return; }
    if (!waiters.size) return;
    ticking = true;
    snap = { text: undefined, terms: undefined, site: undefined, fullText };
    try {
      for (const w of [...waiters]) {
        if (w.done) continue;
        if (w.running) { w.again = true; continue; }
        let v = null;
        try { v = w.check(); } catch {}
        if (v && typeof v.then === "function") {
          w.running = true;
          Promise.resolve(v).catch(() => null).then((r) => {
            w.running = false;
            if (w.done) return;
            if (r) return w.finish(r);
            if (w.again) { w.again = false; rerunSoon(false); }
          });
        } else if (v) w.finish(v);
      }
    } finally { snap = null; ticking = false; }
    if (dirty) { dirty = false; rerunSoon(dirtyFull); }
  }

  function waitFor(check, timeoutMs) {
    let finish = () => {};
    const p = new Promise((resolve) => {
      if (dismissed) return resolve(null);
      const w = { check, done: false, running: false, again: false };
      const timer = setTimeout(() => w.finish(null), timeoutMs);
      finish = w.finish = (v) => {
        if (w.done) return;
        w.done = true; waiters.delete(w); clearTimeout(timer); hubSync(); resolve(v);
      };
      waiters.add(w); hubSync(); hubTick(true);
    });
    p.cancel = () => finish(null);
    return p;
  }

  const pageObj = (w, props) => Object.assign(new w.Object(), props);
  function dataTransfer(w) {
    const dt = w ? new w.DataTransfer() : new DataTransfer();
    dt.items.add(w ? new w.File(cloneInto([file], w), file.name, pageObj(w, { type: file.type })) : file);
    return dt;
  }
  function setFiles(input, dt, makeEvent) {
    input.files = dt.files;
    if (!input.files || input.files.length !== 1) throw new Error("input.files not set");
    input.dispatchEvent(makeEvent("input")); input.dispatchEvent(makeEvent("change"));
  }

  function attach(input) {
    if (dismissed) throw new Error("dismissed");
    if (termsShown()) throw new Error("terms dialog is showing");
    if (input && !input.isConnected) input = fileInput();
    const w = typeof cloneInto === "function" ? window.wrappedJSObject : null;
    const connected = input && input.isConnected;
    const steps = [
      connected && ["input", () => setFiles(input, dataTransfer(), (t) => new Event(t, { bubbles: true }))],
      connected && w && ["input-xray", () => setFiles(input.wrappedJSObject || input, dataTransfer(w), (t) => new w.Event(t, pageObj(w, { bubbles: true })))],
      ["paste", () => {
        const ev = new ClipboardEvent("paste", { clipboardData: dataTransfer(), bubbles: true, cancelable: true });
        if (!ev.clipboardData?.files.length) throw new Error("clipboardData not set");
        (document.activeElement || document).dispatchEvent(ev);
      }],
      w && ["paste-xray", () => {
        const init = pageObj(w, { clipboardData: dataTransfer(w), bubbles: true, cancelable: true });
        (w.document.activeElement || w.document).dispatchEvent(new w.ClipboardEvent("paste", init));
      }],
    ];
    let last = new Error("no attach method available");
    for (const [name, fn] of steps.filter(Boolean)) { try { fn(); return name; } catch (e) { last = e; } }
    throw last;
  }

  const showFailure = () =>
    show("error", "Couldn't attach the file", isImage() ? "Press Copy image, then Ctrl+V on the page." : UPLOAD_HINT, button("attach", "Attach again"));
  const showSiteError = () =>
    show("error", "Unexpected error", "synthid.com couldn't check your file. Please try again later.", button("tryagain", "Try again", true));
  const showNoReaction = () =>
    show("warn", TITLE, "synthid.com hasn't reacted to your file. If nothing happens on the page, press Attach again.", button("attach", "Attach again"));

  async function termsReady() {
    for (;;) {
      if (dismissed) return false;
      const isKnown = () => termsShown() || termsAccepted() !== null;
      const known = termsFormatUnknown ? isKnown() : await waitFor(isKnown, SITE_STATE_MAX_MS);
      if (dismissed) return false;
      if (!known) { termsFormatUnknown = true; return !termsShown() || (await waitTermsGone()); }
      if (termsAccepted() === true) return true;
      if (!(await waitTermsGone())) return false;
    }
  }
  async function waitTermsGone() {
    show("info", TITLE, "Accept the terms to continue. Your file will be attached afterwards.");
    const ok = await waitFor(() => termsAccepted() === true || (termsAccepted() === null && !termsShown()), TERMS_WAIT_MS);
    if (!ok && !dismissed) show("warn", TITLE, "The terms were not accepted in time. Accept them, then press Attach file.", button("attach", "Attach file", true));
    return !!ok;
  }

  async function signInRestored(savedP) {
    if (avatarSignedIn()) return true;
    const saved = await (savedP || savedSession());
    if (dismissed || saved === false) return false;
    show("working", TITLE, "Waiting for synthid.com to sign you in…");
    let out = false, probing = false, probedAt = 0;
    const probe = () => {
      if (saved !== true || probing || dismissed || Date.now() - probedAt < SESSION_PROBE_MS) return;
      probing = true; probedAt = Date.now();
      savedSession().then((v) => { probing = false; if (v === false) { out = true; hubTick(false); } });
    };
    const r = await waitFor(() => (avatarSignedIn() ? "in" : out ? "out" : (probe(), null)), AUTH_RESTORE_MAX_MS);
    return r === "in";
  }

  function showSignIn(my) {
    show("warn", "Sign in required", "Sign in, then press Retry.", button("retry", "Retry", true));
    waitFor(avatarSignedIn, TERMS_WAIT_MS).then((ok) => {
      if (ok && !dismissed && !busy && my === attempt) show("info", "Signed in", "Press Retry to check your file.", button("retry", "Retry", true));
    });
  }
  function showSuccess(my) {
    show("success", "File attached", "The result appears on the page.");
    hideTimer = setTimeout(() => {
      if (my !== attempt) return;
      try { Banner.hide(null); } catch {}
      send({ type: "synthid:clear" });
    }, SUCCESS_HIDE_MS);
  }

  async function watchOutcome(signedIn, before, my) {
    let movedOn = before === null;
    const step = () => {
      if (signInShown()) return "signin";
      const o = pageOutcome();
      if (!movedOn) { if (o === before) return null; movedOn = true; }
      return o;
    };
    const first = await waitFor(step, signedIn ? OUTCOME_MAX_MS : SIGN_IN_PROMPT_MAX_MS);
    if (dismissed || my !== attempt) return;
    send({ type: "synthid:attached", signInRequired: first === "signin" });
    if (first === "signin") return showSignIn(my);
    if (first === "error") return showSiteError();
    if (!first) return showNoReaction();
    showSuccess(my);
    if (first !== "detecting") return;
    waitFor(() => { const o = step(); return o === "detecting" ? null : o; }, OUTCOME_MAX_MS).then((final) => {
      if (dismissed || my !== attempt) return;
      if (final === "error") showSiteError();
      else if (final === "signin") showSignIn(my);
    });
  }

  async function run() {
    if (busy || !file || dismissed) return;
    busy = true;
    const my = newAttempt();
    try {
      const savedAt = Date.now(), savedP = savedSession();
      show("working", TITLE, "Attaching your file…");
      const input = await waitFor(fileInput, FILE_INPUT_MAX_MS);
      if (dismissed || my !== attempt) return;
      if (!input) throw new Error("file input not found");
      if (!(await termsReady())) return;
      const signedIn = await signInRestored(Date.now() - savedAt < SAVED_SESSION_REUSE_MS ? savedP : null);
      if (dismissed || my !== attempt || !(await termsReady()) || my !== attempt) return;
      show("working", TITLE, "Attaching your file…");
      const before = pageOutcome();
      console.debug("SynthID Check: attached via", attach(fileInput() || input));
      await watchOutcome(signedIn, before, my);
    } catch (e) {
      if (!dismissed && my === attempt) { console.warn("SynthID Check: attach failed", e); showFailure(); }
    } finally { busy = false; }
  }

  async function toPng(blob) {
    if (blob.type === "image/png") return blob;
    const bmp = await createImageBitmap(blob);
    const canvas = Object.assign(document.createElement("canvas"), { width: bmp.width, height: bmp.height });
    canvas.getContext("2d").drawImage(bmp, 0, 0);
    bmp.close?.();
    return new Promise((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error("PNG conversion failed"))), "image/png"));
  }
  async function copyImage() {
    if (!isImage()) return show("info", TITLE, "Download the file and drag it onto the page.");
    const actions = [{ id: "attach", label: "Attach again" }];
    try {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": toPng(file) })]);
      show("success", "Copied", "Copied, press Ctrl+V on the page.", actions);
    } catch (e) {
      console.warn("SynthID Check: copy failed", e);
      show("error", "Couldn't copy the image", UPLOAD_HINT, actions);
    }
  }

  async function tryAgain() {
    if (busy) return;
    const my = newAttempt();
    if (onDetectionPage()) {
      show("working", TITLE, "Going back to the upload page…");
      const back = [...document.querySelectorAll("a, button, [role=button]")].find(
        (el) => /^\W*back$/i.test((el.textContent || "").replace(/arrow_back/i, "").trim()) && isVisible(el),
      );
      if (back) back.click(); else history.back();
      const ready = await waitFor(() => !onDetectionPage() && pageOutcome() !== "error" && fileInput(), FILE_INPUT_MAX_MS);
      if (dismissed || my !== attempt) return;
      if (!ready) {
        show("warn", TITLE, "Couldn't go back to the upload page. Open it on synthid.com, then press Attach file.", button("attach", "Attach file", true));
        return;
      }
    }
    run();
  }

  const ACTIONS = {
    dismiss: () => { dismissed = true; clearTimeout(hideTimer); cancelWaiters(); hubSync(); send({ type: "synthid:clear" }); },
    retry: run, attach: run, tryagain: tryAgain, copy: copyImage,
  };

  async function main() {
    const res = await browser.runtime.sendMessage({ type: "synthid:getPending" }).catch(() => null);
    if (!res?.found || !res.blob) return;
    if (!document.documentElement) await new Promise((resolve) => {
      const mo = new MutationObserver(() => { if (document.documentElement) { mo.disconnect(); resolve(); } });
      mo.observe(document, { childList: true });
    });
    file = new File([res.blob], res.name || "synthid-check", { type: res.type || res.blob.type || "" });
    Banner.onAction((id) => Object.hasOwn(ACTIONS, id) && ACTIONS[id]());
    if (res.autoAttach) return run();
    const host = URL.parse(res.sourceUrl)?.hostname;
    show("info", TITLE, host ? `File from ${host} is ready.` : "Your file is ready.", button("attach", "Attach again", true));
  }

  main().catch((e) => { console.warn("SynthID Check: unexpected error", e); if (file) showFailure(); });
})();
