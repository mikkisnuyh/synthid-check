"use strict";

/* global SynthIDMedia, SynthIDPending */

const Media = SynthIDMedia;
const DiskPending = SynthIDPending;

// Pending records. Media from private windows must never reach on-disk
// IndexedDB, so those live in memory (lost if the event page unloads).
// Normal records use a brief in-flight handoff map while the disk write runs
// so fast-loading synthid.com tabs don't stall on IndexedDB.
const memoryPending = new Map();
const hotHandoff = new Map();
const tabDiskOps = new Map();

function queueDiskOp(tabId, task) {
  const prev = tabDiskOps.get(tabId) || Promise.resolve();
  const next = prev.then(task);
  const tail = next.catch(() => {});
  tabDiskOps.set(tabId, tail);
  tail.then(() => {
    if (tabDiskOps.get(tabId) === tail) {
      tabDiskOps.delete(tabId);
      hotHandoff.delete(tabId);
    }
  });
  return next;
}

const Pending = {
  put(record, incognito) {
    const full = {
      createdAt: Date.now(),
      autoAttach: true,
      attachedAt: null,
      signInSeen: false,
      ...record,
    };
    if (incognito) {
      memoryPending.set(full.tabId, full);
      return Promise.resolve();
    }
    hotHandoff.set(full.tabId, full);
    return queueDiskOp(full.tabId, () => DiskPending.put(full));
  },
  async get(tabId) {
    const rec = memoryPending.get(tabId);
    if (rec) {
      if (Date.now() - rec.createdAt <= DiskPending.TTL_MS) return rec;
      memoryPending.delete(tabId);
      return null;
    }
    const hot = hotHandoff.get(tabId);
    if (hot) {
      if (Date.now() - hot.createdAt <= DiskPending.TTL_MS) return hot;
      hotHandoff.delete(tabId);
    }
    return tabDiskOps.has(tabId) ? queueDiskOp(tabId, () => DiskPending.get(tabId)) : DiskPending.get(tabId);
  },
  // Same contract as DiskPending.update: `patch` may be a function (record) => patch,
  // applied atomically; expired records are dropped, not revived.
  async update(tabId, patch) {
    const rec = memoryPending.get(tabId);
    if (rec) {
      if (Date.now() - rec.createdAt > DiskPending.TTL_MS) {
        memoryPending.delete(tabId);
        return null;
      }
      const p = typeof patch === "function" ? patch(rec) : patch;
      if (p == null) return rec;
      const updated = { ...rec, ...p, tabId };
      memoryPending.set(tabId, updated);
      return updated;
    }
    // The disk write is still running: patch the in-flight copy too, so get() keeps
    // answering from it with the update applied.
    const hot = hotHandoff.get(tabId);
    if (hot) {
      if (Date.now() - hot.createdAt > DiskPending.TTL_MS) {
        hotHandoff.delete(tabId);
      } else {
        const p = typeof patch === "function" ? patch(hot) : patch;
        if (p != null) hotHandoff.set(tabId, { ...hot, ...p, tabId });
      }
    }
    return queueDiskOp(tabId, () => DiskPending.update(tabId, patch));
  },
  remove(tabId) {
    if (memoryPending.delete(tabId)) return Promise.resolve();
    hotHandoff.delete(tabId);
    return tabDiskOps.has(tabId) ? queueDiskOp(tabId, () => DiskPending.remove(tabId)) : DiskPending.remove(tabId);
  },
  clear() {
    memoryPending.clear();
    hotHandoff.clear();
    return Promise.all([...tabDiskOps.values()]).then(() => DiskPending.clear());
  },
  purgeExpired() {
    const now = Date.now();
    for (const [id, rec] of memoryPending) {
      if (now - rec.createdAt > DiskPending.TTL_MS) memoryPending.delete(id);
    }
    for (const [id, rec] of hotHandoff) {
      if (now - rec.createdAt > DiskPending.TTL_MS) hotHandoff.delete(id);
    }
    return DiskPending.purgeExpired();
  },
};

const HTTP_RE = /^https?:/i;
const BLOB_RE = /^blob:/i;
const DATA_RE = /^data:/i;

const SYNTHID_URL = "https://synthid.com/";
// Chrome's executeScript can't return a Blob (it arrives as {}), but an ArrayBuffer survives.
const BYTES_FROM_PAGES = globalThis.location?.protocol === "chrome-extension:";
const POPUP_PAGE = "src/popup/popup.html";
const ALL_SITES = "<all_urls>";
const WORKING_NOTICE_DELAY_MS = 800;
const DEFAULT_SETTINGS = { openInForeground: true, dropZone: true, dropZoneCorner: "top-right" };

