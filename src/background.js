"use strict";
/* global SynthIDMedia, SynthIDPending */

const Media = SynthIDMedia, DiskPending = SynthIDPending;
const HTTP_RE = /^https?:/i, BLOB_RE = /^blob:/i, DATA_RE = /^data:/i;
const SYNTHID_URL = "https://synthid.com/", SYNTHID_ORIGIN_PATTERN = "https://synthid.com/*";
const POPUP_PAGE = "src/popup/popup.html", ALL_SITES = "<all_urls>", NOTICE_OWNER = "notice";
const CONTEXT_TARGET_SCRIPT = "src/content/context-target.js";
const MEDIA_CONTEXTS = ["image", "video", "audio"], MEDIA_CONTEXT_SET = new Set(MEDIA_CONTEXTS);
const WORKING_NOTICE_DELAY_MS = 800;
const DEFAULT_SETTINGS = { openInForeground: true, dropZone: true, dropZoneCorner: "top-right" };
const BYTES_FROM_PAGES = globalThis.location?.protocol === "chrome-extension:";
const menus = browser.menus || browser.contextMenus;

const TRY_SAVING = "Try saving it and uploading it on synthid.com.";
const TURN_ON = "Turn it back on in its settings: click the SynthID Check button in the toolbar, then Settings.";
const TEXT = {
  title: "SynthID Check",
  nothingFound: "No image, video or audio found here.",
  streaming: "This is a streaming video and can't be captured. Download the file and upload it on synthid.com yourself.",
  unsupported: (w) =>
    "SynthID can check JPG, PNG, WebP, GIF, AVIF, HEIC, TIFF, BMP images, MP3/WAV/OGG/FLAC/AAC/M4A audio " +
    `and MP4/MOV/WebM video. This file is ${w}.`,
  siteAccess: `SynthID Check needs access to websites to download this file. ${TURN_ON}`,
  fetchFailed: (s) => `Couldn't download the file (${s}). ${TRY_SAVING}`,
  tooLarge: (mb) => `This file is larger than ${mb} MB. Try a smaller file.`,
  empty: "The file is empty.",
  unsupportedUrl: `This file's address can't be downloaded. ${TRY_SAVING}`,
  badDataUrl: `Couldn't read this embedded file. ${TRY_SAVING}`,
  blobFailed: `Couldn't read this file from the page. ${TRY_SAVING}`,
  working: "Getting the file…",
  synthidAccess: `SynthID Check needs access to synthid.com to attach the file. ${TURN_ON}`,
};

class Notice extends Error { constructor(message, state = "error") { super(message); this.state = state; } }
class NetworkError extends Error {}

const tooLarge = () => new Notice(TEXT.tooLarge(Media.MAX_BYTES / 1048576));
const warn = (msg, e) => console.warn(`SynthID Check: ${msg}`, e);
const safely = async (fn, fallback) => { try { return await fn(); } catch { return fallback; } };
const safelySync = (fn, fb) => { try { return fn(); } catch { return fb; } };

// Private-window records stay in memory; normal records use hotHandoff + serialized per-tab disk ops.
const memoryPending = new Map(), hotHandoff = new Map(), tabDiskOps = new Map();
const isFresh = (rec, now = Date.now()) => now - rec.createdAt <= DiskPending.TTL_MS;

function queueDiskOp(tabId, task) {
  const next = (tabDiskOps.get(tabId) || Promise.resolve()).then(task);
  const tail = next.catch(() => {});
  tabDiskOps.set(tabId, tail);
  tail.then(() => { if (tabDiskOps.get(tabId) === tail) { tabDiskOps.delete(tabId); hotHandoff.delete(tabId); } });
  return next;
}

