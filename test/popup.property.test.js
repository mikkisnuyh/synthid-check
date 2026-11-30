"use strict";

const { test, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { JSDOM } = require("jsdom");
const { fc, runs } = require("./helpers/fc");

const readPopup = (p) => readFileSync(join(__dirname, "../src/popup", p), "utf8");
const POPUP_HTML = readPopup("popup.html");
const POPUP_JS = readPopup("popup.js");
const POPUP_CSS = readPopup("popup.css");
const POPUP_HTML_WITH_CSS = POPUP_HTML.replace(
  '<link rel="stylesheet" href="popup.css">',
  `<style>${POPUP_CSS}</style>`,
);

const CORNERS = ["top-right", "bottom-right", "top-left", "bottom-left"];
const DEFAULTS = { openInForeground: true, dropZone: true, dropZoneCorner: "top-right" };
const ALL_ORIGINS = ["<all_urls>"];
const SYNTHID_ORIGINS = ["https://synthid.com/*"];

const activeClosers = new Set();
afterEach(() => {
  for (const close of activeClosers) {
    try { close(); } catch {}
  }
  activeClosers.clear();
});

const flushMicrotasks = () => new Promise((r) => setImmediate(r));
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const clone = (v) => JSON.parse(JSON.stringify(v));

function createPopupEnv(opts = {}) {
  const dom = new JSDOM(opts.withCss ? POPUP_HTML_WITH_CSS : POPUP_HTML, {
    url: "moz-extension://test-uuid/src/popup/popup.html",
    runScripts: "outside-only",
  });
  const w = dom.window;
  const origClose = w.close.bind(w);
  const cleanup = () => {
    activeClosers.delete(cleanup);
    try { origClose(); } catch {}
  };
  activeClosers.add(cleanup);

  const calls = {
    closed: 0,
    syncGets: [],
    syncSets: [],
    permContains: [],
    permRequests: [],
    tabsQueries: [],
    tabsCreates: [],
    sendMessages: [],
    getPlatformInfo: 0,
    cmdGetAll: 0,
    cmdUpdates: [],
    cmdResets: [],
  };
  w.close = () => { calls.closed++; };

  const storageListeners = [];
  const cmdChangedListeners = [];
  const permAddedListeners = [];
  const permRemovedListeners = [];

  const syncData = { ...DEFAULTS, ...opts.storage };
  const commandsData = (opts.commands ?? [
    { name: "start-picker", description: "Pick media", shortcut: "Alt+Shift+S" },
    { name: "_execute_action", description: "Open menu", shortcut: "" },
  ]).map((c) => ({ ...c }));

  const canEdit = opts.canEdit ?? true;
  const state = {
    allGranted: opts.allGranted ?? true,
    synthidGranted: opts.synthidGranted ?? true,
    isMac: opts.isMac ?? false,
    syncData,
    commandsData,
  };

  const browser = {
    storage: {
      sync: {
        get: opts.storageGet ?? (async (defaults) => {
          calls.syncGets.push(defaults);
          return { ...defaults, ...state.syncData };
        }),
        set: opts.storageSet ?? (async (patch) => {
          calls.syncSets.push(patch);
          Object.assign(state.syncData, patch);
          const change = {};
          for (const [k, v] of Object.entries(patch)) change[k] = { newValue: v };
          for (const fn of storageListeners.slice()) fn(change, "sync");
        }),
      },
      onChanged: { addListener: (fn) => storageListeners.push(fn) },
    },
    permissions: {
      contains: opts.permContains ?? (async (perms) => {
        calls.permContains.push(perms);
        const origins = perms?.origins || [];
        return origins.every((o) => (o === ALL_ORIGINS[0] ? state.allGranted : o === SYNTHID_ORIGINS[0] ? state.synthidGranted : false));
      }),
      request: opts.permRequest ?? (async (perms) => {
        calls.permRequests.push(perms);
        return true;
      }),
      onAdded: { addListener: (fn) => permAddedListeners.push(fn) },
      onRemoved: { addListener: (fn) => permRemovedListeners.push(fn) },
    },
    runtime: {
      getPlatformInfo: opts.getPlatformInfo ?? (async () => {
        calls.getPlatformInfo++;
        return { os: state.isMac ? "mac" : "linux" };
      }),
      sendMessage: opts.sendMessage ?? (async (msg) => {
        calls.sendMessages.push(msg);
        return { ok: true };
      }),
    },
    tabs: {
      query: opts.tabsQuery ?? (async (q) => {
        calls.tabsQueries.push(q);
        return [{ id: 1, active: true }];
      }),
      create: opts.tabsCreate ?? (async (props) => {
        calls.tabsCreates.push(props);
        return { id: 2, ...props };
      }),
    },
    commands: {
      getAll: opts.cmdGetAll ?? (async () => {
        calls.cmdGetAll++;
        return state.commandsData.map((c) => ({ ...c }));
      }),
      ...(canEdit ? {
        update: opts.cmdUpdate ?? (async (arg) => {
          calls.cmdUpdates.push(arg);
          const found = state.commandsData.find((c) => c.name === arg.name);
          if (found) found.shortcut = arg.shortcut;
        }),
        reset: opts.cmdReset ?? (async (name) => {
          calls.cmdResets.push(name);
          const found = state.commandsData.find((c) => c.name === name);
          if (found) found.shortcut = name === "start-picker" ? "Alt+Shift+S" : "";
        }),
        onChanged: { addListener: (fn) => cmdChangedListeners.push(fn) },
      } : {}),
    },
  };

  w.browser = browser;
  if (opts.load !== false) w.eval(POPUP_JS);

  return {
    dom,
    w,
    calls,
    state,
    $: (id) => w.document.getElementById(id),
    fireStorageChange: (c, area = "sync") => storageListeners.slice().forEach((fn) => fn(c, area)),
    firePermAdded: (p = { origins: ALL_ORIGINS }) => permAddedListeners.slice().forEach((fn) => fn(p)),
    firePermRemoved: (p = { origins: ALL_ORIGINS }) => permRemovedListeners.slice().forEach((fn) => fn(p)),
    fireCmdChanged: () => cmdChangedListeners.slice().forEach((fn) => fn()),
    close: cleanup,
  };
}

// ---------------------------------------------------------------------------
// Properties
// ---------------------------------------------------------------------------

test("[2497249] [hidden] enforces display:none over flex layout rules for all hideable popup elements", () => {
  const hideableIds = ["main-view", "settings-view", "way-drag", "way-drag-off", "note", "corner-row", "shortcut-status", "access-block", "error"];
  fc.assert(
    fc.property(fc.array(fc.boolean(), { minLength: hideableIds.length, maxLength: hideableIds.length }), (flags) => {
      const env = createPopupEnv({ withCss: true });
      try {
        hideableIds.forEach((id, i) => {
          const el = env.$(id);
          el.hidden = flags[i];
          const display = env.w.getComputedStyle(el).display;
          if (flags[i]) assert.equal(display, "none", `#${id} hidden=true must compute display:none`);
          else assert.notEqual(display, "none", `#${id} hidden=false must be visible`);
        });
      } finally {
        env.close();
      }
    }),
    runs(20),
  );
});

test("[de49da0,33f1849] Pick calls permissions.request synchronously iff hasSiteAccess is false, syncs permission events, and awaits request before closing (U1b)", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.boolean(),
      fc.array(fc.record({ op: fc.constantFrom("add", "remove"), target: fc.constantFrom("all", "synthid") }), { maxLength: 5 }),
      fc.boolean(),
      fc.constantFrom("resolve-true", "resolve-false", "reject"),
      async (initialAll, changes, pickerOk, reqOutcome) => {
        let pendingContains = [];
        let pendingReq;
        const env = createPopupEnv({
          allGranted: initialAll,
          permContains: (perms) => new Promise((r) => pendingContains.push({ origins: perms.origins, resolve: r })),
          permRequest: (perms) => {
            env.calls.permRequests.push(perms);
            return new Promise((resolve, reject) => { pendingReq = { resolve, reject }; });
          },
          sendMessage: async (m) => {
            env.calls.sendMessages.push(m);
            return { ok: pickerOk };
          },
        });
        try {
          // Resolve initial check
          assert.equal(pendingContains.length, 1);
          pendingContains.shift().resolve(initialAll);
          await flushMicrotasks();

          let expectedAll = initialAll;
          // Apply interleaved permission changes with out-of-order resolution when >1 pending
          for (const ch of changes) {
            if (ch.target === "all") expectedAll = ch.op === "add";
            if (ch.op === "add") env.firePermAdded({ origins: ch.target === "all" ? ALL_ORIGINS : SYNTHID_ORIGINS });
            else env.firePermRemoved({ origins: ch.target === "all" ? ALL_ORIGINS : SYNTHID_ORIGINS });
          }
          // Resolve newest first, oldest last -> oldest must NOT overwrite newest!
          const latestVal = expectedAll;
          const allChecks = pendingContains.splice(0);
          if (allChecks.length >= 2) {
            allChecks[allChecks.length - 1].resolve(latestVal);
            await flushMicrotasks();
            for (let i = 0; i < allChecks.length - 1; i++) allChecks[i].resolve(!latestVal);
            await flushMicrotasks();
          } else if (allChecks.length === 1) {
            allChecks[0].resolve(latestVal);
            await flushMicrotasks();
          }

          const reqBefore = env.calls.permRequests.length;
          env.$("pick").click();
          // Must have called permissions.request SYNCHRONOUSLY before any await if !expectedAll
          assert.equal(env.calls.permRequests.length, reqBefore + (expectedAll ? 0 : 1));

          await flushMicrotasks();
          if (pickerOk) {
            if (!expectedAll) {
              assert.equal(env.calls.closed, 0, "must keep popup open while permission prompt is pending");
              if (reqOutcome === "resolve-true") pendingReq.resolve(true);
              else if (reqOutcome === "resolve-false") pendingReq.resolve(false);
              else pendingReq.reject(new Error("denied"));
              await flushMicrotasks();
            }
            assert.equal(env.calls.closed, 1);
          } else {
            if (!expectedAll) {
              pendingReq.resolve(false);
              await flushMicrotasks();
            }
            assert.equal(env.calls.closed, 0);
            assert.equal(env.$("note").hidden, false);
            assert.equal(env.$("pick").disabled, false);
          }
        } finally {
          env.close();
        }
      },
    ),
    runs(25),
  );
});

