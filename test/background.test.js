"use strict";

// Integration tests for the background event page: the manifest's background scripts run in one vm
// context (a shared global, like Firefox's event page) against a mock `browser` and a fake IndexedDB.
const { test } = require("node:test");
const strictAssert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { IDBFactory, IDBKeyRange } = require("fake-indexeddb");

// vm-realm objects have a foreign Object.prototype that strict deep equality would flag: compare JSON shapes.
const assert = Object.assign((...args) => strictAssert(...args), strictAssert, {
  deepEqual: (value, expected, msg) => strictAssert.deepEqual(JSON.parse(JSON.stringify(value ?? null)), expected, msg),
});

const ROOT = path.join(__dirname, "..");
const MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
const CHROME_MANIFEST = require("../scripts/build-chrome.js").chromeManifest();
const EXT_ID = "@synthid-check";
const EXT_BASE = "moz-extension://test-uuid/";
const POPUP_URL = EXT_BASE + "src/popup/popup.html";
const SYNTHID_URL = "https://synthid.com/";
const ALL_URLS = "<all_urls>";
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8, 250, 251]);
const dataUrl = (bytes) => "data:image/png;base64," + Buffer.from(bytes).toString("base64");
const CDN_PNG = "https://cdn.example.com/img/cat.png";
const SAME_ORIGIN_PNG = "https://example.com/a.png";
const PAGE_URL = "https://example.com/page";
const PICKER_JS = "src/content/picker.js";
const NOTHING_FOUND = "No image, video or audio found here.";
const SETTINGS_HINT = "Turn it back on in its settings: click the SynthID Check button in the toolbar, then Settings.";
const REVOKED = { allSites: false }; // Firefox lets users remove <all_urls> after install
const DECLINED = { allSites: false, requestResult: false };
const DROP_ZONE_OFF = { syncStorage: { dropZone: false } };
const SYNTHID_TAB = { url: SYNTHID_URL, active: true, windowId: 3, index: 3, openerTabId: 5 };
const DROP_ZONE_DEFINITION = { id: "drop-zone", matches: [ALL_URLS], excludeMatches: ["https://synthid.com/*"],
  js: ["src/content/resolve.js", "src/content/dropzone.js"], allFrames: true, runAt: "document_start" };

// ---- Mock browser ----
const tick = () => new Promise((resolve) => setImmediate(resolve));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function ticks(n) {
  for (let i = 0; i < n; i++) await tick();
}
async function waitFor(predicate, what, timeoutMs = 3000) {
  for (const start = Date.now(); ; await tick()) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - start > timeoutMs) assert.fail(`Timed out waiting for ${what}`);
  }
}
// fire() calls every listener synchronously, like the browser does.
function makeEvent() {
  const listeners = [];
  return { listeners, addListener: (fn) => listeners.push(fn), fire: (...args) => listeners.map((l) => l(...args)) };
}
const EVENTS = ["menusOnClicked", "menusOnShown", "onInstalled", "onStartup", "onMessage", "commandsOnCommand",
  "permissionsOnAdded", "permissionsOnRemoved", "tabsOnRemoved", "storageOnChanged"];

function makeEnv(opts = {}) {
  const calls = { menusRemoveAll: 0, menusRefresh: 0, menusCreate: [], menusDuplicate: [], menusUpdate: [],
    permissionsRequest: [], executeScript: [], tabsCreate: [], fetch: [], consoleWarn: [], consoleError: [] };
  const granted = new Set();
  if (opts.allSites !== false) granted.add(ALL_URLS);
  if (opts.synthidGranted !== false) granted.add("https://synthid.com/*");
  const ev = Object.fromEntries(EVENTS.map((name) => [name, makeEvent()]));
  const scripts = new Map(); // scripting.registerContentScripts registry: id -> definition
  // requestResult: what permissions.request resolves to. createDelay(n) / registryDelay(): optional delays of
  // tabs.create (after the tab exists) and getRegisteredContentScripts. The handlers script executeScript and fetch.
  const env = {
    calls, granted, events: ev, registeredScripts: scripts, scriptingLog: [], getAllPromises: [], createdTabs: [],
    menuIds: new Set(), tabs: new Map(), nextTabId: 100, syncStorage: { ...opts.syncStorage },
    requestResult: opts.requestResult ?? true, inListener: false, createDelay: null, registryDelay: null,
    indexedDB: new IDBFactory(), scriptHandler: () => [{ result: undefined }],
    fetchHandler: () => Promise.reject(new TypeError("NetworkError: no fetch scripted")),
  };
  env.settle = () => Promise.all(env.getAllPromises).then(tick);
  env.addTab = (tab) => {
    const full = { id: 1, windowId: 1, index: 0, url: PAGE_URL, incognito: false, active: true, ...tab };
    return env.tabs.set(full.id, full).get(full.id);
  };
  // Like the user toggling site access in about:addons: the browser fires the event.
  env.grant = (p) => (granted.add(p), ev.permissionsOnAdded.fire({ origins: [p] }), env.settle());
  env.revoke = (p) => (granted.delete(p), ev.permissionsOnRemoved.fire({ origins: [p] }), env.settle());

  const logged = (op, fn) => async (arg) => (env.scriptingLog.push(op), fn(arg));
  const expectScript = (id, exists, problem = exists ? "does not exist" : "is already registered") => {
    if (scripts.has(id) !== exists) throw new Error(`Content script with id "${id}" ${problem}`);
  };
  const browser = {
    runtime: {
      id: EXT_ID, getURL: (p) => EXT_BASE + p, onInstalled: ev.onInstalled, onStartup: ev.onStartup,
      onMessage: ev.onMessage, getManifest: () => structuredClone(opts.chrome ? CHROME_MANIFEST : MANIFEST),
      openOptionsPage: async () => void (calls.openOptionsPage = (calls.openOptionsPage || 0) + 1),
    },
    menus: {
      removeAll: async () => void (calls.menusRemoveAll++, env.menuIds.clear()),
      create: (props) => {
        if (env.menuIds.has(props.id)) calls.menusDuplicate.push(props.id); // runtime.lastError in Firefox
        calls.menusCreate.push(props);
        env.menuIds.add(props.id);
        return props.id;
      },
      update: async (id, props) => void calls.menusUpdate.push({ id, props }),
      refresh: async () => void calls.menusRefresh++,
      onClicked: ev.menusOnClicked, onShown: ev.menusOnShown,
    },
    commands: { onCommand: ev.commandsOnCommand },
    permissions: {
      request: (perms) => {
        calls.permissionsRequest.push({ perms, synchronous: env.inListener });
        if (env.requestResult) for (const o of perms.origins || []) granted.add(o);
        return Promise.resolve(env.requestResult);
      },
      contains: async (perms) => (perms.origins || []).every((o) => granted.has(ALL_URLS) || granted.has(o)),
      getAll: () => {
        env.getAllPromises.push(Promise.resolve({ permissions: [], origins: [...granted] }));
        return env.getAllPromises.at(-1);
      },
      onAdded: ev.permissionsOnAdded, onRemoved: ev.permissionsOnRemoved,
    },
    scripting: {
      getRegisteredContentScripts: logged("get", async (filter = {}) => {
        const found = [...scripts.values()].filter((s) => !filter.ids || filter.ids.includes(s.id));
        if (env.registryDelay) await env.registryDelay();
        return structuredClone(found);
      }),
      registerContentScripts: logged("register", (list) => {
        list.forEach((s) => expectScript(s.id, false));
        list.forEach((s) => scripts.set(s.id, structuredClone(s)));
      }),
      unregisterContentScripts: logged("unregister", (filter = {}) => {
        for (const id of filter.ids || [...scripts.keys()]) {
          expectScript(id, true);
          scripts.delete(id);
        }
      }),
      updateContentScripts: logged("update", (list) => {
        list.forEach((s) => expectScript(s.id, true));
        list.forEach((s) => scripts.set(s.id, { ...scripts.get(s.id), ...structuredClone(s) }));
      }),
      executeScript: async (details) => (calls.executeScript.push(details), env.scriptHandler(details)),
    },
    tabs: {
      query: async (q = {}) => [...env.tabs.values()].filter((t) => !q.active || t.active).slice(q.active ? -1 : 0),
      create: async (props) => {
        calls.tabsCreate.push(props);
        if (opts.failOpenerTabId && props.openerTabId !== undefined) {
          throw new Error("Invalid tab ID: openerTabId in another window");
        }
        const incognito = Boolean(env.tabs.get(props.openerTabId)?.incognito);
        const { windowId = 1, index = 0, url, active } = props;
        const tab = env.addTab({ id: env.nextTabId++, windowId, index, url, active: active !== false, incognito });
        env.createdTabs.push(tab);
        if (env.createDelay) await env.createDelay(calls.tabsCreate.length);
        return tab;
      },
      get: async (id) => env.tabs.get(id) || Promise.reject(new Error(`Invalid tab ID: ${id}`)),
      onRemoved: ev.tabsOnRemoved,
    },
    storage: { sync: { get: async (keys) => ({ ...keys, ...env.syncStorage }) }, onChanged: ev.storageOnChanged },
  };
  if (opts.chrome) {
    // Chrome has the same API under the name contextMenus, and no onShown.
    browser.contextMenus = browser.menus;
    delete browser.menus;
    delete browser.contextMenus.onShown;
  }
  env.browser = browser;
  env.send = async (msg, sender) => ev.onMessage.fire(msg, sender)[0];
  env.synthidSender = (tabId, url = SYNTHID_URL) => ({ id: EXT_ID, url, tab: { id: tabId } });
  env.synthidTabs = () => env.createdTabs.filter((t) => t.url === SYNTHID_URL);
  // Fires a user-action event while flagging that we are inside the listener call.
  const userAction = (event) => (...args) => {
    env.inListener = true;
    event.fire(...args);
    env.inListener = false;
  };
  env.click = userAction(ev.menusOnClicked);
  env.command = userAction(ev.commandsOnCommand);

  const log = (list) => (...args) => list.push(args);
  env.context = vm.createContext({
    browser, indexedDB: env.indexedDB, crypto: globalThis.crypto,
    fetch: (url, init) => (calls.fetch.push({ url, init }), env.fetchHandler(url, init)),
    console: { log() {}, info() {}, debug() {}, warn: log(calls.consoleWarn), error: log(calls.consoleError) },
    ...{ Blob, Response, AbortController, URL, URLSearchParams, TextEncoder, TextDecoder, atob, btoa },
    ...{ structuredClone, setTimeout, clearTimeout, IDBKeyRange },
    ...(opts.chrome && { location: { protocol: "chrome-extension:" } }),
  });
  return env;
}