const Pending = {
  put(record, incognito) {
    const full = { createdAt: Date.now(), autoAttach: true, attachedAt: null, signInSeen: false, ...record };
    if (incognito) { memoryPending.set(full.tabId, full); return Promise.resolve(); }
    hotHandoff.set(full.tabId, full);
    return queueDiskOp(full.tabId, () => DiskPending.put(full));
  },
  async get(tabId) {
    const rec = memoryPending.get(tabId);
    if (rec) { if (isFresh(rec)) return rec; memoryPending.delete(tabId); return null; }
    const hot = hotHandoff.get(tabId);
    if (hot) { if (isFresh(hot)) return hot; hotHandoff.delete(tabId); }
    return tabDiskOps.has(tabId) ? queueDiskOp(tabId, () => DiskPending.get(tabId)) : DiskPending.get(tabId);
  },
  async update(tabId, patch) {
    const rec = memoryPending.get(tabId);
    if (rec) {
      if (!isFresh(rec)) { memoryPending.delete(tabId); return null; }
      const p = typeof patch === "function" ? patch(rec) : patch;
      if (p == null) return rec;
      const next = { ...rec, ...p, tabId };
      memoryPending.set(tabId, next);
      return next;
    }
    const hot = hotHandoff.get(tabId);
    if (hot) {
      if (!isFresh(hot)) hotHandoff.delete(tabId);
      else { const p = typeof patch === "function" ? patch(hot) : patch; if (p != null) hotHandoff.set(tabId, { ...hot, ...p, tabId }); }
    }
    return queueDiskOp(tabId, () => DiskPending.update(tabId, patch));
  },
  remove(tabId) {
    if (memoryPending.delete(tabId)) return Promise.resolve();
    hotHandoff.delete(tabId);
    return tabDiskOps.has(tabId) ? queueDiskOp(tabId, () => DiskPending.remove(tabId)) : DiskPending.remove(tabId);
  },
  clear() {
    memoryPending.clear(); hotHandoff.clear();
    return Promise.all([...tabDiskOps.values()]).then(() => DiskPending.clear());
  },
  purgeExpired() {
    const now = Date.now();
    for (const map of [memoryPending, hotHandoff]) for (const [id, rec] of map) if (!isFresh(rec, now)) map.delete(id);
    return DiskPending.purgeExpired();
  },
};

// Synchronous <all_urls> cache with monotonic token so out-of-order getAll() replies can't overwrite newer changes.
const siteAccess = { all: false };
let accessToken = 0;
const setSiteAccess = (all) => { accessToken++; siteAccess.all = all; };
const hasAllSites = (origins) => (origins || []).some((o) => o === ALL_SITES || o === "*://*/*");
function refreshSiteAccess() {
  const token = ++accessToken;
  return browser.permissions.getAll().then(
    (p) => { if (token === accessToken) siteAccess.all = hasAllSites(p.origins); },
    (e) => warn("permissions.getAll failed", e),
  );
}
refreshSiteAccess();
for (const [ev, val] of [[browser.permissions.onAdded, true], [browser.permissions.onRemoved, false]]) {
  ev.addListener((p) => {
    if (hasAllSites(p?.origins)) { setSiteAccess(val); if (val) { syncDropZone(); injectDropZone(); } }
    refreshSiteAccess();
  });
}

function requestSiteAccess() {
  if (siteAccess.all) return Promise.resolve(true);
  const fail = (e) => (warn("permissions.request failed", e), false);
  try {
    return browser.permissions.request({ origins: [ALL_SITES] }).then((g) => (g && setSiteAccess(true), !!g), fail);
  } catch (e) { return Promise.resolve(fail(e)); }
}

const hasPermission = (origin) => safely(() => browser.permissions.contains({ origins: [origin] }), false);
const isHttp = (u) => typeof u === "string" && HTTP_RE.test(u);
const sameOrigin = (a, b) => safelySync(() => new URL(a).origin === new URL(b).origin, false);
const getSettings = () => safely(() => browser.storage.sync.get(DEFAULT_SETTINGS), { ...DEFAULT_SETTINGS });
const frame = (tabId, frameId) => ({ tabId, frameIds: [frameId] });
const exec = (target, spec) => browser.scripting.executeScript({ target, injectImmediately: true, ...spec });
const resultOf = ([res] = []) => res?.result;
const injectResolve = (tabId, frameId) => exec(frame(tabId, frameId), { files: ["src/content/resolve.js"] });
const makeCtx = (tab, frameId, frameUrl, pageUrl) => ({ tab, frameId: frameId ?? 0, frameUrl: frameUrl || pageUrl, pageUrl });