test("[b797523,33f1849] toggling dropZone persists to sync storage, sends synthid:syncDropZone, and reports failures in #error (B9)", async () => {
  const outcomeArb = fc.constantFrom("ok-true", "ok-false", "reply-null", "send-reject", "set-reject");
  await fc.assert(
    fc.asyncProperty(fc.boolean(), outcomeArb, async (nextChecked, outcome) => {
      const env = createPopupEnv({
        storage: { dropZone: !nextChecked },
        storageSet: async (patch) => {
          env.calls.syncSets.push(patch);
          if (outcome === "set-reject") throw new Error("quota exceeded");
          Object.assign(env.state.syncData, patch);
        },
        sendMessage: async (msg) => {
          env.calls.sendMessages.push(msg);
          if (outcome === "send-reject") throw new Error("bg gone");
          if (outcome === "reply-null") return null;
          return { ok: outcome === "ok-true" };
        },
      });
      try {
        await flushMicrotasks();
        env.$("settings").click();
        env.$("dropZone").checked = nextChecked;
        env.$("dropZone").dispatchEvent(new env.w.Event("change", { bubbles: true }));
        assert.equal(env.$("corner-row").hidden, !nextChecked);

        await flushMicrotasks();
        await flushMicrotasks();

        assert.deepEqual(clone(env.calls.syncSets), [{ dropZone: nextChecked }]);
        if (outcome === "set-reject") {
          assert.equal(env.calls.sendMessages.length, 0);
          assert.equal(env.$("error").hidden, false);
        } else {
          assert.deepEqual(clone(env.calls.sendMessages), [{ type: "synthid:syncDropZone" }]);
          const expectErr = outcome !== "ok-true";
          assert.equal(env.$("error").hidden, !expectErr);
          if (expectErr) assert.ok(env.$("error").textContent.length > 0);
        }
      } finally {
        env.close();
      }
    }),
    runs(20),
  );
});