// Runs the manifest's background scripts in the env's context, in order.
function runBackground(env) {
  for (const file of MANIFEST.background.scripts.map((rel) => path.join(ROOT, rel))) {
    new vm.Script(fs.readFileSync(file, "utf8"), { filename: file }).runInContext(env.context);
  }
  return env;
}
async function loadBackground(opts) {
  const env = runBackground(makeEnv(opts));
  await env.settle(); // let the startup permissions.getAll() refresh warm the access cache
  return env;
}
// Loads the background plus the usual source tab (env.source), installs the scripted fetch / executeScript,
// awaits opts.setup(env), fires the trigger (a menu click or a synthid:picked message), then optionally
// waits for its outcome: a new tab (env.created), a synthid.com tab (env.synthid) or a notice (env.notice).
async function run(opts = {}) {
  const env = await loadBackground(opts);
  env.source = env.addTab(sourceTab(opts.tab));
  if (opts.fetch) env.fetchHandler = opts.fetch;
  if (opts.script) env.scriptHandler = opts.script;
  await opts.setup?.(env);
  if (opts.click) env.click(opts.click, env.source);
  if ("pick" in opts) await pick(env, env.source, opts.pick);
  if (opts.wait === "created") env.created = await waitCreated(env);
  if (opts.wait === "synthid") env.synthid = await waitSynthid(env);
  if (opts.wait === "notice") await waitNotice(env);
  await ticks(opts.ticks || 0);
  return env;
}
// A test that run()s `opts`, check()s `expected`, then runs any extra checks.
const scenario = (title, opts, expected, extra) => test(title, async () => {
  const env = await run(opts);
  await check(env, expected);
  await extra?.(env);
});

// ---- Helpers ----
const pngResponse = (bytes = PNG, type = "image/png", headers = {}) =>
  new Response(bytes, { status: 200, headers: { "content-type": type, ...headers } });
const servePng = async () => pngResponse();
const rejects = (message) => Promise.reject(new Error(message));
const bytesOf = async (blob) => Array.from(new Uint8Array(await blob.arrayBuffer()));
const sourceTab = (extra) => ({ id: 5, windowId: 3, index: 2, url: PAGE_URL, incognito: false, ...extra });
const cdnMedia = () => ({ kind: "image", url: CDN_PNG, isBlob: false, isMediaSource: false });
const blobMedia = (url) => ({ kind: "image", url, isBlob: true, isMediaSource: false });
const imageClick = (srcUrl, extra) =>
  ({ menuItemId: "check-media", srcUrl, pageUrl: PAGE_URL, frameId: 0, mediaType: "image", ...extra });
const cdnClick = () => imageClick(CDN_PNG);
const findClick = (targetElementId, extra) =>
  ({ menuItemId: "find-media", pageUrl: PAGE_URL, frameId: 0, ...(targetElementId && { targetElementId }), ...extra });
const pageSender = (tab, extra) => ({ id: EXT_ID, url: PAGE_URL, tab, frameId: 0, ...extra });
const fromPopup = (env, msg, url = POPUP_URL) => env.send(msg, { id: EXT_ID, url });
const pick = (env, tab, media) => env.send({ type: "synthid:picked", media }, pageSender(tab));
const drop = (env, media, sender) => env.send({ type: "synthid:dropped", media }, sender);
const getPending = (env, tabId) => env.send({ type: "synthid:getPending" }, env.synthidSender(tabId));
const pendingOf = (env, tab) => getPending(env, tab.id);
const attach = (env, signInRequired, sender) => env.send({ type: "synthid:attached", signInRequired }, sender);
const clear = (env, sender) => env.send({ type: "synthid:clear" }, sender);
const funcCall = (env) => env.calls.executeScript.find((d) => d.func);
const injected = (env, file) => env.calls.executeScript.find((d) => (d.files || []).includes(file));
const injections = (env, file) => env.calls.executeScript.filter((d) => (d.files || []).includes(file));
const logCount = (env, op) => env.scriptingLog.filter((x) => x === op).length;
const changesLog = (env) => env.scriptingLog.filter((x) => x !== "get");
const installed = (env, reason = "install") => (env.events.onInstalled.fire({ reason }), waitMenus(env));

// What the injected in-page fetch / blob read reports.
const pageBlob = (extra) => ({ ok: true, blob: new Blob([PNG], { type: "image/png" }), type: "image/png", ...extra });
const inPageFetch = (url = SAME_ORIGIN_PNG) => (d) => (d.func ? [{ result: pageBlob({ url }) }] : [{}]);
const sameOriginCheck = () => ({ script: inPageFetch(), click: imageClick(SAME_ORIGIN_PNG) });
const blobRead = () => (d) => (d.files ? [{}] : [{ result: pageBlob() }]);
// Chrome delivers an ArrayBuffer of the worker's own realm, since executeScript can't return a Blob.
const realmBlob = (env) =>
  ({ ok: true, blob: new (vm.runInContext("Uint8Array", env.context))(PNG).buffer, type: "image/png" });
// find-media's injected script reports `media`.
const findMediaScript = (media) => (d) => [{ result: d.func ? media : undefined }];
const findCdn = () => ({ fetch: servePng, script: findMediaScript(cdnMedia()) });

const waitMenus = (env) => waitFor(() => env.calls.menusCreate.length === 2, "two menus.create calls");
const waitPicker = (env, what = "picker injection") => waitFor(() => env.calls.executeScript.length === 2, what);
const waitRegistered = (env, size = 1, what = "registration") =>
  waitFor(() => env.registeredScripts.size === size, what);
async function waitCreated(env, n = 1) {
  await waitFor(() => env.createdTabs.length === n, "synthid tab");
  return env.createdTabs[n - 1];
}
async function waitSynthid(env, n = 1) {
  await waitFor(() => env.synthidTabs().length === n, "synthid tab");
  return env.synthidTabs()[n - 1];
}
const bannerCalls = (env, tabId = 5) =>
  env.calls.executeScript.filter((d) => d.target.tabId === tabId && d.func && typeof d.args?.[0]?.message === "string");
// Waits for the single notice in the source tab; returns (and keeps as env.notice) what it showed.
async function waitNotice(env, what = "notice", timeoutMs) {
  await waitFor(() => bannerCalls(env).length === 1, what, timeoutMs);
  return (env.notice = bannerCalls(env)[0].args[0]);
}

// Checks each expected property (matched for RegExps, deeply for objects), naming it on failure.
function assertProps(obj, expected) {
  for (const [key, value] of Object.entries(expected)) {
    if (value instanceof RegExp) assert.match(obj[key], value, key);
    else (value && typeof value === "object" ? assert.deepEqual : assert.equal)(obj[key], value, key);
  }
}
// Checks counts (env.calls.* and the derived ones below) and, by key: the fetched URLs, the tabs.create calls
// (all, or just their URLs), the first injected function, the notice, the access request and the pending PNG.
const COUNTS = { banners: (env) => bannerCalls(env).length, synthidTabs: (env) => env.synthidTabs().length,
  createdTabs: (env) => env.createdTabs.length, registered: (env) => env.registeredScripts.size,
  registers: (env) => logCount(env, "register") };
async function check(env, expected) {
  for (const [key, value] of Object.entries(expected)) {
    if (key === "fetched") assert.deepEqual(env.calls.fetch.map((f) => f.url), value, key);
    else if (key === "opened") assert.deepEqual(env.calls.tabsCreate.map((t) => t.url), value, key);
    else if (key === "tabs") assert.deepEqual(env.calls.tabsCreate, value, key);
    else if (key === "func") assertProps(funcCall(env), value);
    else if (key === "notice") assertProps(env.notice, value);
    else if (key === "accessRequested") assertAccessRequested(env);
    else if (key === "png") await assertPng(await pendingOf(env, env.created ?? env.synthid), value);
    else assert.equal(COUNTS[key] ? COUNTS[key](env) : env.calls[key].length, value, key);
  }
}
async function assertPng(reply, props = {}, bytes = PNG) {
  assertProps(reply, { found: true, ...props });
  assert.deepEqual(await bytesOf(reply.blob), Array.from(bytes));
}
// permissions.request for all sites was made once, synchronously inside the listener.
function assertAccessRequested(env) {
  assert.equal(env.calls.permissionsRequest.length, 1, "permissions.request must be called before any await");
  assertProps(env.calls.permissionsRequest[0], { synchronous: true, perms: { origins: [ALL_URLS] } });
}
const accessNotice = (what) =>
  ({ state: "warn", message: `SynthID Check needs access to ${what}. ${SETTINGS_HINT}`, actions: [] });