function toBlob(value, type) {
  if (value instanceof Blob) return value;
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return new Blob([value], { type: type || "" });
  return null;
}

const noticeQueues = new Map();
function enqueueNotice(tabId, task) {
  const next = (noticeQueues.get(tabId) || Promise.resolve()).then(task);
  const tail = next.catch(() => {});
  noticeQueues.set(tabId, tail);
  tail.then(() => noticeQueues.get(tabId) === tail && noticeQueues.delete(tabId));
  return next;
}

const notify = (tabId, notice) =>
  enqueueNotice(tabId, async () => {
    if (tabId == null || tabId < 0) return;
    try {
      await exec({ tabId }, { files: ["src/content/banner.js"] });
      await exec({ tabId }, {
        func: (n) => { globalThis.SynthIDBanner.show(n); },
        args: [{ title: TEXT.title, actions: [], ...notice, owner: NOTICE_OWNER }],
      });
    } catch (e) { console.warn("SynthID Check:", notice.message, e); }
  });

const hideNotice = (tabId) =>
  enqueueNotice(tabId, () =>
    exec({ tabId }, {
      func: (owner) => {
        const b = globalThis.SynthIDBanner;
        if (Object.prototype.toString.call(b) === "[object Object]" && typeof b.hide === "function") b.hide(owner);
      },
      args: [NOTICE_OWNER],
    }).catch(() => {}),
  );

let menusBuild = Promise.resolve();
function createMenus() {
  menusBuild = menusBuild
    .then(() => menus.removeAll())
    .then(() => {
      menus.create({ id: "check-media", title: "Check with SynthID", contexts: MEDIA_CONTEXTS });
      menus.create({ id: "find-media", title: "Find media under the cursor and check with SynthID", contexts: ["page", "frame", "link"] });
    })
    .catch((e) => warn("creating menus failed", e));
  return menusBuild;
}

menus.onShown?.addListener((info) => {
  const hasMedia = (info.contexts || []).some((c) => MEDIA_CONTEXT_SET.has(c));
  menus.update("find-media", { visible: !hasMedia }).then(() => menus.refresh()).catch((e) => warn("updating the menu failed", e));
});

browser.runtime.onInstalled.addListener(() => { createMenus(); syncDropZone(true); injectDropZone(); injectContextTarget(); });
browser.runtime.onStartup.addListener(() => {
  createMenus();
  Pending.clear().catch((e) => warn("clearing pending files failed", e));
});

async function injectContextTarget() {
  const scripts = browser.runtime.getManifest().content_scripts || [];
  if (!scripts.some((cs) => (cs.js || []).includes(CONTEXT_TARGET_SCRIPT))) return;
  const tabs = await browser.tabs.query({}).catch((e) => (warn("listing tabs failed", e), []));
  await Promise.all(tabs.map((t) => exec({ tabId: t.id, allFrames: true }, { files: [CONTEXT_TARGET_SCRIPT] }).catch(() => {})));
}

menus.onClicked.addListener((info, tab) => {
  if (!tab || tab.id == null || tab.id < 0) return;
  if (info.menuItemId !== "check-media" && info.menuItemId !== "find-media") return;
  const access = requestSiteAccess();
  (info.menuItemId === "check-media" ? onCheckMedia : onFindMedia)(info, tab, access);
});

const clickCtx = (info, tab) => makeCtx(tab, info.frameId, info.frameUrl, info.pageUrl || tab.url);
const clickedMedia = (info) => ({ kind: info.mediaType || "image", url: info.srcUrl, isBlob: BLOB_RE.test(info.srcUrl), isMediaSource: false });

function onCheckMedia(info, tab, access) {
  if (!info.srcUrl || BLOB_RE.test(info.srcUrl)) onFindMedia(info, tab, access);
  else access.then(() => acquire(clickedMedia(info), clickCtx(info, tab)));
}