test("[1c78385,1b0b244,bf5e325] settings normalize invalid corners, update via sync storage.onChanged deltas, avoid optimistic cache writes, and re-read on in-flight change", async () => {
  const cornerInputArb = fc.oneof(fc.constantFrom(...CORNERS), fc.string({ maxLength: 12 }), fc.constantFrom(null, undefined, 123));
  const norm = (c) => (CORNERS.includes(c) ? c : "top-right");

  await fc.assert(
    fc.asyncProperty(
      cornerInputArb,
      fc.boolean(),
      fc.boolean(),
      cornerInputArb,
      fc.constantFrom("sync", "local"),
      async (initCorner, initZone, initFg, changedCorner, changeArea) => {
        const pendingGets = [];
        const env = createPopupEnv({
          load: false,
          storageGet: (defaults) => {
            env.calls.syncGets.push(defaults);
            return new Promise((r) => pendingGets.push(r));
          },
          storageSet: async () => { throw new Error("write failed"); },
        });
        try {
          env.w.eval(POPUP_JS);
          // While initial loadSettings is in-flight, fire a sync change to test in-flight re-read
          assert.equal(pendingGets.length, 1);
          env.fireStorageChange({ dropZoneCorner: { newValue: changedCorner } }, "sync");
          assert.equal(pendingGets.length, 2, "sync change during first read triggers a re-read");

          // Resolve the second (newer) read first, then the stale first read
          pendingGets[1]({ openInForeground: initFg, dropZone: initZone, dropZoneCorner: changedCorner });
          await flushMicrotasks();
          pendingGets[0]({ openInForeground: !initFg, dropZone: !initZone, dropZoneCorner: initCorner });
          await flushMicrotasks();

          const expectedCorner = norm(changedCorner);
          assert.equal(env.$("corner").textContent, expectedCorner);
          assert.equal(env.$("dropZoneCorner").value, expectedCorner);
          assert.equal(env.$("dropZone").checked, initZone);
          assert.equal(env.$("openInForeground").checked, initFg);
          assert.equal(env.$("way-drag").hidden, !initZone);
          assert.equal(env.$("corner-row").hidden, !initZone);
          assert.equal(env.$("way-drag-off").hidden, initZone);

          // Failed storage.sync.set must not mutate settingsCache: returning to settings keeps cached values
          env.$("settings").click();
          env.$("openInForeground").checked = !initFg;
          env.$("openInForeground").dispatchEvent(new env.w.Event("change", { bubbles: true }));
          await flushMicrotasks();
          assert.equal(env.$("error").hidden, false);
          env.$("back").click();
          env.$("settings").click();
          assert.equal(env.$("openInForeground").checked, initFg, "cache unchanged after failed set");

          // Delta update in changeArea: only "sync" updates DOM/cache; undefined resets to default
          env.fireStorageChange({ dropZone: { newValue: undefined }, dropZoneCorner: { newValue: initCorner } }, changeArea);
          if (changeArea === "sync") {
            assert.equal(env.$("dropZone").checked, true);
            assert.equal(env.$("corner").textContent, norm(initCorner));
          } else {
            assert.equal(env.$("dropZone").checked, initZone);
            assert.equal(env.$("corner").textContent, expectedCorner);
          }
        } finally {
          env.close();
        }
      },
    ),
    runs(20),
  );
});