const TEXT = {
  title: "SynthID Check",
  nothingFound: "No image, video or audio found here.",
  streaming:
    "This is a streaming video and can't be captured. Download the file and upload it on synthid.com yourself.",
  unsupported: (what) =>
    "SynthID can check JPG, PNG, WebP, GIF, AVIF, HEIC, TIFF, BMP images, MP3/WAV/OGG/FLAC/AAC/M4A audio " +
    `and MP4/MOV/WebM video. This file is ${what}.`,
  siteAccess:
    "SynthID Check needs access to websites to download this file. " +
    "Turn it back on in its settings: click the SynthID Check button in the toolbar, then Settings.",
  fetchFailed: (status) =>
    `Couldn't download the file (${status}). Try saving it and uploading it on synthid.com.`,
  tooLarge: (mb) => `This file is larger than ${mb} MB. Try a smaller file.`,
  empty: "The file is empty.",
  unsupportedUrl: "This file's address can't be downloaded. Try saving it and uploading it on synthid.com.",
  badDataUrl: "Couldn't read this embedded file. Try saving it and uploading it on synthid.com.",
  blobFailed: "Couldn't read this file from the page. Try saving it and uploading it on synthid.com.",
  working: "Getting the file…",
  synthidAccess:
    "SynthID Check needs access to synthid.com to attach the file. " +
    "Turn it back on in its settings: click the SynthID Check button in the toolbar, then Settings.",
};
const SYNTHID_ORIGIN_PATTERN = "https://synthid.com/*";
// Banner owner for background notices (see src/content/banner.js).
const NOTICE_OWNER = "notice";

class Notice extends Error {
  constructor(message, state = "error") {
    super(message);
    this.state = state;
  }
}

// The background fetch failed at the network level (not an HTTP status).
class NetworkError extends Error {}

// ---------------------------------------------------------------------------
// Site access. <all_urls> is a required host permission, granted at install.
// Firefox lets users revoke it later, so keep a synchronous cache of whether it
// is granted: user-action handlers must call permissions.request() before any
// await, and need an immediate answer to "do we have access already?".

const siteAccess = { all: false };

// Every write bumps the token, and a getAll() answer only applies if nothing was
// written since it was asked: overlapping refreshes can resolve out of order, and
// a refresh started before a grant must not undo it.
let accessToken = 0;

function setSiteAccess(all) {
  accessToken++;
  siteAccess.all = all;
}

function hasAllSites(origins) {
  return (origins || []).some((o) => o === ALL_SITES || o === "*://*/*");
}

function refreshSiteAccess() {
  const token = ++accessToken;
  return browser.permissions.getAll().then((perms) => {
    if (token === accessToken) siteAccess.all = hasAllSites(perms.origins);
  }, (e) => console.warn("SynthID Check: permissions.getAll failed", e));
}

refreshSiteAccess();
browser.permissions.onAdded.addListener((perms) => {
  if (hasAllSites(perms && perms.origins)) setSiteAccess(true);
  refreshSiteAccess();
});
browser.permissions.onRemoved.addListener((perms) => {
  if (hasAllSites(perms && perms.origins)) setSiteAccess(false);
  refreshSiteAccess();
});

// If access to all sites is missing, ask for it. Call this synchronously from a
// user-action handler (before any await). Never rejects; resolves to whether
// access is granted. Callers continue either way: the same-origin in-page fetch
// works without it, and getFile shows a notice when a download needs it.
function requestSiteAccess() {
  if (siteAccess.all) return Promise.resolve(true);
  try {
    return browser.permissions.request({ origins: [ALL_SITES] }).then(
      (granted) => {
        if (granted) setSiteAccess(true);
        return Boolean(granted);
      },
      (e) => {
        console.warn("SynthID Check: permissions.request failed", e);
        return false;
      },
    );
  } catch (e) {
    console.warn("SynthID Check: permissions.request failed", e);
    return Promise.resolve(false);
  }
}

// ---------------------------------------------------------------------------
// Helpers

function isHttp(url) {
  return typeof url === "string" && HTTP_RE.test(url);
}