async function onFindMedia(info, tab, access = Promise.resolve(true)) {
  const ctx = clickCtx(info, tab);
  let media = null;
  try {
    await injectResolve(tab.id, ctx.frameId);
    media = resultOf(await exec(frame(tab.id, ctx.frameId), {
      func: (targetId) => {
        const canGet = typeof browser.menus?.getTargetElement === "function";
        const ct = globalThis.SynthIDContextTarget;
        const canTake = Object.prototype.toString.call(ct) === "[object Object]" && typeof ct.take === "function";
        if (!canGet && !canTake) return { noTarget: true };
        const el = canGet ? (targetId != null ? browser.menus.getTargetElement(targetId) : null) : ct.take();
        const m = el ? SynthIDResolve.fromElement(el) : null;
        return m ? { kind: m.kind, url: m.url, isBlob: m.isBlob, isMediaSource: m.isMediaSource } : null;
      },
      args: [info.targetElementId ?? null],
    }));
  } catch (e) { warn("couldn't inspect the page", e); }
  const noTarget = Boolean(media?.noTarget);
  if (noTarget) media = null;
  if (!media && info.srcUrl) media = clickedMedia(info);
  if (!media?.url) {
    if (!noTarget || !(await startPicker(tab.id))) notify(tab.id, { state: "info", message: TEXT.nothingFound });
    return;
  }
  await access;
  acquire(media, ctx);
}

async function startPicker(tabId) {
  if (typeof tabId !== "number") return false;
  try {
    await exec(frame(tabId, 0), { files: ["src/content/resolve.js", "src/content/picker.js"] });
    await exec(frame(tabId, 0), { func: () => SynthIDPicker.start() });
    return true;
  } catch (e) { warn("can't start the picker on this page", e); return false; }
}

browser.commands.onCommand.addListener(async (name, tab) => {
  if (name !== "start-picker") return;
  requestSiteAccess();
  const tabId = tab?.id ?? (await browser.tabs.query({ active: true, currentWindow: true }))[0]?.id;
  startPicker(tabId);
});

const DROP_ZONE_SCRIPT = {
  id: "drop-zone", matches: [ALL_SITES], excludeMatches: [SYNTHID_ORIGIN_PATTERN],
  js: ["src/content/resolve.js", "src/content/dropzone.js"], allFrames: true, runAt: "document_start",
};

let dropZoneSync = Promise.resolve();
function syncDropZone(refresh = false) {
  dropZoneSync = dropZoneSync
    .then(async () => {
      const { dropZone } = await getSettings(), ids = [DROP_ZONE_SCRIPT.id];
      const reg = (await browser.scripting.getRegisteredContentScripts({ ids })).length > 0;
      if (dropZone === false) { if (reg) await browser.scripting.unregisterContentScripts({ ids }); }
      else if (!reg) await browser.scripting.registerContentScripts([DROP_ZONE_SCRIPT]);
      else if (refresh) await browser.scripting.updateContentScripts([DROP_ZONE_SCRIPT]);
      return true;
    })
    .catch((e) => (warn("updating the drop zone failed", e), false));
  return dropZoneSync;
}

syncDropZone();
browser.storage.onChanged.addListener((c, area) => {
  if (area !== "sync" || !c || !("dropZone" in c)) return;
  syncDropZone();
  if (c.dropZone?.oldValue === false && c.dropZone.newValue !== false) injectDropZone();
});

// A registered script only runs in pages loaded after it can: tabs already open when the extension is
// installed or updated, the drop zone is turned back on, or access to all sites is granted get it here.
// The script ignores a second load. Pages that can't be scripted (or are discarded) get it on their next load.
const dropZoneOff = async () => (await getSettings()).dropZone === false;
async function injectDropZone() {
  if (!(await dropZoneSync) || (await dropZoneOff())) return;
  const isSynthid = (u) => String(u || "").startsWith(SYNTHID_URL);
  const tabs = (await browser.tabs.query({}).catch((e) => (warn("listing tabs failed", e), [])))
    .filter((t) => !t.discarded && !isSynthid(t.url) && !isSynthid(t.pendingUrl));
  const loaded = (await Promise.all(tabs.map((t) =>
    exec({ tabId: t.id, allFrames: true }, { files: DROP_ZONE_SCRIPT.js }).then(() => t.id, () => null)))).filter((id) => id != null);
  // Turned off while loading: a page that got it after the change never saw the change, so switch it off.
  if (!loaded.length || !(await dropZoneOff())) return;
  await Promise.all(loaded.map((tabId) =>
    exec({ tabId, allFrames: true }, {
      func: () => {
        const z = globalThis.SynthIDDropZone;
        if (Object.prototype.toString.call(z) === "[object Object]" && typeof z.disable === "function") z.disable();
      },
    }).catch(() => {})));
}

