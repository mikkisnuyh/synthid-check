"use strict";

// Harness for the background event page's property tests (test/background.property.test.js).
// Copied and trimmed from test/background.test.js (which keeps its own copy, unchanged): the manifest's background
// scripts run in one vm context against a mock `browser` and a per-env fake IndexedDB. Everything is bounded:
// waitFor() gives up after a short timeout, and the mock's delays are a fixed number of event-loop turns.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { IDBFactory, IDBKeyRange } = require("fake-indexeddb");

const ROOT = path.join(__dirname, "..", "..");
const MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
const CHROME_MANIFEST = require("../../scripts/build-chrome.js").chromeManifest();
const BACKGROUND_SOURCES = MANIFEST.background.scripts.map((rel) => {
  const file = path.join(ROOT, rel);
  return new vm.Script(fs.readFileSync(file, "utf8"), { filename: file });
});

const EXT_ID = "@synthid-check";
const EXT_BASE = "moz-extension://test-uuid/";
const POPUP_URL = EXT_BASE + "src/popup/popup.html";
const SYNTHID_URL = "https://synthid.com/";
const ALL_URLS = "<all_urls>";
const PAGE_URL = "https://example.com/page";
const PICKER_JS = "src/content/picker.js";
const DROP_ZONE_JS = "src/content/dropzone.js";
const CONTEXT_TARGET_JS = "src/content/context-target.js";
const NOTHING_FOUND = "No image, video or audio found here.";

// JSON shape of a value (vm-realm objects have a foreign prototype that deepEqual would flag).
const plain = (v) => JSON.parse(JSON.stringify(v ?? null));

const tick = () => new Promise((resolve) => setImmediate(resolve));
async function ticks(n) {
  for (let i = 0; i < n; i++) await tick();
}
async function waitFor(predicate, what, timeoutMs = 1500) {
  for (const start = Date.now(); ; await tick()) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - start > timeoutMs) assert.fail(`Timed out waiting for ${what}`);
  }
}
function makeEvent() {
  const listeners = [];
  return { listeners, addListener: (fn) => listeners.push(fn), fire: (...args) => listeners.map((l) => l(...args)) };
}
const EVENTS = ["menusOnClicked", "menusOnShown", "onInstalled", "onStartup", "onMessage", "commandsOnCommand",
  "permissionsOnAdded", "permissionsOnRemoved", "tabsOnRemoved", "storageOnChanged"];