test("[33f1849] out-of-order storage, access, and commands responses never overwrite newer renders (U1)", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom(...CORNERS),
      fc.constantFrom(...CORNERS),
      fc.boolean(),
      fc.boolean(),
      fc.stringMatching(/^[A-Z]$/),
      fc.stringMatching(/^[A-Z]$/),
      async (c1, c2, a1, a2, k1, k2) => {
        fc.pre(c1 !== c2 && a1 !== a2 && k1 !== k2);
        const gets = [];
        const accessChecks = [];
        const cmdGets = [];
        let accessStage = 0;

        const env = createPopupEnv({
          storageGet: () => new Promise((r) => gets.push(r)),
          permContains: (perms) => new Promise((r) => accessChecks.push({ origins: perms.origins, resolve: r })),
          cmdGetAll: () => new Promise((r) => cmdGets.push(r)),
        });
        try {
          // 1) storage.sync.get: load #1 at startup, load #2 via settings view open
          assert.equal(gets.length, 1);
          env.$("settings").click();
          assert.equal(gets.length, 2);
          // Resolve #2 first, #1 second
          gets[1]({ openInForeground: true, dropZone: true, dropZoneCorner: c2 });
          await flushMicrotasks();
          gets[0]({ openInForeground: false, dropZone: false, dropZoneCorner: c1 });
          await flushMicrotasks();
          assert.equal(env.$("corner").textContent, c2);
          assert.equal(env.$("dropZone").checked, true);

          // 2) renderAccess: initial renderAccess started on settings click (2 calls: ALL, SYNTHID);
          // trigger a 2nd renderAccess via permissions.onAdded (need accessLoaded=true first or restore click)
          // Wait: accessChecks[0] is refreshSiteAccess(); [1],[2] are first renderAccess.
          // Resolve first renderAccess to flip accessLoaded=true, then trigger two overlapping via permAdded + restore
          accessChecks[0].resolve(true);
          accessChecks[1].resolve(a1);
          accessChecks[2].resolve(true);
          await flushMicrotasks();
          assert.equal(env.$("access-block").hidden, a1);

          // Now fire two permission events back to back -> two overlapping renderAccess calls!
          const startIdx = accessChecks.length;
          env.firePermAdded({ origins: ALL_ORIGINS });
          env.firePermRemoved({ origins: ALL_ORIGINS });
          // Each event fires refreshSiteAccess (1 call) + renderAccess (2 calls) = 3 calls each = 6 calls
          const r1All = accessChecks[startIdx + 1];
          const r1Syn = accessChecks[startIdx + 2];
          const r2All = accessChecks[startIdx + 4];
          const r2Syn = accessChecks[startIdx + 5];
          // Resolve r2 (newer) FIRST with a2, then r1 (older) LAST with !a2
          r2All.resolve(a2);
          r2Syn.resolve(true);
          await flushMicrotasks();
          r1All.resolve(!a2);
          r1Syn.resolve(true);
          await flushMicrotasks();
          assert.equal(env.$("access-block").hidden, a2, "stale renderAccess must not win");

          // 3) refreshCommands: resolve first to set cmdsLoaded=true, then trigger two overlapping
          cmdGets[0]([{ name: "start-picker", shortcut: `Ctrl+${k1}` }]);
          await flushMicrotasks();
          env.fireCmdChanged();
          env.fireCmdChanged();
          assert.equal(cmdGets.length, 3);
          cmdGets[2]([{ name: "start-picker", shortcut: `Ctrl+${k2}` }]);
          await flushMicrotasks();
          cmdGets[1]([{ name: "start-picker", shortcut: `Ctrl+${k1}` }]);
          await flushMicrotasks();
          const kbds = Array.from(env.w.document.querySelectorAll(".shortcut-row button.keys kbd")).map((k) => k.textContent);
          assert.deepEqual(kbds, ["Ctrl", k2]);
          void accessStage;
        } finally {
          env.close();
        }
      },
    ),
    runs(15),
  );
});