const settled = (request, done = "onsuccess") => new Promise((resolve, reject) => {
  request[done] = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});
// Runs fn(store) in one transaction on the extension's database; resolves with fn's request result, if any.
async function withStore(env, mode, fn) {
  const open = env.indexedDB.open("synthid-check", 1);
  open.onupgradeneeded = () => open.result.createObjectStore("pending", { keyPath: "tabId" });
  const db = await settled(open);
  const tx = db.transaction("pending", mode);
  const request = fn(tx.objectStore("pending"));
  await settled(tx, "oncomplete").finally(() => db.close());
  return request?.result;
}
const diskRecords = (env) => withStore(env, "readonly", (store) => store.getAll());

// Runs a data: URL check so a pending record exists; returns the synthid.com tab.
async function seedPending(env, tabExtra) {
  env.click(imageClick(dataUrl(PNG)), env.addTab(sourceTab(tabExtra)));
  return waitSynthid(env);
}
// A test that starts with a pending record from seedPending(): fn gets { env, id, sender } for its synthid.com tab.
const seededTest = (title, fn, tabExtra) => test(title, async () => {
  const env = await loadBackground();
  const { id } = await seedPending(env, tabExtra);
  await fn({ env, id, sender: env.synthidSender(id) });
});

// ---- 1. Menus ----
test("onInstalled creates the two menu items with the contract ids and contexts", async () => {
  const env = await loadBackground();
  assert.equal(env.events.onInstalled.listeners.length, 1);
  await installed(env);
  assert.equal(env.calls.menusRemoveAll, 1);
  assert.deepEqual(env.calls.menusCreate, [
    { id: "check-media", title: "Check with SynthID", contexts: ["image", "video", "audio"] },
    { id: "find-media", title: "Find media under the cursor and check with SynthID", contexts: ["page", "frame", "link"] },
  ]);
});
test("the fallback item is hidden when the menu is on media, even media inside a link or frame", async () => {
  const env = await loadBackground();
  const cases = [[["image", "link"], false], [["video", "frame"], false], [["audio"], false], [["link"], true],
    [["frame"], true], [["page"], true]]; // [contexts, visible]; Google Images puts a thumbnail inside a link
  for (const [i, [contexts, visible]] of cases.entries()) {
    env.events.menusOnShown.fire({ contexts, menuIds: [] }, sourceTab());
    await waitFor(() => env.calls.menusRefresh === i + 1, `refresh after ${contexts}`);
    assert.deepEqual(env.calls.menusUpdate[i], { id: "find-media", props: { visible } }, contexts.join());
  }
});
test("Chrome: menus are created and clicks handled through contextMenus", async () => {
  const env = await loadBackground({ chrome: true });
  await installed(env);
  assert.deepEqual(env.calls.menusCreate.map((m) => m.id), ["check-media", "find-media"]);
  assert.equal(env.events.menusOnClicked.listeners.length, 1);
  env.fetchHandler = servePng;
  env.click(cdnClick(), env.addTab(sourceTab()));
  await waitFor(() => env.calls.tabsCreate.length === 1, "tabs.create");
  await check(env, { fetched: [CDN_PNG] });
});

// ---- 2. Default install: access to all websites is granted, no prompts ----
test("default install: a cross-origin image is fetched in the background without any permission request", async () => {
  const env = await run({ fetch: servePng, click: cdnClick(), wait: "created" });
  const reply = await pendingOf(env, env.created); // racing like a fast-loading tab, before the record is written
  await check(env, { permissionsRequest: 0, consoleError: 0, tabs: [SYNTHID_TAB] });
  assert.deepEqual(env.calls.fetch.map((f) => [f.url, f.init.credentials]), [[CDN_PNG, "include"]]);
  const props = { name: "cat.png", type: "image/png", sourceUrl: CDN_PNG, autoAttach: true, signInSeen: false };
  await assertPng(reply, props);
  assert.deepEqual((await diskRecords(env)).map((r) => r.tabId), [env.created.id]);
});
scenario("openInForeground=false opens synthid.com in the background",
  { syncStorage: { openInForeground: false }, fetch: servePng, click: cdnClick(), wait: "created" },
  { tabs: [{ ...SYNTHID_TAB, active: false }] });
scenario("default install: find-media with a cross-origin result fetches in the background, no request",
  { ...findCdn(), click: findClick(42), wait: "synthid" },
  { permissionsRequest: 0, fetched: [CDN_PNG], tabs: [SYNTHID_TAB], png: { sourceUrl: CDN_PNG },
    func: { target: { tabId: 5, frameIds: [0] }, args: [42] } }); // run in the clicked frame, on the target
for (const [name, extra] of [
  ["check-media without srcUrl", { mediaType: "image" }],
  ["check-media with a blob: srcUrl", { srcUrl: "blob:https://example.com/xyz" }],
]) {
  scenario(`${name} falls back to finding the media, with no grant page`,
    { ...findCdn(), click: findClick(42, { menuItemId: "check-media", ...extra }), wait: "synthid" },
    { permissionsRequest: 0, opened: [SYNTHID_URL], fetched: [CDN_PNG] });
}

// ---- 3. Site access revoked ----
test("access revoked: check-media requests <all_urls> synchronously inside the click, then proceeds when granted", async () => {
  const env = await run({ ...REVOKED, fetch: servePng });
  env.click(cdnClick(), env.source);
  assertAccessRequested(env); // straight after the listener returned, with no microtask having run yet
  assert.equal(env.calls.fetch.length, 0, "no fetch before the grant resolves");
  env.created = await waitCreated(env);
  await check(env, { png: {}, permissionsRequest: 1, tabsCreate: 1, fetched: [CDN_PNG] });
});
// The request's `synchronous` flag shows it was made inside the click listener.
scenario("access revoked: find-media also requests <all_urls> synchronously, then proceeds when granted",
  { ...REVOKED, ...findCdn(), click: findClick(42), wait: "synthid" },
  { accessRequested: true, tabsCreate: 1, fetched: [CDN_PNG] });
scenario("access revoked and declined: a cross-origin image gets the access notice, no tab and no grant page",
  { ...DECLINED, click: cdnClick(), wait: "notice" }, // and no second request outside the click
  { accessRequested: true, notice: accessNotice("websites to download this file"), fetch: 0, tabsCreate: 0 });
scenario("access revoked and declined: a same-origin image is still fetched inside the page (activeTab)",
  { ...DECLINED, fetch: servePng, ...sameOriginCheck(), wait: "created" },
  { fetch: 0, opened: [SYNTHID_URL], banners: 0,
    png: { name: "a.png" }, func: { target: { tabId: 5, frameIds: [0] } } },
  (env) => assert.equal(funcCall(env).args[0], SAME_ORIGIN_PNG));
scenario("access revoked and declined: an image in a same-origin top page but a cross-origin frame is fetched in the top frame",
  { ...DECLINED, script: inPageFetch(), wait: "created",
    click: imageClick(SAME_ORIGIN_PNG, { frameId: 7, frameUrl: "https://ads.example.net/frame" }) },
  { func: { target: { tabId: 5, frameIds: [0] } } });
scenario("access revoked and declined: picking cross-origin media gets the access notice and requests nothing",
  { ...DECLINED, pick: cdnMedia(), wait: "notice" }, // picking is not a user-action handler
  { notice: { message: /needs access to websites to download this file/ }, permissionsRequest: 0, tabsCreate: 0,
    fetch: 0 });
// Granted without the extension seeing the event (e.g. the event page was asleep).
scenario("access granted via the browser mid-session: picked media is fetched, found through contains() even if the cache missed it",
  { ...REVOKED, fetch: servePng, setup: (env) => env.granted.add(ALL_URLS), pick: cdnMedia(), wait: "synthid" },
  { permissionsRequest: 0, fetch: 1 });
scenario("permissions.onRemoved for <all_urls> updates the cache: the next click requests access",
  { fetch: servePng, setup: (env) => env.revoke(ALL_URLS), click: cdnClick(), wait: "created" },
  { accessRequested: true });
scenario("permissions.onAdded for <all_urls> updates the cache: a later click skips the request",
  { ...REVOKED, fetch: servePng, setup: (env) => env.grant(ALL_URLS), click: cdnClick(), wait: "created" },
  { permissionsRequest: 0 });
scenario("removing an unrelated permission leaves the cache alone", {
  fetch: servePng, click: cdnClick(), wait: "created",
  setup: (env) => (env.granted.add("https://cdn.example.com/*"), env.revoke("https://cdn.example.com/*")),
}, { permissionsRequest: 0 });

// ---- 4. data: URLs and rejected files ----
scenario("a data: URL image is decoded locally without fetch or permission request",
  { click: imageClick(dataUrl(PNG)), wait: "created" },
  { fetch: 0, permissionsRequest: 0, png: { type: "image/png", name: "synthid-check.png", sourceUrl: PAGE_URL } });
