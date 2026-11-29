/* synthid.com content script: attaches the pending file to the site's own upload form.
 * Never clicks the Terms button, never retries without a user click. */
(function () {
  "use strict";
  // Strict check: page elements named "__synthidCheckLoaded" can't satisfy `=== true`.
  if (globalThis.__synthidCheckLoaded === true) return;
  globalThis.__synthidCheckLoaded = true;

  // Everything below waits for page state (DOM, synthid.com's own stored state, Firebase's
  // saved session), not for fixed delays. These limits are only fallbacks in case the site
  // changes; they are generous so slow connections and computers aren't affected.
  const FILE_INPUT_MAX_MS = 60000;
  const SITE_STATE_MAX_MS = 30000; // synthid.com writes its state (incl. Terms) at startup
  const AUTH_RESTORE_MAX_MS = 30000; // Firebase restoring a saved session
  const SIGN_IN_PROMPT_MAX_MS = 15000; // signed out: the site's sign-in prompt after attaching
  const TERMS_WAIT_MS = 10 * 60 * 1000; // the user reading the Terms
  const OUTCOME_MAX_MS = 3 * 60 * 1000; // the site analysing the file (videos can be slow)
  const SUCCESS_HIDE_MS = 4000; // UI only: how long the success banner stays
  const POLL_MS = 500; // re-check this often too while waiting, in case a change isn't observed
  const SESSION_PROBE_MS = 500; // read Firebase's saved session at most this often while waiting
  const SAVED_SESSION_REUSE_MS = 5000; // run() reuses its early saved-session read if this recent

  const Banner = globalThis.SynthIDBanner;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const send = (msg) => browser.runtime.sendMessage(msg);

  let file = null;
  let busy = false;
  let dismissed = false;
  let hideTimer = null;
  // Bumped by every attempt (run, Try again). Watchers left running by an older attempt check it,
  // so they can't overwrite the banner or act for a newer one.
  let attempt = 0;
  // Per-round snapshot shared by every waiter's check (see hubTick). null outside a round, so
  // calls from elsewhere always read fresh, full page state.
  let snap = null;

  // A new attempt ends every wait still in progress (cancelWaiters, below).
  function newAttempt() {
    attempt++;
    cancelWaiters();
    return attempt;
  }

  function show(o) {
    if (dismissed) return;
    clearTimeout(hideTimer);
    try {
      Banner.show(o);
    } catch (e) {
      console.warn("SynthID Check: banner failed", e);
    }
  }

  function isVisible(el) {
    if (!el) return false;
    // checkVisibility() avoids computing the element's whole style where the browser has it.
    if (typeof el.checkVisibility === "function") return el.checkVisibility({ visibilityProperty: true });
    return !!(el.getClientRects().length && getComputedStyle(el).visibility !== "hidden");
  }

  function termsShown() {
    if (snap && snap.terms !== undefined) return snap.terms;
    let shown = false;
    for (const b of document.querySelectorAll("button, [role=button]")) {
      if (/agree and continue/i.test(b.textContent || "") && isVisible(b)) {
        shown = true;
        break;
      }
    }
    if (snap) snap.terms = shown;
    return shown;
  }

  // synthid.com keeps its Terms state in localStorage ("firstTime"). Today it is written when the
  // Terms are accepted: {termsVersion: 2}. Older versions wrote {isInitialized, termsAccepted, ...}
  // at startup. null until written. Parsed again only when the stored string changes.
  let siteRaw;
  let siteVal = null;
  function readSiteState() {
    let raw;
    try {
      raw = localStorage.getItem("firstTime");
    } catch (e) {
      return null;
    }
    if (raw === siteRaw) return siteVal;
    let v = null;
    try {
      v = JSON.parse(raw || "null");
    } catch (e) {
      v = null;
    }
    siteRaw = raw;
    siteVal = v && typeof v === "object" ? v : null;
    return siteVal;
  }

  function siteState() {
    if (!snap) return readSiteState();
    if (snap.site === undefined) snap.site = readSiteState();
    return snap.site;
  }

  // true: Terms accepted and no dialog; false: not (yet) accepted; null: unknown format.
  // A stored termsVersion may be older than the one the site now asks for; the site then shows
  // the dialog again, before its upload field, which run() waits for first.
  function termsAccepted() {
    const st = siteState();
    if (!st) return null;
    let accepted;
    if ("termsVersion" in st) accepted = typeof st.termsVersion === "number" && st.termsVersion > 0;
    else if ("termsAccepted" in st) accepted = st.termsAccepted === true;
    else return null;
    return accepted && !termsShown();
  }

  // Set once the site's Terms state couldn't be read within SITE_STATE_MAX_MS (its format
  // changed), so later checks go by the dialog alone instead of waiting that long again.
  let termsFormatUnknown = false;

  // The account button shows a profile picture (or monogram) only when signed in.
  function avatarSignedIn() {
    return !!document.querySelector("sid-account-avatar .profile-image");
  }

  const AUTH_DB = "firebaseLocalStorageDb";
  const AUTH_STORE = "firebaseLocalStorage";

  // Set once the database was seen, so later reads skip indexedDB.databases().
  let authDbKnown = false;

  // Does synthid.com's Firebase have a saved session? true/false, or null if it can't be read.
  // Read-only: never creates the database (that would break the site's own setup of it).
  async function savedSession() {
    try {
      const known = authDbKnown;
      if (!known) {
        if (typeof indexedDB.databases !== "function") return null;
        const dbs = await indexedDB.databases();
        if (!dbs.some((d) => d.name === AUTH_DB)) return false;
        authDbKnown = true;
      }
      let db;
      try {
        db = await new Promise((resolve, reject) => {
          const req = indexedDB.open(AUTH_DB);
          req.onupgradeneeded = () => {
            req.transaction.abort();
            reject(new Error("no auth database"));
          };
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
      } catch (e) {
        authDbKnown = false;
        // The database may have been deleted since it was seen: check again via databases().
        if (known) return savedSession();
        throw e;
      }
      // Never hold up the site's own upgrade of its database.
      db.onversionchange = () => db.close();
      try {
        if (!db.objectStoreNames.contains(AUTH_STORE)) return false;
        const keys = await new Promise((resolve, reject) => {
          const req = db.transaction(AUTH_STORE, "readonly").objectStore(AUTH_STORE).getAllKeys();
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        return keys.some((k) => String(k).startsWith("firebase:authUser:"));
      } finally {
        db.close();
      }
    } catch (e) {
      return null;
    }
  }

  // Cheap superset of every pattern matched against pageText(), tested on textContent (no
  // layout). `\s*` between words because textContent has no whitespace where innerText inserts
  // line breaks (<br>, block boundaries) and may keep template newlines where innerText has a
  // space; `[\s\S]*` because `.` would stop at those newlines.
  const MAYBE = new RegExp(
    /something\s*went\s*wrong|quota\s*again\s*in|quota\s*for[\s\S]*has\s*been\s*exceeded|Analysis\s*Results/.source +
      "|" +
      /SynthID\s*was\s*(?:not\s*)?detected|Unable\s*to\s*determine|We\s*are\s*unsure\s*if|select\s*a\s*higher\s*quality\s*file/.source +
      "|" +
      /Detecting\.\.\.|please\s*sign\s*in\s*before\s*detection/.source,
    "i"
  );

  // The page's visible text. Rounds started by a DOM change skip the layout-forcing innerText
  // read unless one of the patterns could match; poll rounds and calls outside a round always
  // read it. innerText decides, so hidden text never matches.
  function pageText() {
    const s = snap;
    if (s && s.text !== undefined) return s.text;
    const b = document.body;
    let t = "";
    if (b && (!s || s.fullText || MAYBE.test(b.textContent || ""))) t = b.innerText || b.textContent || "";
    if (s) s.text = t;
    return t;
  }

  // What synthid.com's detection page shows after a file was added: "detecting", "result",
  // "error" (its "Something went wrong!" card or a quota message) or null. Visible text only,
  // so collapsed FAQ answers on the home page don't count.
  function pageOutcome() {
    const t = pageText();
    // The site's cards span several lines of text.
    if (/something\s+went\s+wrong|quota\s+again\s+in|quota\s+for\s[\s\S]{0,300}?has\s+been\s+exceeded/i.test(t)) return "error";
    if (!/-detection\b/.test(location.pathname)) return null;
    if (/Analysis Results|SynthID was (not )?detected|Unable to determine|We are unsure if|select a higher quality file/i.test(t)) {
      return "result";
    }
    if (/Detecting\.\.\./i.test(t)) return "detecting";
    return null;
  }

  function signInShown() {
    return /please sign in before detection/i.test(pageText());
  }

  // One shared MutationObserver and one poll timer serve every pending waitFor(), and only while
  // any is pending. Each round runs all checks against one snapshot of the page (see snap).
  const OBSERVE = {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["class", "style", "hidden", "type", "open"],
  };
  const waiters = new Set();
  let hubMo = null;
  let hubPoll = null;
  let ticking = false;
  let dirty = false;
  let dirtyFull = false;
  let rerunTimer = null;

  // Starts the observer and poll when something is waited for, stops them when nothing is.
  function hubSync() {
    if (waiters.size && !dismissed) {
      if (hubMo) return;
      hubMo = new MutationObserver(() => hubTick(false));
      hubMo.observe(document, OBSERVE);
      hubPoll = setInterval(() => hubTick(true), POLL_MS);
    } else if (hubMo || hubPoll || rerunTimer) {
      if (hubMo) hubMo.disconnect();
      hubMo = null;
      clearInterval(hubPoll);
      hubPoll = null;
      clearTimeout(rerunTimer);
      rerunTimer = null;
      dirty = false;
      dirtyFull = false;
    }
  }

  function cancelWaiters() {
    for (const w of [...waiters]) w.finish(null);
  }

  // One more round soon, however many changes asked for it. setTimeout, not
  // requestAnimationFrame: synthid.com may be open in a background tab.
  function rerunSoon(fullText) {
    dirtyFull = dirtyFull || fullText;
    if (rerunTimer || !waiters.size) return;
    rerunTimer = setTimeout(() => {
      rerunTimer = null;
      const full = dirtyFull;
      dirtyFull = false;
      hubTick(full);
    }, 0);
  }

  // Runs every pending check once. `fullText`: always read the page's visible text (poll rounds).
  function hubTick(fullText) {
    if (dismissed) return cancelWaiters();
    if (ticking) {
      dirty = true;
      dirtyFull = dirtyFull || fullText;
      return;
    }
    if (!waiters.size) return;
    ticking = true;
    snap = { text: undefined, terms: undefined, site: undefined, fullText };
    try {
      for (const w of [...waiters]) {
        if (w.done) continue;
        // An async check still running from an earlier round: check again once it's done.
        if (w.running) {
          w.again = true;
          continue;
        }
        let v = null;
        try {
          v = w.check();
        } catch (e) {
          v = null;
        }
        if (v && typeof v.then === "function") {
          // Async check (IndexedDB): doesn't hold up the other waiters.
          w.running = true;
          Promise.resolve(v)
            .catch(() => null)
            .then((r) => {
              w.running = false;
              if (w.done) return;
              if (r) return w.finish(r);
              if (w.again) {
                w.again = false;
                rerunSoon(false);
              }
            });
        } else if (v) {
          w.finish(v);
        }
      }
    } finally {
      snap = null;
      ticking = false;
    }
    if (dirty) {
      dirty = false;
      rerunSoon(dirtyFull);
    }
  }

  // Resolves with check()'s truthy result, or null on timeout/dismiss/cancel(). check may return
  // a promise.
  function waitFor(check, timeoutMs) {
    let finish = () => {};
    const p = new Promise((resolve) => {
      if (dismissed) return resolve(null);
      const w = { check, done: false, running: false, again: false };
      const timer = setTimeout(() => w.finish(null), timeoutMs);
      finish = w.finish = (v) => {
        if (w.done) return;
        w.done = true;
        waiters.delete(w);
        clearTimeout(timer);
        hubSync();
        resolve(v);
      };
      waiters.add(w);
      hubSync();
      hubTick(true);
    });
    p.cancel = () => finish(null);
    return p;
  }

  const isImage = () => !!file && /^image\//.test(file.type || "");

  function fileInput() {
    return document.querySelector("input[type=file]");
  }

  function inputEvents(target, make) {
    target.dispatchEvent(make("input"));
    target.dispatchEvent(make("change"));
  }

  // Standard path: content-script objects only.
  function assignToInput(input) {
    const dt = new DataTransfer();
    dt.items.add(file);
    input.files = dt.files;
    if (!input.files || input.files.length !== 1) throw new Error("input.files not set");
    inputEvents(input, (t) => new Event(t, { bubbles: true }));
  }

  function pasteToDocument() {
    const dt = new DataTransfer();
    dt.items.add(file);
    const ev = new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true });
    if (!ev.clipboardData || !ev.clipboardData.files.length) throw new Error("clipboardData not set");
    (document.activeElement || document).dispatchEvent(ev);
  }

  // Firefox only: build everything in the page's own compartment.
  function xrayAvailable() {
    return typeof cloneInto === "function" && !!window.wrappedJSObject;
  }

  function pageObject(w, props) {
    const o = new w.Object();
    for (const k of Object.keys(props)) o[k] = props[k];
    return o;
  }

  function pageDataTransfer(w) {
    const pf = new w.File(cloneInto([file], w), file.name, pageObject(w, { type: file.type }));
    const dt = new w.DataTransfer();
    dt.items.add(pf);
    return dt;
  }

  function assignToInputXray(input) {
    const w = window.wrappedJSObject;
    const pi = input.wrappedJSObject || input;
    pi.files = pageDataTransfer(w).files;
    if (!pi.files || pi.files.length !== 1) throw new Error("page input.files not set");
    inputEvents(pi, (t) => new w.Event(t, pageObject(w, { bubbles: true })));
  }

  function pasteXray() {
    const w = window.wrappedJSObject;
    const ev = new w.ClipboardEvent(
      "paste",
      pageObject(w, { clipboardData: pageDataTransfer(w), bubbles: true, cancelable: true })
    );
    (w.document.activeElement || w.document).dispatchEvent(ev);
  }

  // Returns the name of the method that worked; throws if none did.
  function attach(input) {
    if (dismissed) throw new Error("dismissed");
    if (termsShown()) throw new Error("terms dialog is showing");
    // The site re-renders its upload field: a detached one would take the file and do nothing.
    if (input && !input.isConnected) input = fileInput();
    const steps = [];
    if (input && input.isConnected) {
      steps.push(["input", () => assignToInput(input)]);
      if (xrayAvailable()) steps.push(["input-xray", () => assignToInputXray(input)]);
    }
    steps.push(["paste", pasteToDocument]);
    if (xrayAvailable()) steps.push(["paste-xray", pasteXray]);
    let last = null;
    for (const [name, fn] of steps) {
      try {
        fn();
        return name;
      } catch (e) {
        last = e;
      }
    }
    throw last || new Error("no attach method available");
  }

  function actionsAfter(extra) {
    const a = extra.slice();
    if (isImage()) a.push({ id: "copy", label: "Copy image" });
    return a;
  }

  function showFailure() {
    const hint = isImage()
      ? "Press Copy image, then Ctrl+V on the page."
      : "Download the file and upload it on synthid.com yourself.";
    show({
      state: "error",
      title: "Couldn't attach the file",
      message: hint,
      actions: actionsAfter([{ id: "attach", label: "Attach again" }]),
    });
  }

  // Resolves when it's safe to attach as far as the Terms are concerned. Never clicks them.
  async function termsReady() {
    for (;;) {
      if (dismissed) return false;
      // Wait until the site has recorded its Terms state, or shows the dialog.
      const isKnown = () => termsShown() || termsAccepted() !== null;
      const known = termsFormatUnknown ? isKnown() : await waitFor(isKnown, SITE_STATE_MAX_MS);
      if (dismissed) return false;
      if (!known) {
        // Unknown storage format (site changed): fall back to the dialog alone.
        termsFormatUnknown = true;
        return !termsShown() || (await waitTermsGone());
      }
      if (termsAccepted() === true) return true;
      if (!(await waitTermsGone())) return false;
    }
  }

  async function waitTermsGone() {
    show({
      state: "info",
      title: "SynthID Check",
      message: "Accept the terms to continue. Your file will be attached afterwards.",
    });
    // Accepting removes the dialog and stores termsAccepted: true.
    const ok = await waitFor(() => termsAccepted() === true || (termsAccepted() === null && !termsShown()), TERMS_WAIT_MS);
    if (!ok && !dismissed) {
      show({
        state: "warn",
        title: "SynthID Check",
        message: "The terms were not accepted in time. Accept them, then press Attach file.",
        actions: actionsAfter([{ id: "attach", label: "Attach file", primary: true }]),
      });
    }
    return !!ok;
  }

  // If Firebase has a saved session, wait until the page has restored it. Attaching earlier makes
  // the site treat the user as signed out. Returns whether the user is signed in.
  // `savedP`: an earlier savedSession() read to use instead of reading again.
  async function signInRestored(savedP) {
    if (avatarSignedIn()) return true;
    const saved = await (savedP || savedSession());
    if (dismissed) return false;
    if (saved === false) return false;
    show({ state: "working", title: "SynthID Check", message: "Waiting for synthid.com to sign you in…" });
    // Done when the page shows the user signed in, or the saved session is gone (expired).
    // The avatar is checked every round; the saved session is read at most every
    // SESSION_PROBE_MS (never per DOM change), and a round runs as soon as it is gone.
    let out = false;
    let probing = false;
    let probedAt = 0;
    const probe = () => {
      if (saved !== true || probing || dismissed || Date.now() - probedAt < SESSION_PROBE_MS) return;
      probing = true;
      probedAt = Date.now();
      savedSession().then((v) => {
        probing = false;
        if (v === false) {
          out = true;
          hubTick(false);
        }
      });
    };
    const r = await waitFor(() => {
      if (avatarSignedIn()) return "in";
      if (out) return "out";
      probe();
      return null;
    }, AUTH_RESTORE_MAX_MS);
    return r === "in";
  }

  function showSignIn(my) {
    show({
      state: "warn",
      title: "Sign in required",
      message: "Sign in, then press Retry.",
      actions: actionsAfter([{ id: "retry", label: "Retry", primary: true }]),
    });
    // Tell the user as soon as the sign-in has gone through.
    waitFor(avatarSignedIn, TERMS_WAIT_MS).then((ok) => {
      if (ok && !dismissed && !busy && my === attempt) {
        show({
          state: "info",
          title: "Signed in",
          message: "Press Retry to check your file.",
          actions: actionsAfter([{ id: "retry", label: "Retry", primary: true }]),
        });
      }
    });
  }

  function showSuccess(my) {
    show({ state: "success", title: "File attached", message: "The result appears on the page." });
    hideTimer = setTimeout(() => {
      if (my !== attempt) return;
      try {
        Banner.hide(null);
      } catch (e) {
        // ignore
      }
      // Done: a later reload of synthid.com shouldn't offer this file again.
      send({ type: "synthid:clear" }).catch(() => {});
    }, SUCCESS_HIDE_MS);
  }

  function showSiteError() {
    show({
      state: "error",
      title: "Unexpected error",
      message: "synthid.com couldn't check your file. Please try again later.",
      actions: actionsAfter([{ id: "tryagain", label: "Try again", primary: true }]),
    });
  }

  // The site didn't react to the file in time: it may not have taken it, so no success.
  function showNoReaction() {
    show({
      state: "warn",
      title: "SynthID Check",
      message: "synthid.com hasn't reacted to your file. If nothing happens on the page, press Attach again.",
      actions: actionsAfter([{ id: "attach", label: "Attach again" }]),
    });
  }

  // After attaching: follow what the site does with the file, by watching the page.
  // `before` is what the page showed just before attaching (e.g. the error card from the last
  // attempt). It doesn't count until the page has moved on from it, otherwise a retry would
  // report the old error before the site has even reacted.
  async function watchOutcome(signedIn, before, my) {
    let movedOn = before === null;
    const step = () => {
      if (signInShown()) return "signin";
      const o = pageOutcome();
      if (!movedOn) {
        if (o === before) return null;
        movedOn = true;
      }
      return o;
    };
    const first = await waitFor(step, signedIn ? OUTCOME_MAX_MS : SIGN_IN_PROMPT_MAX_MS);
    if (dismissed || my !== attempt) return;
    send({ type: "synthid:attached", signInRequired: first === "signin" }).catch(() => {});
    if (first === "signin") return showSignIn(my);
    if (first === "error") return showSiteError();
    if (!first) return showNoReaction();
    showSuccess(my);
    if (first !== "detecting") return;
    // Still analysing: an error can come after the success banner. Not awaited, so the
    // banner's buttons stay usable meanwhile.
    waitFor(() => {
      const o = step();
      return o === "detecting" ? null : o;
    }, OUTCOME_MAX_MS).then((final) => {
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
      // Start reading the saved session now, so it overlaps with waiting for the page.
      const savedAt = Date.now();
      const savedP = savedSession();
      show({ state: "working", title: "SynthID Check", message: "Attaching your file…" });
      const input = await waitFor(fileInput, FILE_INPUT_MAX_MS);
      if (dismissed || my !== attempt) return;
      if (!input) throw new Error("file input not found");

      if (!(await termsReady())) return;
      // Read again if the user spent a while on the Terms (they may have signed in meanwhile).
      const signedIn = await signInRestored(Date.now() - savedAt < SAVED_SESSION_REUSE_MS ? savedP : null);
      if (dismissed || my !== attempt) return;
      // The Terms dialog may have come back while waiting for the sign-in (e.g. a reload).
      if (!(await termsReady())) return;
      if (my !== attempt) return;
      show({ state: "working", title: "SynthID Check", message: "Attaching your file…" });

      const before = pageOutcome();
      const method = attach(fileInput() || input);
      console.debug("SynthID Check: attached via", method);

      await watchOutcome(signedIn, before, my);
    } catch (e) {
      if (dismissed || my !== attempt) return;
      console.warn("SynthID Check: attach failed", e);
      showFailure();
    } finally {
      busy = false;
    }
  }

  async function toPng(blob) {
    if (blob.type === "image/png") return blob;
    const bmp = await createImageBitmap(blob);
    const canvas = document.createElement("canvas");
    canvas.width = bmp.width;
    canvas.height = bmp.height;
    canvas.getContext("2d").drawImage(bmp, 0, 0);
    if (bmp.close) bmp.close();
    return new Promise((resolve, reject) =>
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("PNG conversion failed"))), "image/png")
    );
  }

  async function copyImage() {
    if (!isImage()) {
      show({ state: "info", title: "SynthID Check", message: "Download the file and drag it onto the page." });
      return;
    }
    try {
      // The promise keeps the click's user activation while the PNG is prepared.
      const item = new ClipboardItem({ "image/png": toPng(file) });
      await navigator.clipboard.write([item]);
      show({
        state: "success",
        title: "Copied",
        message: "Copied, press Ctrl+V on the page.",
        actions: [{ id: "attach", label: "Attach again" }],
      });
    } catch (e) {
      console.warn("SynthID Check: copy failed", e);
      show({
        state: "error",
        title: "Couldn't copy the image",
        message: "Download the file and upload it on synthid.com yourself.",
        actions: [{ id: "attach", label: "Attach again" }],
      });
    }
  }

  // From the detection page: go back to the upload page and wait until the old error card is
  // gone, then attach again. Only ever runs from a click on Try again.
  async function tryAgain() {
    if (busy) return;
    const my = newAttempt();
    if (/-detection\b/.test(location.pathname)) {
      show({ state: "working", title: "SynthID Check", message: "Going back to the upload page…" });
      // The site's own "Back" link, else the browser's back.
      const back = [...document.querySelectorAll("a, button, [role=button]")].find(
        (el) => /^\W*back$/i.test((el.textContent || "").replace(/arrow_back/i, "").trim()) && isVisible(el),
      );
      if (back) back.click();
      else history.back();
      const ready = await waitFor(
        () => !/-detection\b/.test(location.pathname) && pageOutcome() !== "error" && fileInput(),
        FILE_INPUT_MAX_MS,
      );
      if (dismissed || my !== attempt) return;
      if (!ready) {
        // Attaching here would hand the file to the old error page.
        show({
          state: "warn",
          title: "SynthID Check",
          message: "Couldn't go back to the upload page. Open it on synthid.com, then press Attach file.",
          actions: actionsAfter([{ id: "attach", label: "Attach file", primary: true }]),
        });
        return;
      }
    }
    run();
  }

  function onAction(id) {
    if (id === "dismiss") {
      dismissed = true;
      clearTimeout(hideTimer);
      cancelWaiters();
      hubSync();
      send({ type: "synthid:clear" }).catch(() => {});
    } else if (id === "retry" || id === "attach") {
      run();
    } else if (id === "tryagain") {
      tryAgain();
    } else if (id === "copy") {
      copyImage();
    }
  }

  // At document_start the root element may not exist yet (Firefox guarantees it, other
  // injectors don't). The banner and observers need it.
  function documentRoot() {
    if (document.documentElement) return Promise.resolve();
    return new Promise((resolve) => {
      const mo = new MutationObserver(() => {
        if (document.documentElement) {
          mo.disconnect();
          resolve();
        }
      });
      mo.observe(document, { childList: true });
    });
  }

  async function main() {
    let res;
    try {
      // Runs at document_start, so the file transfer overlaps with the page loading.
      res = await send({ type: "synthid:getPending" });
    } catch (e) {
      return;
    }
    if (!res || !res.found || !res.blob) return;
    await documentRoot();
    file = new File([res.blob], res.name || "synthid-check", { type: res.type || res.blob.type || "" });
    Banner.onAction(onAction);

    if (!res.autoAttach) {
      let host = "";
      try {
        host = new URL(res.sourceUrl).hostname;
      } catch (e) {
        // sourceUrl is optional in the reply
      }
      show({
        state: "info",
        title: "SynthID Check",
        message: host ? "File from " + host + " is ready." : "Your file is ready.",
        actions: actionsAfter([{ id: "attach", label: "Attach again", primary: true }]),
      });
      return;
    }
    await run();
  }

  main().catch((e) => {
    console.warn("SynthID Check: unexpected error", e);
    if (file) showFailure();
  });
})();