function sameOrigin(a, b) {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

async function getSettings() {
  try {
    return await browser.storage.sync.get(DEFAULT_SETTINGS);
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

// Notices run one at a time per tab so a late "working" notice can't cover an
// error, and one stalled tab can't delay notices in other tabs.
const noticeQueues = new Map();

function enqueueNotice(tabId, task) {
  const next = (noticeQueues.get(tabId) || Promise.resolve()).then(task);
  const tail = next.catch(() => {});
  noticeQueues.set(tabId, tail);
  tail.then(() => {
    if (noticeQueues.get(tabId) === tail) noticeQueues.delete(tabId);
  });
  return next;
}

function notify(tabId, notice) {
  return enqueueNotice(tabId, () => showNotice(tabId, notice));
}

function hideNotice(tabId) {
  return enqueueNotice(tabId, () => hideBanner(tabId));
}

async function showNotice(tabId, notice) {
  if (tabId == null || tabId < 0) return;
  try {
    await browser.scripting.executeScript({
      target: { tabId },
      files: ["src/content/banner.js"],
      injectImmediately: true,
    });
    await browser.scripting.executeScript({
      target: { tabId },
      injectImmediately: true,
      func: (n) => {
        globalThis.SynthIDBanner.show(n);
      },
      // Owned by "notice", so it can't hide or answer for synthid.com's own banner.
      args: [{ title: TEXT.title, actions: [], ...notice, owner: NOTICE_OWNER }],
    });
  } catch (e) {
    console.warn("SynthID Check:", notice.message, e);
  }
}

async function hideBanner(tabId) {
  try {
    await browser.scripting.executeScript({
      target: { tabId },
      injectImmediately: true,
      func: (owner) => {
        // A page element named "SynthIDBanner" (window named property, maybe from
        // another realm) is not the banner: require a plain object.
        const b = globalThis.SynthIDBanner;
        if (Object.prototype.toString.call(b) === "[object Object]" && typeof b.hide === "function") b.hide(owner);
      },
      args: [NOTICE_OWNER],
    });
  } catch {
    // Nothing to hide.
  }
}

async function injectResolve(tabId, frameId) {
  await browser.scripting.executeScript({
    target: { tabId, frameIds: [frameId] },
    files: ["src/content/resolve.js"],
    injectImmediately: true,
  });
}

// executeScript results are structured-cloned; accept a Blob or raw bytes.
function toBlob(value, type) {
  if (value instanceof Blob) return value;
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return new Blob([value], { type: type || "" });
  return null;
}

// ---------------------------------------------------------------------------
// Menus

// Chrome calls the menus API contextMenus.
const menus = browser.menus || browser.contextMenus;

// onInstalled and onStartup can both fire (e.g. the first start after an update),
// so rebuilds run one at a time; interleaved removeAll/create calls would
// otherwise create duplicate ids.
let menusBuild = Promise.resolve();

const MEDIA_CONTEXTS = ["image", "video", "audio"];
const MEDIA_CONTEXT_SET = new Set(MEDIA_CONTEXTS);

function createMenus() {
  menusBuild = menusBuild
    .then(() => menus.removeAll())
    .then(() => {
      menus.create({
        id: "check-media",
        title: "Check with SynthID",
        contexts: MEDIA_CONTEXTS,
      });
      menus.create({
        id: "find-media",
        title: "Find media under the cursor and check with SynthID",
        contexts: ["page", "frame", "link"],
      });
    })
    .catch((e) => console.warn("SynthID Check: creating menus failed", e));
  return menusBuild;
}

// "Find media under the cursor" is the fallback for when the browser doesn't
// report an image, video or audio element. Its "link" and "frame" contexts also
// match on media inside a link or a frame (every Google Images result), so hide
// it whenever "Check with SynthID" is shown. The item's visibility outlives an
// event page unload, so set it on every show rather than caching it here.
// Chrome has no onShown, so there both items still show on linked media.
if (menus.onShown) {
  menus.onShown.addListener((info) => {
    // Not info.menuIds: a hidden item is missing from it, so it would never come back.
    const hasMedia = (info.contexts || []).some((c) => MEDIA_CONTEXT_SET.has(c));
    menus
      .update("find-media", { visible: !hasMedia })
      .then(() => menus.refresh())
      .catch((e) => console.warn("SynthID Check: updating the menu failed", e));
  });
}

browser.runtime.onInstalled.addListener(() => {
  createMenus();
  // An update may change the script list; refresh the registered definition.
  syncDropZone(true);
  injectContextTarget();
});
browser.runtime.onStartup.addListener(() => {
  createMenus();
  // Tab ids restart each session; a stale file must not attach to an unrelated tab.
  Pending.clear().catch((e) => console.warn("SynthID Check: clearing pending files failed", e));
});

// Chrome only: context-target.js is a manifest content script there, and Chrome doesn't run
// those in tabs that were already open when the extension was installed or updated. Without it,
// "Find media under the cursor" has no element to start from until the page is reloaded.
const CONTEXT_TARGET_SCRIPT = "src/content/context-target.js";

async function injectContextTarget() {
  const declared = (browser.runtime.getManifest().content_scripts || []).some((cs) =>
    (cs.js || []).includes(CONTEXT_TARGET_SCRIPT),
  );
  if (!declared) return; // Firefox: menus.getTargetElement does this job.
  let tabs = [];
  try {
    tabs = await browser.tabs.query({});
  } catch (e) {
    console.warn("SynthID Check: listing tabs failed", e);
  }
  // Fails on pages extensions can't script (and on discarded tabs); those load it when opened.
  await Promise.all(
    tabs.map((tab) =>
      browser.scripting
        .executeScript({ target: { tabId: tab.id, allFrames: true }, files: [CONTEXT_TARGET_SCRIPT], injectImmediately: true })
        .catch(() => {}),
    ),
  );
}

menus.onClicked.addListener((info, tab) => {
  if (!tab || tab.id == null || tab.id < 0) return;
  if (info.menuItemId !== "check-media" && info.menuItemId !== "find-media") return;
  // Synchronously, before any await: only a user-action handler may prompt.
  const access = requestSiteAccess();
  if (info.menuItemId === "check-media") onCheckMedia(info, tab, access);
  else onFindMedia(info, tab, access);
});

function onCheckMedia(info, tab, access) {
  const url = info.srcUrl;
  const frameId = info.frameId ?? 0;
  const pageUrl = info.pageUrl || tab.url;
  const ctx = { tab, frameId, frameUrl: info.frameUrl || pageUrl, pageUrl };

  // No usable URL (or a blob: URL): let resolve.js inspect the element instead.
  if (!url || BLOB_RE.test(url)) {
    onFindMedia(info, tab, access);
    return;
  }

  const media = { kind: info.mediaType || "image", url, isBlob: false, isMediaSource: false };
  access.then(() => acquire(media, ctx));
}

async function onFindMedia(info, tab, access = Promise.resolve(true)) {
  const frameId = info.frameId ?? 0;
  const pageUrl = info.pageUrl || tab.url;
  const ctx = { tab, frameId, frameUrl: info.frameUrl || pageUrl, pageUrl };
  let media = null;
  try {
    await injectResolve(tab.id, frameId);
    const [res] = await browser.scripting.executeScript({
      target: { tabId: tab.id, frameIds: [frameId] },
      injectImmediately: true,
      func: (targetId) => {
        // Firefox knows the clicked element; in Chrome, context-target.js remembers it.
        const canGet = typeof browser.menus?.getTargetElement === "function";
        const ct = globalThis.SynthIDContextTarget;
        const canTake = Object.prototype.toString.call(ct) === "[object Object]" && typeof ct.take === "function";
        // Chrome keeps manifest content scripts out of pages whose site access is "On click".
        if (!canGet && !canTake) return { noTarget: true };
        const el = canGet ? (targetId != null ? browser.menus.getTargetElement(targetId) : null) : ct.take();
        const m = el ? SynthIDResolve.fromElement(el) : null;
        return m ? { kind: m.kind, url: m.url, isBlob: m.isBlob, isMediaSource: m.isMediaSource } : null;
      },
      args: [info.targetElementId ?? null],
    });
    media = res && res.result;
  } catch (e) {
    console.warn("SynthID Check: couldn't inspect the page", e);
  }
  const noTarget = Boolean(media && media.noTarget);
  if (noTarget) media = null;
  // "Check with SynthID" on a blob: URL: the URL alone is enough to read it.
  if (!media && info.srcUrl) {
    media = { kind: info.mediaType || "image", url: info.srcUrl, isBlob: BLOB_RE.test(info.srcUrl), isMediaSource: false };
  }
  if (!media || !media.url) {
    // Nothing tells us what was right-clicked; let the user click it instead.
    if (noTarget && (await startPicker(tab.id))) return;
    notify(tab.id, { state: "info", message: TEXT.nothingFound });
    return;
  }
  await access; // the permission prompt, if any, was raised by the click
  acquire(media, ctx);
}

// ---------------------------------------------------------------------------
// Toolbar menu / shortcut: pick mode
//
// The toolbar button opens the popup menu (action.onClicked doesn't fire when a
// popup is set). Its "Pick media" button and the start-picker shortcut both end up here.

async function startPicker(tabId) {
  if (typeof tabId !== "number") return false;
  try {
    await browser.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      files: ["src/content/resolve.js", "src/content/picker.js"],
      injectImmediately: true,
    });
    await browser.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      injectImmediately: true,
      func: () => {
        SynthIDPicker.start();
      },
    });
    return true;
  } catch (e) {
    console.warn("SynthID Check: can't start the picker on this page", e);
    return false;
  }
}