test("[eb9f015] shortcut recorder maps printable layout keys, code fallbacks, modifier limits, and Mac vs non-Mac modifiers accurately", async () => {
  const keySpecs = [
    // Printable AZERTY/QWERTZ/Dvorak layout keys (key wins over code)
    { key: "a", code: "KeyQ", expected: "A" },
    { key: "z", code: "KeyY", expected: "Z" },
    { key: "7", code: "Digit7", expected: "7" },
    // Non-ASCII Option-modified key falls back to code
    { key: "å", code: "KeyA", expected: "A" },
    { key: "é", code: "Digit2", expected: "2" },
    // Special allowed codes
    { key: " ", code: "Space", expected: "Space" },
    { key: ",", code: "Comma", expected: "Comma" },
    { key: ".", code: "Period", expected: "Period" },
    { key: "ArrowUp", code: "ArrowUp", expected: "Up" },
    { key: "F5", code: "F5", expected: "F5" },
    { key: "Delete", code: "Delete", expected: "Delete" },
    // Disallowed keys
    { key: "Enter", code: "Enter", expected: null },
    { key: "Tab", code: "Tab", expected: null },
    // Pure modifier / AltGraph (ignored completely)
    { key: "Control", code: "ControlLeft", ignored: true },
    { key: "AltGraph", code: "AltRight", ignored: true },
  ];

  await fc.assert(
    fc.asyncProperty(
      fc.boolean(),
      fc.constantFrom(...keySpecs),
      fc.boolean(),
      fc.boolean(),
      fc.boolean(),
      fc.boolean(),
      async (isMac, spec, ctrlKey, altKey, shiftKey, metaKey) => {
        const env = createPopupEnv({ isMac });
        try {
          env.$("settings").click();
          await flushMicrotasks();
          env.w.document.querySelector(".shortcut-row button.keys").click();

          const ev = new env.w.KeyboardEvent("keydown", {
            key: spec.key,
            code: spec.code,
            ctrlKey,
            altKey,
            shiftKey,
            metaKey,
            bubbles: true,
            cancelable: true,
          });
          env.w.document.dispatchEvent(ev);
          await flushMicrotasks();

          if (spec.ignored) {
            assert.equal(env.calls.cmdUpdates.length, 0);
            assert.equal(ev.defaultPrevented, false);
            return;
          }
          assert.equal(ev.defaultPrevented, true);

          // Reference model of buildShortcut
          let validShortcut = null;
          if (spec.expected && !(metaKey && !isMac)) {
            const mods = [];
            if (isMac && metaKey) mods.push("Command");
            if (ctrlKey) mods.push(isMac ? "MacCtrl" : "Ctrl");
            if (altKey) mods.push("Alt");
            const hasPrimary = mods.length > 0;
            if (shiftKey) mods.push("Shift");
            if (mods.length <= 2 && (hasPrimary || /^F\d+$/.test(spec.expected))) {
              validShortcut = [...mods, spec.expected].join("+");
            }
          }

          if (validShortcut) {
            assert.deepEqual(clone(env.calls.cmdUpdates), [{ name: "start-picker", shortcut: validShortcut }]);
          } else {
            assert.equal(env.calls.cmdUpdates.length, 0);
            assert.equal(env.$("shortcut-status").hidden, false);
            assert.match(env.$("shortcut-status").textContent, /Esc cancels\.$/);
          }
        } finally {
          env.close();
        }
      },
    ),
    runs(30),
  );
});

test("[eb9f015] recording ignores key repeat and overlapping saves, and recovers cleanly when commands.update throws synchronously", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 1, max: 5 }),
      fc.constantFrom("sync-throw", "async-reject"),
      async (repeatCount, failMode) => {
        let pendingResolve;
        let attempt = 0;
        const env = createPopupEnv({
          cmdUpdate: (arg) => {
            attempt++;
            env.calls.cmdUpdates.push(arg);
            if (attempt === 1 && failMode === "sync-throw") throw new Error("bad schema");
            if (attempt === 1 && failMode === "async-reject") return Promise.reject(new Error("rejected"));
            return new Promise((r) => { pendingResolve = r; });
          },
        });
        try {
          env.$("settings").click();
          await flushMicrotasks();
          env.w.document.querySelector(".shortcut-row button.keys").click();

          // Repeat events must be ignored
          for (let i = 0; i < repeatCount; i++) {
            env.w.document.dispatchEvent(new env.w.KeyboardEvent("keydown", {
              key: "a", code: "KeyA", ctrlKey: true, repeat: true, bubbles: true, cancelable: true,
            }));
          }
          assert.equal(env.calls.cmdUpdates.length, 0);

          // First save fails (sync throw or async reject) -> saving resets to false, error shown
          env.w.document.dispatchEvent(new env.w.KeyboardEvent("keydown", {
            key: "a", code: "KeyA", ctrlKey: true, bubbles: true, cancelable: true,
          }));
          await flushMicrotasks();
          assert.equal(env.calls.cmdUpdates.length, 1);
          assert.equal(env.$("shortcut-status").hidden, false);

          // Second save starts and stays pending -> overlapping third keydown must be ignored
          env.w.document.dispatchEvent(new env.w.KeyboardEvent("keydown", {
            key: "b", code: "KeyB", ctrlKey: true, bubbles: true, cancelable: true,
          }));
          await flushMicrotasks();
          env.w.document.dispatchEvent(new env.w.KeyboardEvent("keydown", {
            key: "c", code: "KeyC", ctrlKey: true, bubbles: true, cancelable: true,
          }));
          await flushMicrotasks();
          assert.equal(env.calls.cmdUpdates.length, 2, "overlapping save ignored while saving=true");

          pendingResolve();
          await flushMicrotasks();
        } finally {
          env.close();
        }
      },
    ),
    runs(15),
  );
});