// Per-tab generation so an older overlapping check can't hide or overwrite a newer check's notice.
const acquireGens = new Map();
let acquireSeq = 0;

async function acquire(media, ctx) {
  const tabId = ctx.tab.id, gen = ++acquireSeq;
  acquireGens.set(tabId, gen);
  const current = () => acquireGens.get(tabId) === gen;
  let finished = false, working = false;
  const timer = setTimeout(() => {
    if (finished || !current()) return;
    working = true; notify(tabId, { state: "working", message: TEXT.working });
  }, WORKING_NOTICE_DELAY_MS);
  const preflight = Promise.all([hasPermission(SYNTHID_ORIGIN_PATTERN), getSettings()]);
  try {
    const file = validate(await getFile(media, ctx), media.url);
    await openSynthId(file, isHttp(media.url) ? media.url : ctx.frameUrl || ctx.tab.url || "", ctx.tab, preflight);
    finished = true;
    if (working && current()) hideNotice(tabId);
  } catch (e) {
    finished = true;
    if (!current()) warn("superseded check failed", e);
    else if (e instanceof Notice) notify(tabId, { state: e.state, message: e.message });
    else { console.error("SynthID Check:", e); notify(tabId, { state: "error", message: TEXT.fetchFailed("error") }); }
  } finally {
    clearTimeout(timer);
    if (current()) acquireGens.delete(tabId);
  }
}

async function getFile(media, ctx) {
  const { url } = media;
  if (media.isMediaSource) throw new Notice(TEXT.streaming, "warn");
  if (DATA_RE.test(url)) {
    let size;
    try { size = Media.dataUrlByteLength(url); } catch { throw new Notice(TEXT.badDataUrl); }
    if (size > Media.MAX_BYTES) throw tooLarge();
    try { const blob = Media.dataUrlToBlob(url); return { blob, type: blob.type, url }; }
    catch { throw new Notice(TEXT.badDataUrl); }
  }
  if (BLOB_RE.test(url)) return readBlobInFrame(media, ctx);
  if (!isHttp(url)) throw new Notice(TEXT.unsupportedUrl);

  const granted = siteAccess.all || (await hasPermission(ALL_SITES));
  const frameId = sameOrigin(url, ctx.frameUrl) ? ctx.frameId : ctx.pageUrl && sameOrigin(url, ctx.pageUrl) ? 0 : null;
  const fromPage = () => frameId === null ? Promise.resolve(null) : fetchInFrame(url, ctx, frameId).catch((e) => {
    if (e instanceof Notice) throw e;
    warn("in-page fetch unavailable", e); return null;
  });
  // Firefox private windows share the normal background: try the private page first, else fetch without cookies/cache.
  const isolate = Boolean(ctx.tab.incognito) && !BYTES_FROM_PAGES;
  if (isolate) { const res = await fromPage(); if (res) return res; }
  if (granted) {
    try { return await fetchInBackground(url, isolate ? { credentials: "omit", cache: "no-store" } : undefined); }
    catch (e) { if (!(e instanceof NetworkError)) throw e; warn("background fetch failed, trying the fallback", e); }
  }
  if (!isolate) { const res = await fromPage(); if (res) return res; }
  throw granted ? new Notice(TEXT.fetchFailed("network error")) : new Notice(TEXT.siteAccess, "warn");
}