browser.commands.onCommand.addListener(async (name, tab) => {
  if (name !== "start-picker") return;
  // Synchronously, before any await. Not awaited: pick mode starts regardless.
  requestSiteAccess();
  let tabId = tab?.id;
  if (typeof tabId !== "number") {
    const [active] = await browser.tabs.query({ active: true, currentWindow: true });
    tabId = active?.id;
  }
  startPicker(tabId);
});

// ---------------------------------------------------------------------------
// Drop zone: a content script on every page and frame shows a drop target while an
// image is dragged (src/content/dropzone.js). Registered only while the setting is on.

const DROP_ZONE_SCRIPT = {
  id: "drop-zone",
  matches: [ALL_SITES],
  // synthid.com has its own upload drop target.
  excludeMatches: [SYNTHID_ORIGIN_PATTERN],
  js: ["src/content/resolve.js", "src/content/dropzone.js"],
  allFrames: true,
  runAt: "document_start",
};

// Runs one at a time so overlapping calls can't register the id twice.
let dropZoneSync = Promise.resolve();

function syncDropZone(refresh = false) {
  dropZoneSync = dropZoneSync
    .then(async () => {
      const settings = await getSettings();
      const ids = [DROP_ZONE_SCRIPT.id];
      const registered = (await browser.scripting.getRegisteredContentScripts({ ids })).length > 0;
      if (settings.dropZone === false) {
        if (registered) await browser.scripting.unregisterContentScripts({ ids });
      } else if (!registered) {
        await browser.scripting.registerContentScripts([DROP_ZONE_SCRIPT]);
      } else if (refresh) {
        await browser.scripting.updateContentScripts([DROP_ZONE_SCRIPT]);
      }
      return true;
    })
    .catch((e) => {
      console.warn("SynthID Check: updating the drop zone failed", e);
      return false;
    });
  return dropZoneSync;
}