test("[eb9f015,33f1849] outside pointerdown defers shortcut patch until pointerup, pointercancel, window blur, or 300ms fallback while ignoring button blur (U2b)", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom("pointerup", "pointercancel", "window-blur", "timeout"),
      fc.boolean(),
      async (endSignal, sendButtonBlur) => {
        const env = createPopupEnv();
        try {
          env.$("settings").click();
          await flushMicrotasks();
          const row = env.w.document.querySelector(".shortcut-row");
          const keysBtn = row.querySelector("button.keys");
          keysBtn.click();
          assert.equal(row.classList.contains("recording"), true);

          // Outside pointerdown on #back -> recording stops logically, but row stays visually intact until endSignal
          env.$("back").dispatchEvent(new env.w.MouseEvent("pointerdown", { bubbles: true }));
          assert.equal(row.classList.contains("recording"), true, "deferred so clicked button isn't detached before click");

          if (sendButtonBlur) {
            keysBtn.dispatchEvent(new env.w.FocusEvent("blur", { bubbles: false }));
            await tick(10);
            assert.equal(row.classList.contains("recording"), true, "button blur must not prematurely finish patch");
          }

          if (endSignal === "pointerup") {
            env.w.dispatchEvent(new env.w.MouseEvent("pointerup", { bubbles: true }));
            await tick(5);
          } else if (endSignal === "pointercancel") {
            env.w.dispatchEvent(new env.w.Event("pointercancel", { bubbles: true }));
            await tick(5);
          } else if (endSignal === "window-blur") {
            env.w.dispatchEvent(new env.w.FocusEvent("blur"));
            await tick(5);
          } else {
            await tick(320);
          }
          assert.equal(row.classList.contains("recording"), false, `row cleared after ${endSignal}`);
          assert.notEqual(keysBtn.textContent, "Press keys…");
        } finally {
          env.close();
        }
      },
    ),
    runs(12),
  );
});

test("[33f1849] a late shortcut save cannot stop a newer recording or overwrite its status (U2a)", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom("toggle-off", "outside-pointer", "back", "switch-other"),
      fc.boolean(),
      async (interruption, lateReject) => {
        let settleUpdate;
        const env = createPopupEnv({
          cmdUpdate: (arg) => {
            env.calls.cmdUpdates.push(arg);
            return new Promise((resolve, reject) => {
              settleUpdate = () => (lateReject ? reject(new Error("late failure")) : resolve());
            });
          },
        });
        try {
          env.$("settings").click();
          await flushMicrotasks();
          const rows = Array.from(env.w.document.querySelectorAll(".shortcut-row"));
          rows[0].querySelector("button.keys").click();

          env.w.document.dispatchEvent(new env.w.KeyboardEvent("keydown", {
            key: "a", code: "KeyA", ctrlKey: true, bubbles: true, cancelable: true,
          }));
          await flushMicrotasks();
          assert.equal(env.calls.cmdUpdates.length, 1);

          if (interruption === "toggle-off") {
            rows[0].querySelector("button.keys").click();
          } else if (interruption === "outside-pointer") {
            env.$("settings-view").dispatchEvent(new env.w.MouseEvent("pointerdown", { bubbles: true }));
            env.w.dispatchEvent(new env.w.MouseEvent("pointerup", { bubbles: true }));
            await tick(5);
          } else if (interruption === "back") {
            env.$("back").click();
          } else {
            rows[1].querySelector("button.keys").click();
          }

          settleUpdate();
          await flushMicrotasks();

          if (interruption === "switch-other") {
            assert.equal(rows[1].classList.contains("recording"), true, "late save must not stop newer recording");
            assert.equal(rows[1].querySelector("button.keys").textContent, "Press keys…");
          } else {
            assert.equal(rows[0].classList.contains("recording"), false);
          }
          assert.equal(env.$("shortcut-status").hidden, true, "late rejection must not show stale error");
        } finally {
          env.close();
        }
      },
    ),
    runs(15),
  );
});