async function fetchInBackground(url, init = { credentials: "include", cache: "force-cache" }) {
  const controller = new AbortController(), abortTooLarge = () => (controller.abort(), tooLarge());
  let res;
  try { res = await fetch(url, { ...init, signal: controller.signal }); }
  catch { throw new NetworkError("fetch failed"); }
  if (!res.ok) throw new Notice(TEXT.fetchFailed(res.status));
  if (Number(res.headers.get("content-length")) > Media.MAX_BYTES) throw abortTooLarge();
  const type = res.headers.get("content-type") || "";
  let blob;
  if (!res.body) {
    blob = await res.blob();
  } else {
    const reader = res.body.getReader(), chunks = [];
    let total = 0;
    try {
      for (let r = await reader.read(); !r.done; r = await reader.read()) {
        if ((total += r.value.byteLength) > Media.MAX_BYTES) throw abortTooLarge();
        chunks.push(r.value);
      }
    } catch (e) { throw e instanceof Notice ? e : new NetworkError("body read failed"); }
    blob = new Blob(chunks, { type });
  }
  return { blob, type: blob.type || type, url: res.url || url };
}

async function fetchInFrame(url, ctx, frameId = ctx.frameId) {
  const out = resultOf(await exec(frame(ctx.tab.id, frameId), {
    func: async (u, max, bytes) => {
      try {
        const r = await fetch(u, { credentials: "include", cache: "force-cache" });
        if (!r.ok) return { ok: false, status: r.status };
        if (Number(r.headers.get("content-length")) > max) return { ok: false, tooLarge: true };
        let blob;
        if (r.body) {
          const reader = r.body.getReader(), chunks = [];
          let total = 0;
          for (let x = await reader.read(); !x.done; x = await reader.read()) {
            if ((total += x.value.byteLength) > max) { reader.cancel().catch(() => {}); return { ok: false, tooLarge: true }; }
            chunks.push(x.value);
          }
          blob = new Blob(chunks, { type: r.headers.get("content-type") || "" });
        } else blob = await r.blob();
        return { ok: true, blob: bytes ? await blob.arrayBuffer() : blob, type: blob.type, url: r.url };
      } catch { return { ok: false, status: "network error" }; }
    },
    args: [url, Media.MAX_BYTES, BYTES_FROM_PAGES],
  }));
  if (!out) return null;
  if (out.tooLarge) throw tooLarge();
  if (!out.ok) throw new Notice(TEXT.fetchFailed(out.status));
  const blob = toBlob(out.blob, out.type);
  return blob && { blob, type: out.type || blob.type, url: out.url || url };
}

async function readBlobInFrame(media, ctx) {
  let out = null;
  try {
    await injectResolve(ctx.tab.id, ctx.frameId);
    out = resultOf(await exec(frame(ctx.tab.id, ctx.frameId), {
      func: async (u, bytes) => {
        const r = await SynthIDResolve.readBlobUrl(u);
        return bytes && r?.ok ? { ...r, blob: await r.blob.arrayBuffer() } : r;
      },
      args: [media.url, BYTES_FROM_PAGES],
    }));
  } catch (e) { warn("readBlobUrl failed", e); }
  if (out && !out.ok && out.error === "too large") throw tooLarge();
  const blob = out?.ok ? toBlob(out.blob, out.type) : null;
  if (blob) return { blob, type: out.type || blob.type, url: media.url };
  const isAV = media.kind === "video" || media.kind === "audio";
  throw new Notice(isAV ? TEXT.streaming : TEXT.blobFailed, isAV ? "warn" : "error");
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
  if (file.blob.size > Media.MAX_BYTES) throw tooLarge();
  if (file.blob.size === 0) throw new Notice(TEXT.empty);
  if (!Media.extensionForMime(type)) {
    const dot = name.lastIndexOf(".");
    type = Media.mimeForExtension(dot > 0 ? name.slice(dot + 1) : "") || type;
    name = Media.fileNameFor(nameUrl, type);
  }
  const blob = file.blob.type === type ? file.blob : new Blob([file.blob], { type });
  return { blob, type, name };
}

let openInFlight = Promise.resolve();
const openingTabs = new Set(), closedWhileOpening = new Set();
const tabExists = (tabId) => safely(async () => Boolean(await browser.tabs.get(tabId)), false);

async function createTabNear(sourceTab, props) {
  const { windowId } = sourceTab;
  try { return await browser.tabs.create({ ...props, windowId, index: sourceTab.index + 1, openerTabId: sourceTab.id }); }
  catch (e) { warn("opening next to the source tab failed", e); return browser.tabs.create({ ...props, windowId }); }
}