syncDropZone();
browser.storage.onChanged.addListener((changes, area) => {
  if (area === "sync" && changes && "dropZone" in changes) syncDropZone();
});

// ---------------------------------------------------------------------------
// Getting the file

// The latest check in each tab owns that tab's notice: an older, overlapping check
// must not show "working" over, hide, or replace the newer one's notice.
// Generations come from one global counter, so a finished tab's entry can be
// dropped without a later check ever reusing an older check's number.
const acquireGens = new Map();
let acquireSeq = 0;

async function hasSynthIdAccess() {
  try {
    return await browser.permissions.contains({ origins: [SYNTHID_ORIGIN_PATTERN] });
  } catch {
    return false;
  }
}

async function acquire(media, ctx) {
  const tabId = ctx.tab.id;
  const gen = ++acquireSeq;
  acquireGens.set(tabId, gen);
  const current = () => acquireGens.get(tabId) === gen;
  let finished = false;
  let workingShown = false;
  const timer = setTimeout(() => {
    if (finished || !current()) return;
    workingShown = true;
    notify(tabId, { state: "working", message: TEXT.working });
  }, WORKING_NOTICE_DELAY_MS);
  // Overlap synthid.com permission check and settings read with media download/decoding.
  const preflight = Promise.all([hasSynthIdAccess(), getSettings()]);

  try {
    const file = await getFile(media, ctx);
    const checked = validate(file, media.url);
    await openSynthId(checked, sourceUrlFor(media, ctx), ctx.tab, preflight);
    finished = true;
    if (workingShown && current()) hideNotice(tabId);
  } catch (e) {
    finished = true;
    if (!current()) {
      console.warn("SynthID Check: superseded check failed", e);
    } else if (e instanceof Notice) {
      notify(tabId, { state: e.state, message: e.message });
    } else {
      console.error("SynthID Check:", e);
      notify(tabId, { state: "error", message: TEXT.fetchFailed("error") });
    }
  } finally {
    clearTimeout(timer);
    if (current()) acquireGens.delete(tabId);
  }
}

function sourceUrlFor(media, ctx) {
  return isHttp(media.url) ? media.url : ctx.frameUrl || ctx.tab.url || "";
}