test(
  "[bf5e325] at most one shortcut row has .recording after pointerdown+pointerup+click switches to another row",
  async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 0, max: 1 }), { minLength: 2, maxLength: 8 }),
        async (rowIndices) => {
          const env = createPopupEnv();
          try {
            env.$("settings").click();
            await flushMicrotasks();
            const keysBtns = () => Array.from(env.w.document.querySelectorAll(".shortcut-row button.keys"));
            for (const idx of rowIndices) {
              const btn = keysBtns()[idx];
              btn.dispatchEvent(new env.w.MouseEvent("pointerdown", { bubbles: true }));
              btn.dispatchEvent(new env.w.MouseEvent("pointerup", { bubbles: true }));
              btn.click();
              const recordingRows = env.w.document.querySelectorAll(".shortcut-row.recording");
              assert.ok(recordingRows.length <= 1, `expected <=1 recording row, got ${recordingRows.length}`);
            }
            await tick(10);
            const recordingRows = env.w.document.querySelectorAll(".shortcut-row.recording");
            assert.ok(recordingRows.length <= 1, `after timers, expected <=1 recording row, got ${recordingRows.length}`);
          } finally {
            env.close();
          }
        },
      ),
      runs(15),
    );
  },
);

test("[a057379] Escape closes Settings iff Settings is open, event not defaultPrevented, and not recording; Back cancels recording", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.boolean(),
      fc.boolean(),
      fc.boolean(),
      fc.boolean(),
      async (inSettings, isRecording, defaultPrevented, leaveViaBack) => {
        const env = createPopupEnv();
        try {
          if (inSettings) {
            env.$("settings").click();
            await flushMicrotasks();
            if (isRecording) env.w.document.querySelector(".shortcut-row button.keys").click();
          }

          if (leaveViaBack && inSettings) {
            env.$("back").click();
            assert.equal(env.$("settings-view").hidden, true);
            assert.equal(env.$("main-view").hidden, false);
            if (isRecording) {
              assert.equal(env.w.document.querySelectorAll(".shortcut-row.recording").length, 0);
            }
            return;
          }

          const ev = new env.w.KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true });
          if (defaultPrevented) ev.preventDefault();
          env.w.document.dispatchEvent(ev);

          if (inSettings && isRecording) {
            assert.equal(env.$("settings-view").hidden, false, "Escape while recording stays in Settings");
            assert.equal(env.w.document.querySelectorAll(".shortcut-row.recording").length, 0, "Escape cancels recording");
          } else if (inSettings && !defaultPrevented) {
            assert.equal(env.$("settings-view").hidden, true, "Escape closes Settings");
            assert.equal(env.$("main-view").hidden, false);
          } else {
            assert.equal(env.$("settings-view").hidden, !inSettings);
          }
        } finally {
          env.close();
        }
      },
    ),
    runs(20),
  );
});

test("[5da1130] without commands.update (Chrome), shortcut rows omit edit buttons and open chrome://extensions/shortcuts", async () => {
  const cmdArb = fc.shuffledSubarray([
    { name: "_execute_action", description: "Open menu", shortcut: "" },
    { name: "start-picker", description: "Pick media", shortcut: "Alt+Shift+S" },
    { name: "extra-cmd", description: "Extra action", shortcut: "Ctrl+E" },
  ], { minLength: 1, maxLength: 3 });

  await fc.assert(
    fc.asyncProperty(cmdArb, fc.boolean(), async (cmds, createFails) => {
      const env = createPopupEnv({
        canEdit: false,
        commands: cmds,
        tabsCreate: async (props) => {
          env.calls.tabsCreates.push(props);
          if (createFails) throw new Error("blocked");
          return { id: 9 };
        },
      });
      try {
        env.$("settings").click();
        await flushMicrotasks();

        const rows = Array.from(env.w.document.querySelectorAll(".shortcut-row"));
        assert.equal(rows.length, cmds.length);
        for (const row of rows) {
          const btns = row.querySelectorAll("button");
          assert.equal(btns.length, 1, "no reset/remove buttons without commands.update");
        }
        // Check ordering: start-picker before _execute_action before others
        const names = rows.map((r) => r.querySelector(".shortcut-name").textContent);
        const rank = (label) => (label === "Pick media" ? 0 : label === "Open menu" ? 1 : 2);
        for (let i = 1; i < names.length; i++) {
          assert.ok(rank(names[i - 1]) <= rank(names[i]), `unexpected order: ${names}`);
        }

        rows[0].querySelector("button.keys").click();
        await flushMicrotasks();
        assert.deepEqual(clone(env.calls.tabsCreates), [{ url: "chrome://extensions/shortcuts" }]);
        assert.equal(env.calls.closed, createFails ? 0 : 1);
        assert.equal(env.$("error").hidden, !createFails);
      } finally {
        env.close();
      }
    }),
    runs(18),
  );
});