function openSynthId(file, sourceUrl, sourceTab, preflight) {
  let markTabReady;
  const tabReady = new Promise((r) => { markTabReady = r; });
  const run = (async () => {
    const [hasAccess, settings] = await (preflight || Promise.all([hasPermission(SYNTHID_ORIGIN_PATTERN), getSettings()]));
    if (!hasAccess) throw new Notice(TEXT.synthidAccess, "warn");
    const tab = await createTabNear(sourceTab, { url: SYNTHID_URL, active: settings.openInForeground !== false });
    openingTabs.add(tab.id);
    try {
      const { blob, name, type } = file;
      const putOp = Pending.put(
        { tabId: tab.id, blob, name, type, sourceUrl, createdAt: Date.now(), autoAttach: true, attachedAt: null, signInSeen: false },
        Boolean(sourceTab.incognito || tab.incognito),
      );
      markTabReady();
      await putOp;
    } finally { openingTabs.delete(tab.id); }
    if (closedWhileOpening.delete(tab.id) || !(await tabExists(tab.id))) await Pending.remove(tab.id).catch(() => {});
  })();
  openInFlight = Promise.all([openInFlight, Promise.race([tabReady, run.catch(() => {})])]).then(() => {});
  return run;
}

const isFromSynthId = (s) => s.tab && typeof s.url === "string" && s.url.startsWith(SYNTHID_URL);
const isFromPopup = (s) => typeof s.url === "string" && s.url.startsWith(browser.runtime.getURL(POPUP_PAGE));
const senderCtx = (s) => makeCtx(s.tab, s.frameId, s.url, s.tab.url);
const guarded = (allowed, refused, fn) => (msg, sender) =>
  !allowed(sender) ? Promise.resolve({ ...refused }) : fn(msg, sender).catch((e) => (warn(`${msg.type} failed`, e), { ...refused }));

const MESSAGES = {
  "synthid:getPending": guarded(isFromSynthId, { found: false }, async (_, s) => {
    await openInFlight;
    const rec = await Pending.get(s.tab.id);
    if (!rec) return { found: false };
    const { blob, name, type, sourceUrl, autoAttach, signInSeen } = rec;
    return { found: true, blob, name, type, sourceUrl, autoAttach, signInSeen };
  }),
  "synthid:attached": guarded(isFromSynthId, { ok: false }, async (msg, s) => {
    const signInRequired = msg.signInRequired === true;
    await Pending.update(s.tab.id, (rec) => ({
      attachedAt: Date.now(), signInSeen: Boolean(rec.signInSeen || signInRequired), autoAttach: signInRequired,
    }));
    return { ok: true };
  }),
  "synthid:clear": guarded(isFromSynthId, { ok: false }, (_, s) => Pending.remove(s.tab.id).then(() => ({ ok: true }))),
  "synthid:picked": (msg, s) => {
    if (!s.tab) return;
    if (msg.media?.url) acquire(msg.media, senderCtx(s));
    else notify(s.tab.id, { state: "info", message: TEXT.nothingFound });
  },
  "synthid:dropped": (msg, s) => {
    if (s.tab && typeof msg.media?.url === "string" && msg.media.url) acquire(msg.media, senderCtx(s));
  },
  "synthid:syncDropZone": guarded(isFromPopup, { ok: false }, () => syncDropZone().then((ok) => ({ ok }))),
  "synthid:startPicker": guarded(isFromPopup, { ok: false }, (msg) => startPicker(msg.tabId).then((ok) => ({ ok }))),
};

browser.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || typeof msg.type !== "string" || sender.id !== browser.runtime.id) return undefined;
  return Object.hasOwn(MESSAGES, msg.type) ? MESSAGES[msg.type](msg, sender) : undefined;
});

browser.tabs.onRemoved.addListener((tabId) => {
  noticeQueues.delete(tabId);
  acquireGens.delete(tabId);
  if (openingTabs.has(tabId)) closedWhileOpening.add(tabId);
  Pending.remove(tabId).catch(() => {});
});

Pending.purgeExpired().catch((e) => warn("purge failed", e));