async function getFile(media, ctx) {
  const url = media.url;
  if (media.isMediaSource) throw new Notice(TEXT.streaming, "warn");

  if (DATA_RE.test(url)) {
    // Count before decoding, so an oversized URL never gets a second, decoded copy.
    let size = 0;
    try {
      size = Media.dataUrlByteLength(url);
    } catch {
      throw new Notice(TEXT.badDataUrl);
    }
    if (size > Media.MAX_BYTES) throw new Notice(TEXT.tooLarge(Media.MAX_BYTES / 1048576));
    try {
      const blob = Media.dataUrlToBlob(url);
      return { blob, type: blob.type, url };
    } catch {
      throw new Notice(TEXT.badDataUrl);
    }
  }

  if (BLOB_RE.test(url)) return readBlobInFrame(media, ctx);

  if (!isHttp(url)) throw new Notice(TEXT.unsupportedUrl);

  let granted = siteAccess.all;
  if (!granted) {
    try {
      granted = await browser.permissions.contains({ origins: [ALL_SITES] });
    } catch {
      granted = false;
    }
  }
  // activeTab covers the page's own origin, so fetch from inside the page.
  // The media may belong to the top-level page while the click was in a cross-origin frame.
  const fetchFrameId = sameOrigin(url, ctx.frameUrl)
    ? ctx.frameId
    : ctx.pageUrl && sameOrigin(url, ctx.pageUrl)
      ? 0
      : null;
  const fromPage = async () => {
    if (fetchFrameId === null) return null;
    return fetchInFrame(url, ctx, fetchFrameId).catch((e) => {
      // A definite answer from the page (an HTTP error, too large) stands.
      if (e instanceof Notice) throw e;
      console.warn("SynthID Check: in-page fetch unavailable", e);
      return null;
    });
  };

  // Firefox runs the background in the normal (non-private) context, so its fetch
  // would send the normal window's cookies and fill its cache with a private
  // window's media. Ask the private page itself first, and fetch anything else
  // without cookies or cache. (Chrome's incognito tabs get their own background.)
  const isolate = Boolean(ctx.tab.incognito) && !BYTES_FROM_PAGES;
  if (isolate) {
    const result = await fromPage();
    if (result) return result;
  }

  if (granted) {
    try {
      return await fetchInBackground(url, isolate ? { credentials: "omit", cache: "no-store" } : undefined);
    } catch (e) {
      // E.g. a redirect to a host we have no permission for. Fall back once.
      if (!(e instanceof NetworkError)) throw e;
      console.warn("SynthID Check: background fetch failed, trying the fallback", e);
    }
  }

  if (!isolate) {
    const result = await fromPage();
    if (result) return result;
  }

  if (granted) throw new Notice(TEXT.fetchFailed("network error"));
  throw new Notice(TEXT.siteAccess, "warn");
}

async function fetchInBackground(url, init = { credentials: "include", cache: "force-cache" }) {
  const tooLarge = () => new Notice(TEXT.tooLarge(Media.MAX_BYTES / 1048576));
  const controller = new AbortController();
  let res;
  try {
    res = await fetch(url, { ...init, signal: controller.signal });
  } catch {
    throw new NetworkError("fetch failed");
  }
  if (!res.ok) throw new Notice(TEXT.fetchFailed(res.status));
  if (Number(res.headers.get("content-length")) > Media.MAX_BYTES) {
    controller.abort();
    throw tooLarge();
  }
  const type = res.headers.get("content-type") || "";
  if (!res.body) {
    const blob = await res.blob();
    return { blob, type: blob.type || type, url: res.url || url };
  }
  // No (or wrong) content-length: count bytes and stop early past the cap.
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > Media.MAX_BYTES) {
        controller.abort();
        throw tooLarge();
      }
      chunks.push(value);
    }
  } catch (e) {
    if (e instanceof Notice) throw e;
    throw new NetworkError("body read failed");
  }
  const blob = new Blob(chunks, { type });
  return { blob, type: blob.type || type, url: res.url || url };
}

// Returns null when the script can't run in the frame (caller falls back).
async function fetchInFrame(url, ctx, frameId = ctx.frameId) {
  const [res] = await browser.scripting.executeScript({
    target: { tabId: ctx.tab.id, frameIds: [frameId] },
    injectImmediately: true,
    func: async (u, max, bytes) => {
      try {
        const r = await fetch(u, { credentials: "include", cache: "force-cache" });
        if (!r.ok) return { ok: false, status: r.status };
        if (Number(r.headers.get("content-length")) > max) return { ok: false, tooLarge: true };
        let blob;
        if (r.body) {
          // No (or a lying) content-length: count bytes and stop past the cap,
          // rather than buffering an endless response in the page.
          const reader = r.body.getReader();
          const chunks = [];
          let total = 0;
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > max) {
              reader.cancel().catch(() => {});
              return { ok: false, tooLarge: true };
            }
            chunks.push(value);
          }
          blob = new Blob(chunks, { type: r.headers.get("content-type") || "" });
        } else {
          blob = await r.blob();
        }
        return { ok: true, blob: bytes ? await blob.arrayBuffer() : blob, type: blob.type, url: r.url };
      } catch (e) {
        return { ok: false, status: "network error" };
      }
    },
    args: [url, Media.MAX_BYTES, BYTES_FROM_PAGES],
  });
  const out = res && res.result;
  if (!out) return null;
  if (out.tooLarge) throw new Notice(TEXT.tooLarge(Media.MAX_BYTES / 1048576));
  if (!out.ok) throw new Notice(TEXT.fetchFailed(out.status));
  const blob = toBlob(out.blob, out.type);
  if (!blob) return null;
  return { blob, type: out.type || blob.type, url: out.url || url };
}