scenario("a malformed data: URL shows a notice",
  { click: imageClick("data:image/png;base64,@@@not-base64@@@"), wait: "notice" },
  { notice: { message: /embedded file/ }, createdTabs: 0 });
scenario("an unsupported response type opens no synthid tab and injects a notice into the source tab",
  { fetch: async () => new Response("<html>login</html>", { headers: { "content-type": "text/html; charset=utf-8" } }),
    click: cdnClick(), wait: "notice" },
  { tabsCreate: 0, notice: { state: "warn", title: "SynthID Check", message: /This file is text\/html\./ } },
  // The banner library is injected first, then the show() call.
  (env) => assert.deepEqual(env.calls.executeScript.find((d) => d.target.tabId === 5).files,
    ["src/content/banner.js"]));
scenario("an octet-stream response with an image extension is accepted and re-typed from the extension",
  { fetch: async () => pngResponse(PNG, "application/octet-stream"), click: cdnClick(), wait: "created" },
  { png: { type: "image/png", name: "cat.png" } },
  async (env) => assert.equal((await pendingOf(env, env.created)).blob.type, "image/png"));
test("HTTP errors, empty bodies and oversized files show notices", async () => {
  for (const [response, message] of [
    [() => new Response("nope", { status: 404 }), /Couldn't download the file \(404\)/],
    [() => pngResponse(new Uint8Array(0)), /The file is empty/],
    [() => pngResponse(PNG, "image/png", { "content-length": String(300 * 1024 * 1024) }), /larger than 200 MB/],
  ]) {
    const env = await run({ fetch: async () => response(), click: cdnClick(), wait: "notice" });
    await check(env, { notice: { message }, tabsCreate: 0 });
  }
});
// Only reachable with access revoked: all-sites access includes synthid.com.
scenario("without synthid.com host access nothing is opened and the user is told",
  { ...DECLINED, synthidGranted: false, ...sameOriginCheck(), wait: "notice" },
  { notice: accessNotice("synthid.com to attach the file"), tabsCreate: 0 });
scenario("if openerTabId is rejected, synthid.com is opened as a plain tab in the same window",
  { failOpenerTabId: true, fetch: servePng, click: cdnClick(), wait: "created" },
  { tabs: [SYNTHID_TAB, { url: SYNTHID_URL, active: true, windowId: 3 }], png: {} });

// ---- 6. Messages ----
seededTest("getPending from a non-synthid sender is rejected", async ({ env, id, sender }) => {
  const get = (from) => env.send({ type: "synthid:getPending" }, from);
  const evil = ["https://evil.example/", "https://synthid.com.evil.example/"].map((u) => env.synthidSender(id, u));
  for (const from of [...evil, { id: EXT_ID, url: SYNTHID_URL }]) assert.deepEqual(await get(from), { found: false });
  // A message from another extension is ignored entirely (no reply), as are unknown / malformed ones.
  assert.equal(await get({ ...sender, id: "other@ext" }), undefined);
  assert.equal(await env.send({ type: "nope" }, sender), undefined);
  assert.equal(await env.send(null, sender), undefined);
  // The real sender still gets the file; a synthid tab without a record just gets found:false.
  assert.equal((await getPending(env, id)).found, true);
  assert.deepEqual(await getPending(env, 4242), { found: false });
});
seededTest("synthid:attached sets autoAttach to signInRequired and records the sign-in state", async ({ env, id, sender }) => {
  assert.equal((await getPending(env, id)).autoAttach, true);
  assert.deepEqual(await attach(env, false, sender), { ok: true });
  assertProps(await getPending(env, id), { autoAttach: false, signInSeen: false });
  assert.equal(typeof (await diskRecords(env))[0].attachedAt, "number");
  await attach(env, true, sender);
  assertProps(await getPending(env, id), { autoAttach: true, signInSeen: true });
  await attach(env, false, sender); // signInSeen is sticky, autoAttach follows the latest flag
  assertProps(await getPending(env, id), { autoAttach: false, signInSeen: true });
});
seededTest("attached and clear from a non-synthid sender are refused and change nothing", async ({ env, id }) => {
  const evil = env.synthidSender(id, "https://evil.example/");
  assert.deepEqual(await attach(env, false, evil), { ok: false });
  assert.deepEqual(await clear(env, evil), { ok: false });
  assertProps(await getPending(env, id), { found: true, autoAttach: true });
});
seededTest("synthid:clear removes the pending record", async ({ env, id, sender }) => {
  assert.deepEqual(await clear(env, sender), { ok: true });
  assert.deepEqual(await getPending(env, id), { found: false });
  assert.deepEqual(await diskRecords(env), []);
});
seededTest("closing the synthid.com tab removes the pending record", async ({ env, id }) => {
  assert.equal((await diskRecords(env)).length, 1);
  env.events.tabsOnRemoved.fire(id, { windowId: 3, isWindowClosing: false });
  await waitFor(async () => (await diskRecords(env)).length === 0, "record removed");
  assert.deepEqual(await getPending(env, id), { found: false });
});
seededTest("records are keyed by tab: another synthid tab cannot read them", async ({ env, id }) => {
  assert.deepEqual(await getPending(env, id + 1), { found: false });
});
seededTest("expired records are not returned and are deleted", async ({ env, id }) => {
  await withStore(env, "readwrite", (store) => {
    const g = store.get(id); // age the stored record by 10m15s instead of faking the clock
    g.onsuccess = () => store.put({ ...g.result, createdAt: Date.now() - (10 * 60 * 1000 + 15000) });
  });
  assert.deepEqual(await getPending(env, id), { found: false });
  assert.deepEqual(await diskRecords(env), []);
});

// ---- 7. Private windows ----
test("private window media never reaches IndexedDB but getPending still returns it", async () => {
  const env = await run({ tab: { incognito: true }, fetch: servePng, click: cdnClick(), wait: "created" });
  const { id } = env.created;
  await assertPng(await getPending(env, id), { name: "cat.png" });
  assert.deepEqual(await diskRecords(env), [], "nothing may be written to disk in a private window");
  await attach(env, false, env.synthidSender(id)); // the rest of the lifecycle uses the in-memory record too
  assert.equal((await getPending(env, id)).autoAttach, false);
  assert.deepEqual(await diskRecords(env), []);
  env.events.tabsOnRemoved.fire(id, {});
  await waitFor(async () => (await getPending(env, id)).found === false, "memory record removed");
});
seededTest("private window data: URL media also stays out of IndexedDB", async ({ env, id, sender }) => {
  assert.equal((await getPending(env, id)).found, true);
  assert.deepEqual(await diskRecords(env), []);
  assert.deepEqual(await clear(env, sender), { ok: true });
  assert.deepEqual(await getPending(env, id), { found: false });
}, { incognito: true });

// ---- 8. find-media ----
// Runs an injected func the way the content script world would, with the given globals.
const runInjected = (details, globals) =>
  vm.runInNewContext(`(${details.func})(...args)`, { ...globals, args: details.args });
const runsInjected = (globals) => (d) => (d.func ? [{ result: runInjected(d, globals) }] : [{}]);
const noElement = { fromElement: () => assert.fail("no element") };
// Chrome's find-media script in a page where context-target.js never ran.
const noTargetScript = (onOther = () => [{ result: undefined }]) => (d) => {
  if (!d.func || d.args?.length !== 1 || d.args[0] !== null) return d.func ? onOther(d) : [{}];
  return [{ result: runInjected(d, { browser: {}, SynthIDResolve: noElement }) }];
};
// Runs the first (matching) injected func as the finder, in which `el` resolves to the CDN image.
function finderScript(el, globals, isFinder = () => true) {
  const finder = {};
  finder.script = (d) => {
    if (!d.func) return [{}];
    if (finder.call || !isFinder(d)) return [{ result: undefined }];
    finder.call = d;
    const SynthIDResolve = { fromElement: (e) => (e === el ? cdnMedia() : null) };
    return [{ result: (finder.result = runInjected(d, { ...globals, SynthIDResolve })) }];
  };
  return finder;
}

test("find-media: the injected script asks Firefox for the right-clicked element", async () => {
  const el = { tag: "img" };
  const asked = [];
  const globals = { browser: { menus: { getTargetElement: (id) => (asked.push(id), el) } } };
  const finder = finderScript(el, globals, (d) => d.args?.length === 1);
  await run({ fetch: servePng, script: finder.script, click: findClick(42), wait: "synthid" });
  assert.deepEqual(asked, [42]);
  assert.deepEqual(finder.result, cdnMedia());
});
test("Chrome: find-media starts from the element context-target.js remembered", async () => {
  const el = { tag: "img" };
  // Chrome's content scripts have no menus API, and its click info has no targetElementId.
  const finder = finderScript(el, { browser: {}, SynthIDContextTarget: { take: () => el } });
  await check(await run({ chrome: true, fetch: servePng, script: finder.script, click: findClick(), wait: "synthid" }),
    { fetched: [CDN_PNG] });
  assert.deepEqual(finder.call.args, [null]);
});
scenario("Chrome: find-media says nothing was found when no right-click was remembered", {
  chrome: true, click: findClick(), wait: "notice",
  script: runsInjected({ browser: {}, SynthIDContextTarget: { take: () => null }, SynthIDResolve: noElement }),
}, { notice: { message: NOTHING_FOUND }, synthidTabs: 0 }, (env) => assert.ok(!injected(env, PICKER_JS)));
test("Chrome: find-media starts pick mode when context-target.js isn't in the page", async () => {
  const env = await run({ chrome: true, script: noTargetScript(), click: findClick() });
  const picker = await waitFor(() => injected(env, PICKER_JS), "picker injection");
  assert.deepEqual(picker.target, { tabId: 5, frameIds: [0] });
  await tick();
  await check(env, { banners: 0 });
});
scenario("Chrome: find-media shows the nothing-found notice when pick mode can't start either", {
  chrome: true, click: findClick(), wait: "notice",
  script: (d) =>
    ((d.files || []).includes(PICKER_JS) ? rejects("Cannot access contents of the page") : noTargetScript()(d)),
}, { notice: { message: NOTHING_FOUND } });
test("Chrome: Check with SynthID on a blob: image uses the click's srcUrl when context-target.js isn't there", async () => {
  const env = await run({ chrome: true });
  const blobUrl = "blob:https://example.com/1234";
  env.scriptHandler = noTargetScript((d) => [{ result: d.args?.[0] === blobUrl ? realmBlob(env) : undefined }]);
  env.click(imageClick(blobUrl), env.source);
  await waitSynthid(env);
  const reads = env.calls.executeScript.filter((d) => d.args?.[0] === blobUrl);
  assert.deepEqual(reads.map((d) => d.args), [[blobUrl, true]]);
  await check(env, { banners: 0 });
});
test("Chrome: onInstalled loads context-target.js into the tabs that are already open", async () => {
  const env = await loadBackground({ chrome: true });
  env.addTab({ id: 1, active: false });
  env.addTab({ id: 2, url: "chrome://settings/" });
  env.scriptHandler = (d) => (d.target.tabId === 2 ? rejects("Cannot access a chrome:// URL") : [{}]);
  env.events.onInstalled.fire({ reason: "update" });
  const files = ["src/content/context-target.js"], calls = () => injections(env, files[0]);
  await waitFor(() => calls().length === 2, "two injections");
  calls().forEach((d, i) => assertProps(d, { target: { tabId: i + 1, allFrames: true }, files }));
  await tick();
  await check(env, { consoleWarn: 0 });
});
test("Firefox: onInstalled doesn't load context-target.js into open tabs", async () => {
  const env = await loadBackground();
  env.addTab({ id: 1 });
  await installed(env, "update");
  await ticks(3);
  assert.deepEqual(injections(env, "src/content/context-target.js"), []);
});

const sameOriginMedia = { kind: "image", url: SAME_ORIGIN_PNG, isBlob: false, isMediaSource: false };
scenario("find-media on a page whose media is same-origin still works when the background fetch is unavailable", {
  ...DECLINED, click: findClick(42), wait: "synthid",
  script: (d) =>
    (d.func ? [{ result: d.args?.[0] === 42 ? sameOriginMedia : pageBlob({ url: SAME_ORIGIN_PNG }) }] : [{}]),
}, { fetch: 0 }, (env) => assert.ok(!env.calls.tabsCreate.some((p) => p.url !== SYNTHID_URL)));
scenario("find-media that finds nothing shows the nothing-found notice",
  { script: findMediaScript(null), click: findClick(), wait: "notice" },
  { notice: { state: "info", message: NOTHING_FOUND }, tabsCreate: 0 });
test("synthid:granted messages are ignored: there is no grant page any more", async () => {
  const env = await loadBackground(DECLINED);
  env.fetchHandler = servePng;
  const senders = [{ id: EXT_ID, url: EXT_BASE + "src/grant/grant.html", tab: { id: 999 } }, env.synthidSender(7),
    { id: EXT_ID, url: "https://evil.example/", tab: { id: 7 } }, { id: EXT_ID, url: POPUP_URL }];
  for (const sender of senders) {
    assert.equal(await env.send({ type: "synthid:granted", requestId: "abc" }, sender), undefined);
  }
  assert.equal(env.events.onMessage.listeners.length, 1);
  await tick();
  await check(env, { fetch: 0, tabsCreate: 0, executeScript: 0, permissionsRequest: 0 });
});
// The default fetch handler fails at the network level.
scenario("a cross-origin network failure shows one notice and does not loop or request anything",
  { click: cdnClick(), wait: "notice", ticks: 1 },
  { notice: { message: /Couldn't download the file \(network error\)/ }, fetch: 1, permissionsRequest: 0, tabsCreate: 0,
    banners: 1 });

// ---- Toolbar picker ----
function assertPickerInjected(env, tabId = 5) {
  const [inject, start] = env.calls.executeScript;
  assertProps(inject, { files: ["src/content/resolve.js", PICKER_JS], target: { tabId, frameIds: [0] } });
  assert.equal(inject.injectImmediately, true);
  assert.equal(typeof start.func, "function");
}
const expectPicker = (env, what) => waitPicker(env, what).then(() => assertPickerInjected(env));
const startPicker = (env, tabId) => fromPopup(env, { type: "synthid:startPicker", tabId });

test("popup's Pick media button starts the picker; synthid:picked then resumes the check", async () => {
  const env = await run({ fetch: servePng });
  assert.deepEqual(await startPicker(env, 5), { ok: true });
  await check(env, { executeScript: 2 });
  assertPickerInjected(env);
  assert.equal(await pick(env, env.source, cdnMedia()), undefined);
  env.synthid = await waitSynthid(env);
  await check(env, { png: {} });
});
test("synthid:startPicker is refused unless it comes from the popup", async () => {
  const env = await run();
  const options = EXT_BASE + "src/options/options.html";
  for (const sender of [pageSender(env.source), { id: EXT_ID, url: options }, { id: "other@ext", url: POPUP_URL }]) {
    assert.notEqual((await env.send({ type: "synthid:startPicker", tabId: 5 }, sender))?.ok, true);
  }
  assert.deepEqual(await startPicker(env), { ok: false });
  await check(env, { executeScript: 0 });
});
test("synthid:startPicker replies ok:false when the page blocks injection", async () => {
  const env = await run({ script: () => rejects("Missing host permission for the tab") });
  assert.deepEqual(await startPicker(env, 5), { ok: false });
});
test("the start-picker shortcut starts the picker in the given tab, or the active tab", async () => {
  const env = await run();
  env.events.commandsOnCommand.fire("start-picker", env.source);
  await expectPicker(env);
  env.calls.executeScript.length = 0;
  env.events.commandsOnCommand.fire("start-picker");
  await expectPicker(env, "picker injection via active tab");
  env.calls.executeScript.length = 0;
  env.events.commandsOnCommand.fire("_execute_action", env.source);
  await tick();
  await check(env, { executeScript: 0 });
});
test("start-picker shortcut with access revoked requests <all_urls> synchronously and still starts the picker", async () => {
  const env = await run(DECLINED);
  env.command("start-picker", env.source);
  assertAccessRequested(env);
  await expectPicker(env); // declined, but pick mode is not blocked
  // Also when the tab has to be looked up first (an await before injection).
  env.calls.permissionsRequest.length = env.calls.executeScript.length = 0;
  env.command("start-picker");
  assertAccessRequested(env);
  await waitPicker(env, "picker injection via active tab");
});
test("start-picker shortcut with access granted, and other commands, request nothing", async () => {
  const env = await run();
  env.command("start-picker", env.source);
  await waitPicker(env);
  env.command("_execute_action", env.source);
  await tick();
  await check(env, { permissionsRequest: 0 });
  const revoked = await run(REVOKED);
  revoked.command("_execute_action", revoked.source);
  await tick();
  await check(revoked, { permissionsRequest: 0 });
});
scenario("synthid:picked with nothing shows the nothing-found notice",
  { pick: null, wait: "notice" }, { notice: { message: NOTHING_FOUND } });

// ---- 9. Startup and concurrency ----
test("onStartup recreates the menus and clears every pending record, disk and private", async () => {
  const env = await loadBackground();
  env.fetchHandler = servePng;
  const normal = await seedPending(env, { id: 5 });
  env.click(cdnClick(), env.addTab(sourceTab({ id: 6, incognito: true }))); // a private record, held in memory
  const priv = await waitSynthid(env, 2);
  assert.equal((await diskRecords(env)).length, 1);
  assert.equal((await pendingOf(env, priv)).found, true);
  env.events.onStartup.fire();
  await waitMenus(env);
  assert.equal(env.calls.menusRemoveAll, 1);
  await waitFor(async () => (await diskRecords(env)).length === 0, "disk records cleared");
  for (const tab of [normal, priv]) assert.deepEqual(await pendingOf(env, tab), { found: false });
});
test("loading the event page purges expired records but keeps fresh ones", async () => {
  const env = makeEnv(); // pre-populate the DB the way an earlier event-page run would have
  const seed = (tabId, createdAt) => withStore(env, "readwrite", (store) =>
    store.put({ tabId, createdAt, name: "x.png", type: "image/png", blob: new Blob([PNG]) }));
  await seed(11, Date.now() - 60 * 60 * 1000);
  await seed(12, Date.now());
  runBackground(env);
  await waitFor(async () => (await diskRecords(env)).map((r) => r.tabId).join() === "12", "expired purged");
});

// ---- More acquire paths ----
scenario("a blob: image from the picker is read inside the source frame",
  { script: blobRead(), pick: blobMedia("blob:https://example.com/abc"), wait: "synthid" },
  { func: { target: { tabId: 5, frameIds: [0] }, args: ["blob:https://example.com/abc", false] }, fetch: 0,
    png: { sourceUrl: PAGE_URL, name: "synthid-check.png" } });
test("Chrome: a blob: image is read in the frame as bytes, since executeScript can't return a Blob", async () => {
  const env = await run({ chrome: true });
  env.scriptHandler = (d) => (d.files ? [{}] : [{ result: realmBlob(env) }]);
  await pick(env, env.source, blobMedia("blob:https://example.com/abc"));
  const reply = await pendingOf(env, await waitSynthid(env));
  assert.deepEqual(funcCall(env).args, ["blob:https://example.com/abc", true]);
  assert.equal(reply.blob.type, "image/png");
  await assertPng(reply);
});
test("an unreadable blob: video and a MediaSource video both get the streaming notice", async () => {
  const script = (d) => (d.files ? [{}] : [{ result: { ok: false, error: "TypeError: failed" } }]);
  for (const media of [
    { kind: "video", url: "blob:https://example.com/v", isBlob: true, isMediaSource: false },
    { kind: "video", url: "https://example.com/v.mp4", isBlob: false, isMediaSource: true },
  ]) {
    const env = await run({ script, pick: media, wait: "notice" });
    await check(env, { notice: { message: /streaming video/, state: "warn" }, tabsCreate: 0 });
  }
});
scenario("a file that streams past the size cap without content-length is aborted", {
  click: cdnClick(), wait: "notice", fetch: async (url, init) => ({ ok: true, status: 200, url, signal: init.signal,
    headers: { get: (n) => (n.toLowerCase() === "content-type" ? "image/png" : null) },
    body: { getReader: () => ({ read: async () => ({ done: false, value: { byteLength: 150 * 1024 * 1024 } }) }) } }),
}, { notice: { message: /larger than 200 MB/ }, tabsCreate: 0 },
(env) => assert.equal(env.calls.fetch[0].init.signal.aborted, true));
scenario("when the background fetch fails, the same-origin page fetch is the fallback",
  { fetch: () => Promise.reject(new TypeError("NetworkError")), ...sameOriginCheck(), wait: "synthid" },
  { fetch: 1, png: {} });
scenario("a cross-origin image whose background fetch fails shows an error and opens nothing",
  { click: cdnClick(), wait: "notice" }, { notice: { message: /Couldn't download the file/ }, tabsCreate: 0 });
test("find-media on a restricted page (executeScript throws) says nothing was found", async () => {
  let n = 0;
  const script = (d) => {
    if (d.files?.[0] === "src/content/banner.js" || d.args?.[0]?.message) return [{}];
    n++;
    throw new Error("Missing host permission for the tab");
  };
  await check(await run({ script, click: findClick(), wait: "notice" }), { notice: { message: NOTHING_FOUND } });
  assert.ok(n >= 1);
});
test("a slow download shows the working notice, then hides it once synthid.com is opened", async () => {
  const env = await run({ fetch: () => sleep(1000).then(() => pngResponse()), click: cdnClick() });
  assert.equal((await waitNotice(env, "working notice", 2000)).state, "working");
  await check(env, { createdTabs: 0 });
  await waitFor(() => env.createdTabs.length === 1, "synthid tab", 3000);
  await waitFor(() => env.calls.executeScript.some((d) => d.target.tabId === 5 && d.func && d.args?.length === 1 && d.args[0] === "notice"), "banner hidden");
  assert.equal(bannerCalls(env, 5)[0].args[0].owner, "notice");
});
test("a fast download never shows the working notice", async () => {
  const env = await run({ fetch: servePng, click: cdnClick(), wait: "created" });
  await sleep(1000);
  await check(env, { executeScript: 0 });
});
test("onInstalled and onStartup firing together do not create duplicate menu items", async () => {
  const env = await loadBackground();
  env.events.onInstalled.fire({ reason: "update" });
  env.events.onStartup.fire();
  await waitFor(() => env.calls.menusRemoveAll >= 1, "menus rebuilt");
  await ticks(2);
  assert.deepEqual(env.calls.menusDuplicate, []);
  assert.deepEqual([...env.menuIds].sort(), ["check-media", "find-media"]);
});
test("two overlapping checks: each synthid tab can read its own file even if the other finished first", async () => {
  const env = await loadBackground();
  const [tabA, tabB] = [env.addTab(sourceTab({ id: 5 })), env.addTab(sourceTab({ id: 6, index: 4 }))];
  const other = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 9, 9, 9]);
  // tabs.create for the first check is slow to resolve; the new tab already exists,
  // and its content script asks for the file in the meantime.
  let releaseA;
  env.createDelay = (n) => (n === 1 ? new Promise((resolve) => (releaseA = resolve)) : undefined);
  env.click(imageClick(dataUrl(PNG)), tabA);
  const synthidA = await waitCreated(env);
  env.click(imageClick(dataUrl(other), { pageUrl: PAGE_URL }), tabB);
  const synthidB = await waitCreated(env, 2);
  // A is asked while its put() has not happened yet.
  const [earlyA, earlyB] = [pendingOf(env, synthidA), pendingOf(env, synthidB)];
  await sleep(100); // long enough for an unfixed background to answer A with found:false
  releaseA();
  await assertPng(await earlyB, {}, other);
  await assertPng(await earlyA); // the first tab's file must not be reported missing
});

// ---- Drop zone and other messages ----
async function registered(opts) {
  const env = await loadBackground(opts);
  await waitRegistered(env);
  return env;
}
const setDropZone = (env, newValue, change = { newValue }) =>
  (env.syncStorage.dropZone = newValue, env.events.storageOnChanged.fire({ dropZone: change }, "sync"));

// ---- Drop zone in tabs that were already open ----
const dropZoneTabs = (env) => injections(env, "src/content/dropzone.js").map((d) => d.target.tabId).sort((a, b) => a - b);
const disableCalls = (env) => env.calls.executeScript.filter((d) => d.func && /SynthIDDropZone/.test(String(d.func)));
// Tab 1 a page, tab 2 a page that can't be scripted, tab 3 synthid.com, tab 4 discarded, tab 5 on its way to synthid.com.
function openTabs(env) {
  env.addTab({ id: 1, active: false });
  env.addTab({ id: 2, url: "about:addons" });
  env.addTab({ id: 3, url: "https://synthid.com/" });
  env.addTab({ id: 4, discarded: true });
  env.addTab({ id: 5, url: "", pendingUrl: "https://synthid.com/" });
  env.scriptHandler = (d) => (d.target.tabId === 2 ? rejects("Missing host permission for the tab") : [{}]);
}
for (const [name, opts, trigger] of [
  ["installing or updating", {}, (env) => env.events.onInstalled.fire({ reason: "update" })],
  ["turning the drop zone back on", DROP_ZONE_OFF, (env) => setDropZone(env, true, { oldValue: false, newValue: true })],
  ["granting access to all sites", { allSites: false }, (env) => env.grant(ALL_URLS)],
  ["granting access to *://*/*", { allSites: false }, (env) => env.grant("*://*/*")],
]) {
  test(`drop zone: ${name} loads it into open tabs, all frames, except synthid.com and discarded tabs`, async () => {
    const env = await loadBackground(opts);
    openTabs(env);
    trigger(env);
    await waitFor(() => dropZoneTabs(env).length === 2, "two injections");
    await ticks(3);
    assert.deepEqual(dropZoneTabs(env), [1, 2]);
    for (const d of injections(env, "src/content/dropzone.js")) {
      assertProps(d, { target: { tabId: d.target.tabId, allFrames: true }, files: DROP_ZONE_DEFINITION.js, injectImmediately: true });
    }
    assert.deepEqual(disableCalls(env), [], "still on: nothing switched off");
    await check(env, { consoleWarn: 0 });
  });
}
for (const [name, trigger] of [
  ["installing while it is off", (env) => env.events.onInstalled.fire({ reason: "install" })],
  ["granting access while it is off", (env) => env.grant(ALL_URLS)],
]) {
  test(`drop zone: ${name} loads nothing into open tabs`, async () => {
    const env = await loadBackground({ ...DROP_ZONE_OFF, allSites: false });
    openTabs(env);
    trigger(env);
    await ticks(5);
    assert.deepEqual(dropZoneTabs(env), []);
  });
}
test("drop zone: only an off-to-on change or an all-sites grant loads it into open tabs", async () => {
  const env = await registered({ allSites: false });
  openTabs(env);
  setDropZone(env, true, { oldValue: true, newValue: true });
  setDropZone(env, true, { newValue: true });
  await env.grant("https://cdn.example.com/*");
  setDropZone(env, false, { oldValue: true, newValue: false });
  await ticks(5);
  assert.deepEqual(dropZoneTabs(env), []);
});
test("drop zone: turned off while it loads into open tabs, the tabs that got it switch it off", async () => {
  const env = await registered();
  openTabs(env);
  const scriptHandler = env.scriptHandler;
  env.scriptHandler = (d) => {
    // The change lands while the files load: pages that got them later never hear about it.
    if (d.files && env.syncStorage.dropZone !== false) setDropZone(env, false, { oldValue: true, newValue: false });
    return scriptHandler(d);
  };
  env.events.onInstalled.fire({ reason: "update" });
  await waitFor(() => disableCalls(env).length === 1, "switch-off");
  await ticks(3);
  assert.deepEqual(disableCalls(env).map((d) => d.target), [{ tabId: 1, allFrames: true }], "only where it loaded");
  let disabled = 0;
  const call = { args: [], ...disableCalls(env)[0] };
  runInjected(call, { SynthIDDropZone: { disable: () => disabled++ }, Object });
  runInjected(call, { Object });
  // A page element named SynthIDDropZone (a frame where the script didn't load) is not called.
  runInjected(call, { SynthIDDropZone: Object.assign(() => {}, { disable: () => disabled++ }), Object });
  runInjected(call, { SynthIDDropZone: { disable: {} }, Object });
  assert.equal(disabled, 1);
  await check(env, { consoleWarn: 0 });
});
test("drop zone: granting access re-syncs a registration that failed before loading it into open tabs", async () => {
  const env = await registered({ allSites: false });
  openTabs(env);
  env.registeredScripts.clear();
  const original = env.browser.scripting.registerContentScripts;
  env.browser.scripting.registerContentScripts = async () => { throw new Error("registration failed"); };
  assert.deepEqual(await fromPopup(env, { type: "synthid:syncDropZone" }), { ok: false });
  env.browser.scripting.registerContentScripts = original;
  await env.grant(ALL_URLS);
  await waitFor(() => dropZoneTabs(env).length === 2, "two injections");
  assert.deepEqual([...env.registeredScripts.values()], [DROP_ZONE_DEFINITION]);
});

test("drop zone: registered on load with the exact definition by default", async () => {
  const env = await registered();
  assert.deepEqual([...env.registeredScripts.values()], [DROP_ZONE_DEFINITION]);
  assert.deepEqual(changesLog(env), ["register"]);
});
test("drop zone: the registered files exist", async () => {
  const env = await registered();
  for (const f of env.registeredScripts.get("drop-zone").js) assert.ok(fs.existsSync(path.join(ROOT, f)), f);
});
test("drop zone: not registered when the setting is off", async () => {
  const env = await loadBackground(DROP_ZONE_OFF);
  await tick();
  assert.equal(env.registeredScripts.size, 0);
  assert.deepEqual(changesLog(env), []);
});
test("drop zone: storage changes register and unregister it", async () => {
  const env = await loadBackground(DROP_ZONE_OFF);
  assert.equal(env.registeredScripts.size, 0);
  setDropZone(env, true, { oldValue: false, newValue: true });
  await waitRegistered(env, 1, "registration after enabling");
  assert.deepEqual([...env.registeredScripts.values()], [DROP_ZONE_DEFINITION]);
  setDropZone(env, false, { oldValue: true, newValue: false });
  await waitRegistered(env, 0, "unregistration after disabling");
  await check(env, { consoleWarn: 0 });
});
test("drop zone: unrelated storage changes and other areas are ignored", async () => {
  const env = await registered();
  env.syncStorage.dropZone = false;
  env.events.storageOnChanged.fire({ openInForeground: { newValue: false } }, "sync");
  env.events.storageOnChanged.fire({ dropZone: { newValue: false } }, "local");
  await ticks(2);
  assert.equal(env.registeredScripts.size, 1);
});
test("drop zone: enabling when already registered does not register twice or warn", async () => {
  const env = await registered();
  env.events.storageOnChanged.fire({ dropZone: { oldValue: true, newValue: true } }, "sync");
  await ticks(2);
  assert.equal(logCount(env, "register"), 1);
  await check(env, { consoleWarn: 0 });
});
test("drop zone: onInstalled refreshes an already registered script with updateContentScripts", async () => {
  const env = await registered();
  // Simulate a stale definition left over from the previous version.
  env.registeredScripts.set("drop-zone", { ...DROP_ZONE_DEFINITION, js: ["src/content/old.js"] });
  env.events.onInstalled.fire({ reason: "update" });
  await waitFor(() => env.scriptingLog.includes("update"), "update");
  await tick();
  assert.deepEqual([...env.registeredScripts.values()], [DROP_ZONE_DEFINITION]);
  assert.equal(logCount(env, "register"), 1);
});
test("drop zone: onInstalled registers it when not yet registered, and leaves it off when disabled", async () => {
  const env = await loadBackground(DROP_ZONE_OFF);
  env.events.onInstalled.fire({ reason: "install" });
  await ticks(2);
  assert.equal(env.registeredScripts.size, 0);
  env.syncStorage.dropZone = true;
  env.events.onInstalled.fire({ reason: "update" });
  await waitRegistered(env);
  assert.equal(env.scriptingLog.includes("update"), false);
});
test("drop zone: overlapping syncs register it only once", async () => {
  const env = makeEnv();
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  env.registryDelay = () => gate;
  runBackground(env);
  // The load-time sync is stuck in its registry lookup; pile more on top.
  env.events.onInstalled.fire({ reason: "install" });
  for (let i = 0; i < 2; i++) env.events.storageOnChanged.fire({ dropZone: { newValue: true } }, "sync");
  await tick();
  assert.equal(logCount(env, "get"), 1, "later syncs wait for the first");
  release();
  await waitRegistered(env);
  await ticks(10);
  await check(env, { registers: 1, registered: 1, consoleWarn: 0 });
});
test("drop zone: a failing registration is logged and later syncs still work", async () => {
  const env = await loadBackground(DROP_ZONE_OFF);
  const original = env.browser.scripting.registerContentScripts;
  env.browser.scripting.registerContentScripts = () => Promise.reject(new Error("boom"));
  setDropZone(env, true);
  await waitFor(() => env.calls.consoleWarn.length === 1, "warning");
  env.browser.scripting.registerContentScripts = original;
  setDropZone(env, true);
  await waitRegistered(env);
});
test("synthid:dropped opens synthid.com with the dropped file", async () => {
  const env = await run({ fetch: servePng });
  assert.equal(await drop(env, cdnMedia(), pageSender(env.source)), undefined);
  env.synthid = await waitSynthid(env);
  await check(env, { fetched: [CDN_PNG], png: { sourceUrl: CDN_PNG, name: "cat.png" } });
});
test("synthid:dropped reads a blob: image in the frame that sent it", async () => {
  const env = await run({ script: blobRead() });
  await drop(env, blobMedia("blob:https://ads.example.net/abc"),
    pageSender(env.source, { url: "https://ads.example.net/frame", frameId: 7 }));
  env.synthid = await waitSynthid(env);
  const func = { target: { tabId: 5, frameIds: [7] }, args: ["blob:https://ads.example.net/abc", false] };
  await check(env, { func, fetch: 0, png: {} });
});
test("synthid:dropped without a frameId defaults to the top frame", async () => {
  const env = await run({ script: blobRead() });
  await drop(env, blobMedia("blob:https://example.com/abc"), { id: EXT_ID, url: PAGE_URL, tab: env.source });
  await waitSynthid(env);
  await check(env, { func: { target: { tabId: 5, frameIds: [0] } } });
});
test("synthid:dropped with no media sends no notice and opens nothing", async () => {
  const env = await run();
  for (const media of [null, undefined, {}, { url: "" }, { url: 5 }]) await drop(env, media, pageSender(env.source));
  await drop(env, { kind: "image", url: CDN_PNG }, { id: EXT_ID, url: PAGE_URL, frameId: 0 });
  await ticks(5);
  await check(env, { banners: 0, executeScript: 0, tabsCreate: 0, fetch: 0 });
});
test("synthid:syncDropZone from the popup re-syncs the registration and replies ok", async () => {
  const env = await loadBackground(DROP_ZONE_OFF);
  assert.equal(env.registeredScripts.size, 0);
  env.syncStorage.dropZone = true;
  assert.deepEqual(await fromPopup(env, { type: "synthid:syncDropZone" }, POPUP_URL + "?x=1"), { ok: true });
  assert.equal(env.registeredScripts.size, 1, "registered by the time the reply arrives");
  env.syncStorage.dropZone = false;
  assert.deepEqual(await fromPopup(env, { type: "synthid:syncDropZone" }), { ok: true });
  assert.equal(env.registeredScripts.size, 0);
});
test("synthid:syncDropZone from any other sender is refused and changes nothing", async () => {
  const env = await run(DROP_ZONE_OFF);
  env.syncStorage.dropZone = true;
  const senders = [{ id: EXT_ID, url: EXT_BASE + "src/options/options.html" }, pageSender(env.source),
    ...["popup/popup.html", "options/options.html"].map((p) => ({ id: EXT_ID, url: "https://evil.example/src/" + p })),
    { id: EXT_ID }];
  for (const sender of senders) {
    assert.deepEqual(await env.send({ type: "synthid:syncDropZone" }, sender), { ok: false });
  }
  await tick();
  await check(env, { registered: 0 });
  assert.deepEqual(changesLog(env), []);
});
scenario("other notices carry no actions",
  { fetch: async () => new Response("x", { status: 500 }), click: cdnClick(), wait: "notice" },
  { notice: { actions: [] } });
test("synthid:openSettings is gone: unknown message, nothing happens", async () => {
  const env = await run();
  assert.equal(await env.send({ type: "synthid:openSettings" }, pageSender(env.source)), undefined);
  assert.equal(env.calls.openOptionsPage, undefined);
});
test("manifest has no options page and every file it references exists", () => {
  assert.equal("options_ui" in MANIFEST, false);
  const files = [...MANIFEST.background.scripts, MANIFEST.action.default_popup, MANIFEST.action.default_icon,
    ...MANIFEST.content_scripts.flatMap((c) => [...(c.js || []), ...(c.css || [])]), ...Object.values(MANIFEST.icons)];
  assert.ok(files.length >= 8);
  for (const f of files) assert.ok(fs.existsSync(path.join(ROOT, f)), f);
});

// ---- Invariant regressions ----
const inContext = (env, expr) => vm.runInContext(expr, env.context);
const seedDisk = (env, rec) => env.context.SynthIDPending.put(rec);

test('notices are shown and hidden as the banner\'s "notice" owner (X6)', async () => {
  const env = await run({ pick: null, wait: "notice" });
  assert.equal(env.notice.owner, "notice");
  inContext(env, "hideNotice(5)");
  const hide = await waitFor(() => env.calls.executeScript.find((d) => d.func && d.args?.[0] === "notice"), "hide");
  const hidden = [];
  runInjected(hide, { SynthIDBanner: { hide: (o) => hidden.push(o) }, Object });
  assert.deepEqual(hidden, ["notice"]);
  runInjected(hide, { SynthIDBanner: Object.assign(() => {}, { hide: () => hidden.push("fake") }) });
  assert.deepEqual(hidden, ["notice"]);
});
test("a site-access refresh that resolves late can't undo a newer grant (B1)", async () => {
  const env = await loadBackground(), answers = [];
  env.browser.permissions.getAll = () => {
    const origins = [...env.granted];
    return new Promise((r) => answers.push(() => r({ permissions: [], origins })));
  };
  env.granted.delete(ALL_URLS); env.events.permissionsOnRemoved.fire({ origins: [ALL_URLS] });
  env.granted.add(ALL_URLS); env.events.permissionsOnAdded.fire({ origins: [ALL_URLS] });
  assert.equal(answers.length, 2);
  answers[1](); await tick(); answers[0](); await tick();
  assert.equal(inContext(env, "siteAccess.all"), true);
  env.fetchHandler = servePng; env.click(cdnClick(), env.addTab(sourceTab()));
  await waitSynthid(env); assert.equal(env.calls.permissionsRequest.length, 0);
});
test("an older, overlapping check in the same tab can't clobber the newer one's notice (B4b)", async () => {
  const SLOW = "https://cdn.example.com/slow.png";
  const env = await run({ fetch: (u) => u === SLOW ? sleep(1200).then(() => new Response("gone", { status: 404 })) : Promise.resolve(pngResponse()) });
  env.click(imageClick(SLOW), env.source); await tick();
  env.click(cdnClick(), env.source); await waitSynthid(env);
  await sleep(1500);
  assert.deepEqual(bannerCalls(env, 5).map((d) => d.args[0].message), []);
  assert.ok(env.calls.consoleWarn.some((a) => /superseded/.test(a[0])));
  env.click(imageClick(SLOW), env.source);
  await waitFor(() => bannerCalls(env, 5).some((d) => /\(404\)/.test(d.args[0].message)), "404 notice", 4000);
});
test("synthid:syncDropZone reports a failed registration as ok: false (B9)", async () => {
  const env = await loadBackground(); await tick(); env.registeredScripts.clear();
  env.browser.scripting.registerContentScripts = async () => { throw new Error("registration failed"); };
  assert.deepEqual(await fromPopup(env, { type: "synthid:syncDropZone" }), { ok: false });
});
test("an oversized data: URL is refused before it is decoded (B10)", async () => {
  let decoded = 0;
  const env = await run({
    setup: (e) => {
      inContext(e, "SynthIDMedia.MAX_BYTES = 16");
      const orig = e.context.SynthIDMedia.dataUrlToBlob;
      e.context.SynthIDMedia.dataUrlToBlob = (u) => (decoded++, orig(u));
    },
    click: imageClick("data:image/png;base64," + Buffer.alloc(17).toString("base64")), wait: "notice",
  });
  await check(env, { notice: { message: /larger than/ }, tabsCreate: 0 });
  assert.equal(decoded, 0);
});
test("the in-page fetch stops reading past the size cap (B10)", async () => {
  let cancelled = false, pulls = 0, pageResult = null;
  const script = (d) => {
    if (!d.func || d.args?.length !== 3) return [{}];
    const body = new ReadableStream({
      pull: (c) => (++pulls > 8 ? c.close() : c.enqueue(new Uint8Array(8))),
      cancel: () => { cancelled = true; },
    });
    const fetch = async () => new Response(body, { status: 200, headers: { "content-type": "image/png" } });
    return runInjected(d, { fetch, Blob }).then((r) => ((pageResult = r), [{ result: r }]));
  };
  const env = await run({ ...DECLINED, setup: (e) => inContext(e, "SynthIDMedia.MAX_BYTES = 16"), script, click: imageClick("https://example.com/big.png"), wait: "notice" });
  assert.deepEqual(pageResult, { ok: false, tooLarge: true });
  assert.ok(cancelled && pulls < 8);
  await check(env, { notice: { message: /larger than/ } });
});
scenario("an HTTP error from the in-page fetch is reported, not hidden behind the site-access notice (B11a)",
  { ...DECLINED, script: (d) => (d.func && d.args?.length === 3 ? [{ result: { ok: false, status: 403 } }] : [{}]), click: imageClick(SAME_ORIGIN_PNG), wait: "notice" },
  { notice: { message: /Couldn't download the file \(403\)/ } });
test("Firefox private windows: page fetch first, and background fetches carry no cookies or cache (B11b)", async () => {
  const e1 = await run({ tab: { incognito: true }, fetch: servePng, script: (d) => d.func && d.args?.length === 3 ? [{ result: pageBlob({ url: d.args[0] }) }] : [{}], click: imageClick(SAME_ORIGIN_PNG), wait: "synthid" });
  assert.deepEqual([e1.calls.fetch.length, await diskRecords(e1)], [0, []]);
  const e2 = await run({ tab: { incognito: true }, fetch: servePng, click: cdnClick(), wait: "synthid" });
  assert.deepEqual([e2.calls.fetch[0].init.credentials, e2.calls.fetch[0].init.cache], ["omit", "no-store"]);
  for (const [opts, incognito] of [[{}, false], [{ chrome: true }, true]]) {
    const e = await run({ ...opts, tab: { incognito }, fetch: servePng, click: cdnClick(), wait: "synthid" });
    assert.deepEqual([e.calls.fetch[0].init.credentials, e.calls.fetch[0].init.cache], ["include", "force-cache"]);
  }
});
test("a synthid.com tab closed before its record is written leaves no orphaned file (B16)", async () => {
  const e1 = await run({
    fetch: servePng,
    setup: (e) => { e.createDelay = async () => { const t = e.createdTabs[0]; e.tabs.delete(t.id); e.events.tabsOnRemoved.fire(t.id, {}); }; },
    click: cdnClick(), wait: "created",
  });
  await waitFor(async () => (await diskRecords(e1)).length === 0 && e1.calls.fetch.length === 1, "no record");
  await sleep(50); assert.deepEqual(await diskRecords(e1), []);
  let release, putStarted = false;
  const gate = new Promise((r) => (release = r));
  const e2 = await run({
    fetch: servePng,
    setup: (e) => { const d = e.context.SynthIDPending, orig = d.put; d.put = async (rec) => { putStarted = true; await gate; return orig(rec); }; },
    click: cdnClick(),
  });
  await waitFor(() => putStarted, "put started");
  e2.events.tabsOnRemoved.fire(e2.createdTabs[0].id, {}); release();
  await waitFor(async () => (await tick(), (await diskRecords(e2)).length === 0), "record removed");
  await sleep(50); assert.deepEqual(await diskRecords(e2), []);
});
test("synthid:attached updates atomically and never revives an expired record (B18/P2)", async () => {
  const env = await loadBackground(), disk = env.context.SynthIDPending;
  await seedDisk(env, { tabId: 77, createdAt: Date.now() - 3600000, name: "x.png", signInSeen: false });
  assert.deepEqual(await attach(env, true, env.synthidSender(77)), { ok: true });
  assert.deepEqual(await diskRecords(env), []);
  await seedDisk(env, { tabId: 78, createdAt: Date.now(), name: "x.png", signInSeen: true, autoAttach: true });
  const seen = [], updated = await disk.update(78, (r) => (seen.push(r.signInSeen), { autoAttach: false }));
  assert.deepEqual([seen, updated.autoAttach, updated.signInSeen], [[true], false, true]);
  assert.equal((await disk.update(78, () => null)).autoAttach, false);
  await assert.rejects(disk.update(78, () => { throw new Error("boom"); }), /boom/);
  assert.deepEqual([(await disk.get(78)).autoAttach, await disk.update(4242, { autoAttach: false })], [false, null]);
});
test("Pending.get's expiry delete can't remove a record written meanwhile (P3)", async () => {
  const env = await loadBackground(), disk = env.context.SynthIDPending;
  await seedDisk(env, { tabId: 9, createdAt: Date.now() - 3600000, name: "old.png" });
  const [stale] = await Promise.all([disk.get(9), disk.put({ tabId: 9, name: "fresh.png" })]);
  assert.deepEqual([stale, (await disk.get(9)).name], [null, "fresh.png"]);
});
test("Pending's connection steps aside for a version change elsewhere (P4)", async () => {
  const env = await loadBackground();
  await env.context.SynthIDPending.put({ tabId: 1, name: "a.png" });
  let blocked = false;
  const db = await new Promise((resolve, reject) => {
    const r = env.indexedDB.open("synthid-check", 2);
    r.onblocked = () => { blocked = true; }; r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error);
  });
  db.close(); assert.equal(blocked, false);
});