// opts: allSites, synthidGranted, requestResult, syncStorage, chrome, failOpenerTabId.
function makeEnv(opts = {}) {
  const calls = { menusRemoveAll: 0, menusRefresh: 0, menusCreate: [], menusDuplicate: [], menusUpdate: [],
    permissionsRequest: [], executeScript: [], tabsCreate: [], fetch: [], consoleWarn: [], consoleError: [] };
  const granted = new Set();
  if (opts.allSites !== false) granted.add(ALL_URLS);
  if (opts.synthidGranted !== false) granted.add("https://synthid.com/*");
  const ev = Object.fromEntries(EVENTS.map((name) => [name, makeEvent()]));
  const scripts = new Map();
  const env = {
    calls, granted, events: ev, registeredScripts: scripts, scriptingLog: [], getAllPromises: [], createdTabs: [],
    menuIds: new Set(), tabs: new Map(), nextTabId: 100, syncStorage: { ...opts.syncStorage },
    requestResult: opts.requestResult ?? true, inListener: false, createDelay: null, registryDelay: null,
    removeAllDelay: null, menusUpdateDelay: null, getAllHook: null, seq: 0, log: [],
    indexedDB: new IDBFactory(), scriptHandler: () => [{ result: undefined }],
    fetchHandler: () => Promise.reject(new TypeError("NetworkError: no fetch scripted")),
  };
  env.settle = () => Promise.all(env.getAllPromises).then(tick);
  env.addTab = (tab) => {
    const full = { id: 1, windowId: 1, index: 0, url: PAGE_URL, incognito: false, active: true, ...tab };
    return env.tabs.set(full.id, full).get(full.id);
  };
  const expectScript = (id, exists, problem = exists ? "does not exist" : "is already registered") => {
    if (scripts.has(id) !== exists) throw new Error(`Content script with id "${id}" ${problem}`);
  };
  const logged = (op, fn) => async (arg) => (env.scriptingLog.push(op), fn(arg));
  const browser = {
    runtime: {
      id: EXT_ID, getURL: (p) => EXT_BASE + p, onInstalled: ev.onInstalled, onStartup: ev.onStartup,
      onMessage: ev.onMessage, getManifest: () => structuredClone(opts.chrome ? CHROME_MANIFEST : MANIFEST),
    },
    menus: {
      removeAll: async () => {
        if (env.removeAllDelay) await env.removeAllDelay();
        calls.menusRemoveAll++;
        env.menuIds.clear();
      },
      create: (props) => {
        if (env.menuIds.has(props.id)) calls.menusDuplicate.push(props.id);
        calls.menusCreate.push(props);
        env.menuIds.add(props.id);
        return props.id;
      },
      update: async (id, props) => {
        if (env.menusUpdateDelay) await env.menusUpdateDelay(props);
        calls.menusUpdate.push({ id, props });
      },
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
        const answer = { permissions: [], origins: [...granted] };
        const p = env.getAllHook ? env.getAllHook(answer) : Promise.resolve(answer);
        env.getAllPromises.push(p);
        return p;
      },
      onAdded: ev.permissionsOnAdded, onRemoved: ev.permissionsOnRemoved,
    },
    scripting: {
      getRegisteredContentScripts: logged("get", async (filter = {}) => {
        if (env.registryDelay) await env.registryDelay();
        const found = [...scripts.values()].filter((s) => !filter.ids || filter.ids.includes(s.id));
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
      executeScript: async (details) => {
        calls.executeScript.push(details);
        details.startSeq = ++env.seq;
        const out = await env.scriptHandler(details);
        details.endSeq = ++env.seq;
        return out;
      },
    },
    tabs: {
      query: async (q = {}) => [...env.tabs.values()].filter((t) => !q.active || t.active).slice(q.active ? -1 : 0),
      create: async (props) => {
        calls.tabsCreate.push(props);
        if (opts.failOpenerTabId && props.openerTabId !== undefined) {
          throw new Error("Invalid tab ID: openerTabId in another window");
        }
        const incognito = Boolean(env.tabs.get(props.openerTabId)?.incognito || props.incognito);
        const { windowId = 1, index = 0, url, active } = props;
        const tab = env.addTab({ id: env.nextTabId++, windowId, index, url, active: active !== false, incognito });
        env.createdTabs.push(tab);
        if (env.createDelay) await env.createDelay(tab, calls.tabsCreate.length);
        return tab;
      },
      get: async (id) => env.tabs.get(id) || Promise.reject(new Error(`Invalid tab ID: ${id}`)),
      onRemoved: ev.tabsOnRemoved,
    },
    storage: { sync: { get: async (keys) => ({ ...keys, ...env.syncStorage }) }, onChanged: ev.storageOnChanged },
  };
  if (opts.chrome) {
    browser.contextMenus = browser.menus;
    delete browser.menus;
    delete browser.contextMenus.onShown;
  }
  env.browser = browser;
  env.send = async (msg, sender) => ev.onMessage.fire(msg, sender)[0];
  env.synthidSender = (tabId, url = SYNTHID_URL) => ({ id: EXT_ID, url, tab: { id: tabId } });
  env.synthidTabs = () => env.createdTabs.filter((t) => t.url === SYNTHID_URL);
  const userAction = (event) => (...args) => {
    env.inListener = true;
    try { event.fire(...args); } finally { env.inListener = false; }
  };
  env.click = userAction(ev.menusOnClicked);
  env.command = userAction(ev.commandsOnCommand);
  env.closeTab = (id) => { env.tabs.delete(id); ev.tabsOnRemoved.fire(id, { windowId: 1, isWindowClosing: false }); };

  const log = (list) => (...args) => list.push(args);
  env.context = vm.createContext({
    browser, indexedDB: env.indexedDB, crypto: globalThis.crypto,
    fetch: (url, init) => (calls.fetch.push({ url, init }), env.fetchHandler(url, init)),
    console: { log() {}, info() {}, debug() {}, warn: log(calls.consoleWarn), error: log(calls.consoleError) },
    ...{ Blob, Response, AbortController, URL, URLSearchParams, TextEncoder, TextDecoder, atob, btoa },
    ...{ structuredClone, setTimeout, clearTimeout, IDBKeyRange },
    ...(opts.chrome && { location: { protocol: "chrome-extension:" } }),
  });
  env.inContext = (expr) => vm.runInContext(expr, env.context);
  return env;
}

function runBackground(env) {
  for (const script of BACKGROUND_SOURCES) script.runInContext(env.context);
  return env;
}
async function loadBackground(opts) {
  const env = runBackground(makeEnv(opts));
  await env.settle();
  return env;
}

// Runs an injected func the way the content-script world would, with the given globals.
const runInjected = (details, globals) =>
  vm.runInNewContext(`(${details.func})(...args)`, { ...globals, args: details.args || [] });

const sourceTab = (extra) => ({ id: 5, windowId: 3, index: 2, url: PAGE_URL, incognito: false, ...extra });
const pageSender = (tab, extra) => ({ id: EXT_ID, url: PAGE_URL, tab, frameId: 0, ...extra });
const pick = (env, tab, media, extra) => env.send({ type: "synthid:picked", media }, pageSender(tab, extra));
const getPending = (env, tabId) => env.send({ type: "synthid:getPending" }, env.synthidSender(tabId));
const bytesOf = async (blob) => Array.from(new Uint8Array(await blob.arrayBuffer()));
const dataUrl = (bytes, type = "image/png") => `data:${type};base64,` + Buffer.from(bytes).toString("base64");
const imageClick = (srcUrl, extra) =>
  ({ menuItemId: "check-media", srcUrl, pageUrl: PAGE_URL, frameId: 0, mediaType: "image", ...extra });
// Notices shown in a tab (the show() call carries the notice object).
const bannerCalls = (env, tabId) =>
  env.calls.executeScript.filter((d) => d.target.tabId === tabId && d.func && typeof d.args?.[0]?.message === "string");
const noticeMessages = (env, tabId) => bannerCalls(env, tabId).map((d) => d.args[0].message);
const injections = (env, file) => env.calls.executeScript.filter((d) => (d.files || []).includes(file));

const settled = (request, done = "onsuccess") => new Promise((resolve, reject) => {
  request[done] = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});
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
const diskIds = async (env) => (await diskRecords(env)).map((r) => r.tabId).sort((a, b) => a - b);

module.exports = {
  ROOT, MANIFEST, EXT_ID, EXT_BASE, POPUP_URL, SYNTHID_URL, ALL_URLS, PAGE_URL, PICKER_JS, DROP_ZONE_JS,
  CONTEXT_TARGET_JS, NOTHING_FOUND, plain, tick, ticks, waitFor, makeEnv, runBackground, loadBackground, runInjected,
  sourceTab, pageSender, pick, getPending, bytesOf, dataUrl, imageClick, bannerCalls, noticeMessages, injections,
  withStore, diskRecords, diskIds,
};