async function readBlobInFrame(media, ctx) {
  const isAV = media.kind === "video" || media.kind === "audio";
  let out = null;
  try {
    await injectResolve(ctx.tab.id, ctx.frameId);
    const [res] = await browser.scripting.executeScript({
      target: { tabId: ctx.tab.id, frameIds: [ctx.frameId] },
      injectImmediately: true,
      func: async (u, bytes) => {
        const r = await SynthIDResolve.readBlobUrl(u);
        return bytes && r && r.ok ? { ...r, blob: await r.blob.arrayBuffer() } : r;
      },
      args: [media.url, BYTES_FROM_PAGES],
    });
    out = res && res.result;
  } catch (e) {
    console.warn("SynthID Check: readBlobUrl failed", e);
  }
  if (out && !out.ok && out.error === "too large") throw new Notice(TEXT.tooLarge(Media.MAX_BYTES / 1048576));
  const blob = out && out.ok ? toBlob(out.blob, out.type) : null;
  if (!blob) throw new Notice(isAV ? TEXT.streaming : TEXT.blobFailed, isAV ? "warn" : "error");
  return { blob, type: out.type || blob.type, url: media.url };
}

function validate(file, mediaUrl) {
  let type = Media.normalizeMime(file.type);
  const nameUrl = isHttp(file.url) ? file.url : mediaUrl;
  let name = Media.fileNameFor(nameUrl, type);

  if (!Media.isAcceptedType(type, name)) {
    const ext = Media.extensionFromUrl(nameUrl);
    const what = type && type !== "application/octet-stream" ? type : ext ? `.${ext}` : "an unknown type";
    throw new Notice(TEXT.unsupported(what), "warn");
  }
  if (file.blob.size > Media.MAX_BYTES) throw new Notice(TEXT.tooLarge(Media.MAX_BYTES / 1048576));
  if (file.blob.size === 0) throw new Notice(TEXT.empty);

  // Servers sometimes send application/octet-stream; give the upload a real type.
  if (!Media.extensionForMime(type)) {
    const dot = name.lastIndexOf(".");
    type = Media.mimeForExtension(dot > 0 ? name.slice(dot + 1) : "") || type;
    name = Media.fileNameFor(nameUrl, type);
  }
  const blob = file.blob.type === type ? file.blob : new Blob([file.blob], { type });
  return { blob, type, name };
}

// ---------------------------------------------------------------------------
// Opening synthid.com

// getPending waits for this so a fast-loading tab can't read before put().
let openInFlight = Promise.resolve();

// synthid.com tabs between tabs.create() and the end of their Pending.put(). A tab
// closed in that window has its onRemoved cleanup run before the record exists,
// which would leave the file (possibly hundreds of MB) orphaned in storage.
const openingTabs = new Set();
const closedWhileOpening = new Set();

// Opens a tab next to the source tab. openerTabId can throw when the source
// tab is in another window, so fall back to a plain tab in the same window.
async function createTabNear(sourceTab, props) {
  try {
    return await browser.tabs.create({
      ...props,
      windowId: sourceTab.windowId,
      index: sourceTab.index + 1,
      openerTabId: sourceTab.id,
    });
  } catch (e) {
    console.warn("SynthID Check: opening next to the source tab failed", e);
    return browser.tabs.create({ ...props, windowId: sourceTab.windowId });
  }
}

function openSynthId(file, sourceUrl, sourceTab, preflight) {
  let markTabReady;
  const tabReady = new Promise((r) => { markTabReady = r; });
  const run = (async () => {
    // The content script's host permission can be revoked in Firefox's add-ons manager.
    const [hasAccess, settings] = await (preflight || Promise.all([hasSynthIdAccess(), getSettings()]));
    if (!hasAccess) throw new Notice(TEXT.synthidAccess, "warn");

    const newTab = await createTabNear(sourceTab, {
      url: SYNTHID_URL,
      active: settings.openInForeground !== false,
    });
    openingTabs.add(newTab.id);
    try {
      const putOp = putPending(newTab, file, sourceUrl, sourceTab);
      // put() makes the record readable right away (in memory, or the in-flight
      // disk handoff), so the tab's getPending needn't wait for the disk write.
      markTabReady();
      await putOp;
    } finally {
      openingTabs.delete(newTab.id);
    }
    if (closedWhileOpening.delete(newTab.id) || !(await tabExists(newTab.id))) {
      await Pending.remove(newTab.id).catch(() => {});
    }
  })();
  // Chain rather than replace: with overlapping checks, a tab must wait for its
  // own tab/handoff setup too, not just the most recent one.
  const settled = run.catch(() => {});
  openInFlight = Promise.all([openInFlight, Promise.race([tabReady, settled])]).then(() => {});
  return run;
}