test("[33f1849] #error sits outside both views and Open synthid.com reports failures without closing (U4)", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.boolean(),
      fc.boolean(),
      fc.string({ minLength: 1, maxLength: 30 }),
      async (startInSettings, createFails, errMsg) => {
        const env = createPopupEnv({
          withCss: true,
          tabsCreate: async (props) => {
            env.calls.tabsCreates.push(props);
            if (createFails) throw new Error(errMsg);
            return { id: 5 };
          },
        });
        try {
          const errEl = env.$("error");
          assert.equal(env.$("main-view").contains(errEl), false);
          assert.equal(env.$("settings-view").contains(errEl), false);

          if (startInSettings) {
            env.$("settings").click();
            await flushMicrotasks();
            // Trigger an error in settings (failed storage set) and switch back to main
            env.w.browser.storage.sync.set = async () => { throw new Error(errMsg); };
            env.$("openInForeground").dispatchEvent(new env.w.Event("change", { bubbles: true }));
            await flushMicrotasks();
            assert.equal(errEl.hidden, false);
            assert.notEqual(env.w.getComputedStyle(errEl).display, "none");
            env.$("back").click();
            assert.notEqual(env.w.getComputedStyle(errEl).display, "none", "error remains visible in main view");
          } else {
            env.$("open-site").click();
            await flushMicrotasks();
            assert.deepEqual(clone(env.calls.tabsCreates), [{ url: "https://synthid.com/" }]);
            assert.equal(env.calls.closed, createFails ? 0 : 1);
            assert.equal(errEl.hidden, !createFails);
            if (createFails) assert.equal(errEl.textContent, errMsg);
          }
        } finally {
          env.close();
        }
      },
    ),
    runs(20),
  );
});

test("[bf5e325] Settings IPCs are deferred until Settings opens, and window focus refreshes commands only when Settings is open and idle", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.constantFrom("focus", "cmdChanged", "permChanged"), { maxLength: 6 }),
      fc.boolean(),
      async (preEvents, focusWhileRecording) => {
        const env = createPopupEnv();
        try {
          await flushMicrotasks();
          // Before opening Settings: only sync.get + contains(ALL)
          assert.equal(env.calls.getPlatformInfo, 0);
          assert.equal(env.calls.cmdGetAll, 0);
          assert.equal(env.calls.permContains.length, 1);

          for (const ev of preEvents) {
            if (ev === "focus") env.w.dispatchEvent(new env.w.Event("focus"));
            else if (ev === "cmdChanged") env.fireCmdChanged();
            else env.firePermAdded();
          }
          await flushMicrotasks();
          assert.equal(env.calls.getPlatformInfo, 0);
          assert.equal(env.calls.cmdGetAll, 0);
          // permChanged calls refreshSiteAccess() (1 call), NOT renderAccess() (which checks SYNTHID too)
          assert.equal(env.calls.permContains.some((p) => p.origins.includes(SYNTHID_ORIGINS[0])), false);

          // Open Settings -> triggers Settings IPCs once
          env.$("settings").click();
          await flushMicrotasks();
          assert.equal(env.calls.getPlatformInfo, 1);
          assert.equal(env.calls.cmdGetAll, 1);
          assert.equal(env.calls.permContains.some((p) => p.origins.includes(SYNTHID_ORIGINS[0])), true);

          if (focusWhileRecording) {
            env.w.document.querySelector(".shortcut-row button.keys").click();
          }
          const cmdsBeforeFocus = env.calls.cmdGetAll;
          env.w.dispatchEvent(new env.w.Event("focus"));
          await flushMicrotasks();
          assert.equal(env.calls.cmdGetAll, cmdsBeforeFocus + (focusWhileRecording ? 0 : 1));
        } finally {
          env.close();
        }
      },
    ),
    runs(18),
  );
});

test("[1c78385,1b0b244] access-block visibility and message accurately reflect (hasAll, hasSynthid) permissions", async () => {
  await fc.assert(
    fc.asyncProperty(fc.boolean(), fc.boolean(), fc.boolean(), async (hasAll, hasSynthid, restoreGrantsAll) => {
      const env = createPopupEnv({
        allGranted: hasAll,
        synthidGranted: hasSynthid,
        permRequest: async () => {
          env.calls.permRequests.push(ALL_ORIGINS);
          if (restoreGrantsAll) env.state.allGranted = true;
          return restoreGrantsAll;
        },
      });
      try {
        env.$("settings").click();
        await flushMicrotasks();

        assert.equal(env.$("access-block").hidden, hasAll && hasSynthid);
        if (!hasAll) assert.match(env.$("access-status").textContent, /Website access is off/);
        else if (!hasSynthid) assert.match(env.$("access-status").textContent, /synthid\.com is off/);

        if (!(hasAll && hasSynthid)) {
          env.$("restore").click();
          await flushMicrotasks();
          assert.equal(env.calls.permRequests.length, 1);
          assert.equal(env.$("access-block").hidden, env.state.allGranted && hasSynthid);
        }
      } finally {
        env.close();
      }
    }),
    runs(12),
  );
});