async function tabExists(tabId) {
  try {
    return Boolean(await browser.tabs.get(tabId));
  } catch {
    return false;
  }
}

function putPending(newTab, file, sourceUrl, sourceTab) {
  return Pending.put(
    {
      tabId: newTab.id,
      blob: file.blob,
      name: file.name,
      type: file.type,
      sourceUrl,
      createdAt: Date.now(),
      autoAttach: true,
      attachedAt: null,
      signInSeen: false,
    },
    Boolean(sourceTab.incognito || newTab.incognito),
  );
}

// ---------------------------------------------------------------------------
// Messages

function isFromSynthId(sender) {
  return sender.tab && typeof sender.url === "string" && sender.url.startsWith(SYNTHID_URL);
}

function isFromPopup(sender) {
  return typeof sender.url === "string" && sender.url.startsWith(browser.runtime.getURL(POPUP_PAGE));
}

async function onGetPending(tabId) {
  await openInFlight;
  const rec = await Pending.get(tabId);
  if (!rec) return { found: false };
  return {
    found: true,
    blob: rec.blob,
    name: rec.name,
    type: rec.type,
    sourceUrl: rec.sourceUrl,
    autoAttach: rec.autoAttach,
    signInSeen: rec.signInSeen,
  };
}

async function onAttached(tabId, signInRequired) {
  // One read-modify-write, so signInSeen can't be computed from a stale read.
  await Pending.update(tabId, (rec) => ({
    attachedAt: Date.now(),
    signInSeen: Boolean(rec.signInSeen || signInRequired),
    autoAttach: Boolean(signInRequired),
  }));
  return { ok: true };
}

browser.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || typeof msg.type !== "string" || sender.id !== browser.runtime.id) return undefined;

  switch (msg.type) {
    case "synthid:getPending":
      if (!isFromSynthId(sender)) return Promise.resolve({ found: false });
      return onGetPending(sender.tab.id).catch((e) => {
        console.warn("SynthID Check: getPending failed", e);
        return { found: false };
      });

    case "synthid:attached":
      if (!isFromSynthId(sender)) return Promise.resolve({ ok: false });
      return onAttached(sender.tab.id, msg.signInRequired === true).catch(() => ({ ok: false }));

    case "synthid:clear":
      if (!isFromSynthId(sender)) return Promise.resolve({ ok: false });
      return Pending.remove(sender.tab.id).then(
        () => ({ ok: true }),
        () => ({ ok: false }),
      );

    case "synthid:picked":
      if (sender.tab) {
        const ctx = {
          tab: sender.tab,
          frameId: sender.frameId ?? 0,
          frameUrl: sender.url || sender.tab.url,
          pageUrl: sender.tab.url,
        };
        if (msg.media && msg.media.url) acquire(msg.media, ctx);
        else notify(sender.tab.id, { state: "info", message: TEXT.nothingFound });
      }
      return undefined;

    case "synthid:dropped":
      if (sender.tab && msg.media && typeof msg.media.url === "string" && msg.media.url) {
        acquire(msg.media, {
          tab: sender.tab,
          frameId: sender.frameId ?? 0,
          frameUrl: sender.url || sender.tab.url,
          pageUrl: sender.tab.url,
        });
      }
      return undefined;

    // Sent by the settings in the toolbar menu after a change, so it applies even if
    // storage.onChanged doesn't wake a suspended event page.
    case "synthid:syncDropZone":
      if (!isFromPopup(sender)) return Promise.resolve({ ok: false });
      return syncDropZone().then((ok) => ({ ok }));

    case "synthid:startPicker":
      if (!isFromPopup(sender)) return Promise.resolve({ ok: false });
      return startPicker(msg.tabId).then((ok) => ({ ok }));

    default:
      return undefined;
  }
});

// ---------------------------------------------------------------------------
// Cleanup

browser.tabs.onRemoved.addListener((tabId) => {
  noticeQueues.delete(tabId);
  acquireGens.delete(tabId);
  if (openingTabs.has(tabId)) closedWhileOpening.add(tabId);
  Pending.remove(tabId).catch(() => {});
});

Pending.purgeExpired().catch((e) => console.warn("SynthID Check: purge failed", e));
