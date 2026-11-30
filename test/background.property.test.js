"use strict";

// Bug-regression properties for src/background.js: every bug fixed in the background event page, restated as an
// invariant over generated inputs (event interleavings, latencies, sizes, chunkings, senders, browser flavours).
// The background runs in a vm context against a mock `browser` (test/helpers/background-harness.js), so runs are
// few and every generator is capped. Stubbed MAX_BYTES keeps size properties tiny.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { fc, runs: fcRuns } = require("./helpers/fc");
const H = require("./helpers/background-harness");

const { ALL_URLS, SYNTHID_URL, POPUP_URL, EXT_ID, EXT_BASE, PAGE_URL, PICKER_JS, DROP_ZONE_JS, NOTHING_FOUND } = H;
// Few runs (every run builds a vm context), and the failing assertion in the report.
const runs = (n) => ({ ...fcRuns(n), includeErrorInReport: true });
const MEDIA_CONTEXTS = new Set(["image", "video", "audio"]);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const media = (url, kind = "image") => ({ kind, url, isBlob: /^blob:/i.test(url), isMediaSource: false });
const pngResponse = (bytes, headers = {}) =>
  new Response(Uint8Array.from(bytes), { status: 200, headers: { "content-type": "image/png", ...headers } });
// A Chrome worker receives a structured clone of the page's ArrayBuffer, made in its own realm.
const intoRealm = (env, buffer) => new (vm.runInContext("Uint8Array", env.context))(new Uint8Array(buffer)).buffer;
const nonEmptyBytes = fc.uint8Array({ minLength: 1, maxLength: 16 });
// A body stream that serves `sizes` as chunks, counting pulls and noticing cancellation.
function chunkedBody(sizes) {
  const stats = { pulls: 0, cancelled: false, closed: false };
  let i = 0;
  const stream = new ReadableStream({
    pull(c) {
      stats.pulls++;
      if (i >= sizes.length) { stats.closed = true; return c.close(); }
      const n = sizes[i];
      c.enqueue(new Uint8Array(n).fill(i++ & 0xff));
    },
    cancel() { stats.cancelled = true; },
  });
  return { stream, stats };
}
const concatChunks = (sizes) => sizes.flatMap((n, i) => new Array(n).fill(i & 0xff));
// Index of the chunk whose read pushes the running total past `max`, or -1.
function crossingIndex(sizes, max) {
  let total = 0;
  for (let i = 0; i < sizes.length; i++) if ((total += sizes[i]) > max) return i;
  return -1;
}
// What a content-length header says, if anything: absent, honest, lying low, or lying high.
const contentLengthOf = (mode, total, max) =>
  mode === "none" ? undefined : mode === "honest" ? total : mode === "low" ? Math.floor(total / 2) : max + 1 + total;
const lengthModes = fc.constantFrom("none", "honest", "low", "high");
const chunkSizes = fc.array(fc.integer({ min: 0, max: 40 }), { maxLength: 8 });

// ---------------------------------------------------------------------------------------------------------------
// Menus

test("[9455e00] any interleaving of install/startup menu rebuilds ends with exactly the two items, never a duplicate", async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(fc.record({ kind: fc.constantFrom("install", "startup"), gap: fc.nat({ max: 3 }) }), { minLength: 1, maxLength: 5 }),
    fc.array(fc.nat({ max: 4 }), { minLength: 5, maxLength: 5 }),
    async (events, latencies) => {
      const env = await H.loadBackground();
      let n = 0;
      env.removeAllDelay = () => H.ticks(latencies[n++ % latencies.length]);
      for (const e of events) {
        if (e.kind === "install") env.events.onInstalled.fire({ reason: "update" });
        else env.events.onStartup.fire();
        await H.ticks(e.gap);
      }
      await H.waitFor(() => env.calls.menusCreate.length === 2 * events.length, "every rebuild");
      await H.ticks(3);
      assert.deepEqual(env.calls.menusDuplicate, []);
      assert.deepEqual([...env.menuIds].sort(), ["check-media", "find-media"]);
      assert.equal(env.calls.menusRemoveAll, events.length);
      assert.equal(env.calls.consoleWarn.filter((w) => /creating menus/.test(w[0])).length, 0);
    }), runs(20));
});

const CONTEXTS = ["all", "audio", "bookmark", "browser_action", "editable", "frame", "image", "link", "page",
  "page_action", "password", "selection", "tab", "tools_menu", "video"];
test("[15b173f] for any menu contexts the fallback item is shown exactly when no media context is present (menuIds ignored)", async () => {
  await fc.assert(fc.asyncProperty(
    fc.boolean(),
    fc.array(fc.record({
      contexts: fc.subarray(CONTEXTS, { maxLength: 5 }),
      menuIds: fc.subarray(["check-media", "find-media"]),
    }), { minLength: 1, maxLength: 6 }),
    async (chrome, shows) => {
      const env = await H.loadBackground({ chrome });
      for (const [i, show] of shows.entries()) {
        env.events.menusOnShown.fire({ contexts: show.contexts, menuIds: show.menuIds }, H.sourceTab());
        if (chrome) continue; // contextMenus has no onShown: nothing to listen to, and the script still loads
        await H.waitFor(() => env.calls.menusRefresh === i + 1, "refresh");
        const visible = !show.contexts.some((c) => MEDIA_CONTEXTS.has(c));
        assert.deepEqual(H.plain(env.calls.menusUpdate[i]), { id: "find-media", props: { visible } });
      }
      await H.ticks(2);
      assert.equal(env.calls.menusUpdate.length, chrome ? 0 : shows.length);
    }), runs(20));
});

// ---------------------------------------------------------------------------------------------------------------
// Site access

const userAction = fc.oneof(
  fc.record({
    type: fc.constant("click"),
    menuItemId: fc.constantFrom("check-media", "find-media", "something-else"),
    src: fc.constantFrom("none", "http", "data", "blob"),
    frameId: fc.constantFrom(0, 7),
    tabId: fc.constantFrom(5, -1, null),
  }),
  fc.record({ type: fc.constant("command"), name: fc.constantFrom("start-picker", "_execute_action"), withTab: fc.boolean() }),
);
const SRC = { none: undefined, http: "https://cdn.example.com/x.png", data: H.dataUrl([1, 2, 3]), blob: "blob:https://example.com/b" };
test("[de49da0][6c55fea][86235bf] every user action asks for all-sites access once, synchronously, exactly when the cache says it is missing, and goes on whatever the answer", async () => {
  await fc.assert(fc.asyncProperty(
    fc.boolean(),
    fc.array(fc.constantFrom(ALL_URLS, "*://*/*", "https://cdn.example.com/*"), { maxLength: 3 }),
    fc.constantFrom("grant", "decline", "reject", "throw"),
    fc.array(userAction, { minLength: 1, maxLength: 4 }),
    async (initiallyGranted, toggles, answer, actions) => {
      const env = await H.loadBackground({ allSites: initiallyGranted });
      env.addTab(H.sourceTab());
      env.addTab({ id: 9, active: true }); // the active tab, for a shortcut without a tab
      env.browser.permissions.request = (perms) => {
        env.calls.permissionsRequest.push({ perms, synchronous: env.inListener });
        if (answer === "throw") throw new Error("permissions.request may only be called from a user input handler");
        if (answer === "reject") return Promise.reject(new Error("request failed"));
        if (answer === "grant") env.granted.add(ALL_URLS);
        return Promise.resolve(answer === "grant");
      };
      // Toggle access through the browser (the event updates the synchronous cache).
      for (const origin of toggles) {
        if (env.granted.has(origin)) { env.granted.delete(origin); env.events.permissionsOnRemoved.fire({ origins: [origin] }); }
        else { env.granted.add(origin); env.events.permissionsOnAdded.fire({ origins: [origin] }); }
        await env.settle();
      }
      let hasAll = env.granted.has(ALL_URLS) || env.granted.has("*://*/*");
      const progress = () => H.bannerCalls(env, 5).length + env.createdTabs.length + H.injections(env, PICKER_JS).length;
      for (const a of actions) {
        env.calls.permissionsRequest.length = 0;
        const before = progress(), pickers = H.injections(env, PICKER_JS).length;
        let relevant, activeId;
        if (a.type === "click") {
          const tab = a.tabId === null ? null : H.sourceTab({ id: a.tabId });
          env.click({ menuItemId: a.menuItemId, srcUrl: SRC[a.src], pageUrl: PAGE_URL, frameId: a.frameId, mediaType: "image" }, tab);
          relevant = a.menuItemId !== "something-else" && tab !== null && a.tabId >= 0;
        } else {
          // A synthid.com tab opened by an earlier action becomes the active tab, so read it now.
          activeId = (await env.browser.tabs.query({ active: true, currentWindow: true }))[0]?.id;
          env.command(a.name, a.withTab ? H.sourceTab() : undefined);
          relevant = a.name === "start-picker";
        }
        // Checked straight after the listener returned: no microtask has run yet.
        const expected = relevant && !hasAll ? [{ perms: { origins: [ALL_URLS] }, synchronous: true }] : [];
        assert.deepEqual(H.plain(env.calls.permissionsRequest), expected, JSON.stringify(a));
        if (expected.length && answer === "grant") hasAll = true;
        // Whatever the answer, the action goes on: a notice, a synthid.com tab, or pick mode.
        if (relevant) await H.waitFor(() => progress() > before, `the action went on (${JSON.stringify(a)})`);
        await H.ticks(4);
        if (!relevant) assert.equal(progress(), before, "an unrelated action does nothing");
        if (a.type === "command" && relevant) {
          const started = H.injections(env, PICKER_JS).slice(pickers);
          assert.deepEqual(started.map((d) => d.target.tabId), [a.withTab ? 5 : activeId], "pick mode in the given tab, or the active one");
        }
        assert.equal(env.calls.permissionsRequest.length, expected.length, "no later, asynchronous request");
      }
      assert.equal(env.calls.consoleError.length, 0);
    }), runs(25));
});

test("[33f1849 B1] however late or out of order permissions.getAll() answers arrive, the access cache ends at the latest state", async () => {
  const ORIGINS = [ALL_URLS, "*://*/*", "https://cdn.example.com/*"];
  await fc.assert(fc.asyncProperty(
    fc.boolean(),
    fc.array(fc.record({ origin: fc.constantFrom(...ORIGINS), add: fc.boolean() }), { minLength: 1, maxLength: 5 }),
    fc.array(fc.nat({ max: 100 }), { minLength: 6, maxLength: 6 }),
    async (initiallyGranted, events, releaseKeys) => {
      const env = await H.loadBackground({ allSites: initiallyGranted, requestResult: false });
      const held = [];
      env.getAllHook = (answer) => new Promise((resolve) => held.push(() => resolve(answer)));
      for (const { origin, add } of events) {
        if (add) { env.granted.add(origin); env.events.permissionsOnAdded.fire({ origins: [origin] }); }
        else { env.granted.delete(origin); env.events.permissionsOnRemoved.fire({ origins: [origin] }); }
      }
      // Each event triggered one refresh; release their answers in a generated order.
      const order = held.map((release, i) => ({ release, key: releaseKeys[i % releaseKeys.length] * 10 + i }))
        .sort((a, b) => a.key - b.key);
      for (const { release } of order) { release(); await H.tick(); }
      await H.ticks(2);
      const expected = env.granted.has(ALL_URLS) || env.granted.has("*://*/*");
      assert.equal(env.inContext("siteAccess.all"), expected);
      // And the cache is what the next click acts on.
      env.getAllHook = null;
      env.addTab(H.sourceTab());
      env.click(H.imageClick("https://cdn.example.com/x.png"), H.sourceTab());
      assert.equal(env.calls.permissionsRequest.length, expected ? 0 : 1);
      await H.ticks(3);
    }), runs(25));
});

// ---------------------------------------------------------------------------------------------------------------
// Pending records: hand-off, races, lifecycle

test("[9455e00][bf5e325 #23] overlapping checks: every synthid.com tab reads its own file, whatever order the tabs finish opening", async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(fc.record({ bytes: nonEmptyBytes, incognito: fc.boolean(), askEarly: fc.boolean(), key: fc.nat({ max: 50 }) }),
      { minLength: 2, maxLength: 4 }),
    async (checks) => {
      const env = await H.loadBackground();
      const gates = new Map(), replies = new Map();
      env.createDelay = (tab) => {
        const check = checks[env.calls.tabsCreate.at(-1).openerTabId - 10];
        if (check.askEarly) replies.set(tab.id, H.getPending(env, tab.id)); // the tab loads before create() resolves
        return new Promise((resolve) => gates.set(tab.id, resolve));
      };
      checks.forEach((c, i) => {
        // Distinct files: the first byte is the check's index.
        const src = env.addTab(H.sourceTab({ id: 10 + i, incognito: c.incognito }));
        env.click(H.imageClick(H.dataUrl([i, ...c.bytes])), src);
      });
      await H.waitFor(() => gates.size === checks.length, "all tabs created");
      const tabOf = (i) => env.createdTabs[env.calls.tabsCreate.findIndex((p) => p.openerTabId === 10 + i)];
      for (const [i, c] of checks.entries()) if (!c.askEarly) replies.set(tabOf(i).id, H.getPending(env, tabOf(i).id));
      const order = checks.map((c, i) => ({ i, key: c.key * 10 + i })).sort((a, b) => a.key - b.key);
      for (const { i } of order) { gates.get(tabOf(i).id)(); await H.tick(); }
      for (const [i, c] of checks.entries()) {
        const reply = await replies.get(tabOf(i).id);
        assert.equal(reply.found, true, `check ${i}`);
        assert.deepEqual(await H.bytesOf(reply.blob), [i, ...c.bytes], `check ${i} got another tab's file`);
      }
      await H.waitFor(() => env.inContext("tabDiskOps.size === 0"), "disk writes");
      const normal = checks.map((c, i) => [c, tabOf(i).id]).filter(([c]) => !c.incognito).map(([, id]) => id);
      assert.deepEqual(await H.diskIds(env), normal.sort((a, b) => a - b), "private files never reach disk");
    }), runs(15));
});

test("[33f1849 B16] a synthid.com tab closed at any point while opening leaves no record behind; open ones keep theirs", async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(fc.record({
      close: fc.constantFrom("never", "atCreate", "duringPut", "afterOpen"),
      incognito: fc.boolean(), putTicks: fc.nat({ max: 3 }),
    }), { minLength: 1, maxLength: 3 }),
    async (generated) => {
      // A private record is written to memory synchronously: there is no "during put" for it.
      const checks = generated.map((c) => (c.incognito && c.close === "duringPut" ? { ...c, close: "atCreate" } : c));
      const env = await H.loadBackground();
      const checkOf = (tabId) => env.calls.tabsCreate[env.createdTabs.findIndex((t) => t.id === tabId)].openerTabId - 10;
      const phaseOf = (tabId) => checks[checkOf(tabId)];
      env.createDelay = async (tab) => { if (phaseOf(tab.id).close === "atCreate") env.closeTab(tab.id); };
      const disk = env.context.SynthIDPending, put = disk.put;
      disk.put = async (rec) => {
        const c = phaseOf(rec.tabId);
        if (c?.close === "duringPut") env.closeTab(rec.tabId);
        await H.ticks(c?.putTicks ?? 0);
        return put(rec);
      };
      checks.forEach((c, i) => env.click(H.imageClick(H.dataUrl([i, 1, 2])), env.addTab(H.sourceTab({ id: 10 + i, incognito: c.incognito }))));
      await H.waitFor(() => env.createdTabs.length === checks.length, "tabs created");
      await H.waitFor(() => env.inContext("openingTabs.size === 0 && tabDiskOps.size === 0"), "opens settled");
      for (const t of env.createdTabs) if (phaseOf(t.id).close === "afterOpen") env.closeTab(t.id);
      const keep = env.createdTabs.filter((t) => phaseOf(t.id).close === "never");
      const keepNormal = keep.filter((t) => !phaseOf(t.id).incognito).map((t) => t.id);
      await H.waitFor(async () => (await H.diskIds(env)).join() === keepNormal.sort((a, b) => a - b).join(), "no orphaned file");
      for (const t of env.createdTabs) {
        assert.equal((await H.getPending(env, t.id)).found, phaseOf(t.id).close === "never", `tab ${t.id} (${phaseOf(t.id).close})`);
      }
      assert.equal(env.inContext("memoryPending.size"), keep.length - keepNormal.length);
      assert.equal(env.inContext("closedWhileOpening.size + openingTabs.size + hotHandoff.size"), 0);
      await H.ticks(3);
      assert.deepEqual(await H.diskIds(env), keepNormal.sort((a, b) => a - b));
    }), runs(20));
});

// A sequential model of the pending-record lifecycle: open (normal or private), attached, clear, tab closed, browser
// start, lookups by unrelated or spoofed senders. Records are per tab and private ones never reach the disk.
const lifecycleOp = fc.oneof(
  { weight: 3, arbitrary: fc.record({ op: fc.constant("open"), src: fc.nat({ max: 2 }), incognito: fc.boolean(), bytes: nonEmptyBytes }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("attached"), k: fc.nat({ max: 5 }), signIn: fc.constantFrom(true, false, undefined) }) },
  fc.record({ op: fc.constant("clear"), k: fc.nat({ max: 5 }) }),
  fc.record({ op: fc.constant("remove"), k: fc.nat({ max: 5 }) }),
  fc.record({ op: fc.constant("spoof"), k: fc.nat({ max: 5 }), what: fc.constantFrom("attached", "clear", "getPending") }),
  fc.record({ op: fc.constant("startup") }),
);
test("[da24479][7056a36][33f1849 B18] for any sequence of opens, attached/clear messages, tab closes and restarts, each tab's record matches a sequential model and private files stay in memory", async () => {
  await fc.assert(fc.asyncProperty(fc.array(lifecycleOp, { minLength: 1, maxLength: 8 }), async (ops) => {
    const env = await H.loadBackground();
    const model = new Map(), opened = [], privateIds = new Set();
    const pick = (k) => opened[k % Math.max(opened.length, 1)];
    for (const o of ops) {
      if (o.op === "open") {
        const src = env.addTab(H.sourceTab({ id: 10 + o.src, incognito: o.incognito }));
        const before = env.createdTabs.length;
        env.click(H.imageClick(H.dataUrl(o.bytes)), src);
        await H.waitFor(() => env.createdTabs.length === before + 1, "synthid tab");
        const id = env.createdTabs.at(-1).id;
        opened.push(id);
        if (o.incognito) privateIds.add(id);
        model.set(id, { bytes: Array.from(o.bytes), autoAttach: true, signInSeen: false });
        await H.waitFor(async () => (await H.getPending(env, id)).found, "record readable");
      } else if (!opened.length && o.op !== "startup") {
        continue;
      } else if (o.op === "attached") {
        const id = pick(o.k);
        assert.deepEqual(H.plain(await env.send({ type: "synthid:attached", signInRequired: o.signIn }, env.synthidSender(id))), { ok: true });
        const rec = model.get(id);
        if (rec) Object.assign(rec, { autoAttach: o.signIn === true, signInSeen: rec.signInSeen || o.signIn === true });
      } else if (o.op === "clear") {
        const id = pick(o.k);
        assert.deepEqual(H.plain(await env.send({ type: "synthid:clear" }, env.synthidSender(id))), { ok: true });
        model.delete(id);
      } else if (o.op === "remove") {
        const id = pick(o.k);
        env.closeTab(id);
        model.delete(id);
        await H.waitFor(async () => !(await H.diskIds(env)).includes(id), "disk record removed");
      } else if (o.op === "spoof") {
        const id = pick(o.k);
        const sender = env.synthidSender(id, "https://synthid.com.evil.example/");
        const reply = H.plain(await env.send({ type: `synthid:${o.what}`, signInRequired: true }, sender));
        assert.deepEqual(reply, o.what === "getPending" ? { found: false } : { ok: false });
      } else if (o.op === "startup") {
        env.events.onStartup.fire();
        model.clear();
        await H.waitFor(async () => (await H.diskIds(env)).length === 0, "disk cleared");
      }
      await H.waitFor(() => env.inContext("tabDiskOps.size === 0"), "disk ops");
      for (const id of opened) {
        const reply = await H.getPending(env, id), want = model.get(id);
        assert.equal(reply.found, Boolean(want), `tab ${id} after ${o.op}`);
        if (want) {
          assert.deepEqual([reply.autoAttach, reply.signInSeen], [want.autoAttach, want.signInSeen], `tab ${id} after ${o.op}`);
          assert.deepEqual(await H.bytesOf(reply.blob), want.bytes);
        }
      }
      assert.deepEqual((await H.getPending(env, 4242)).found, false, "an unrelated tab reads nothing");
      const onDisk = await H.diskIds(env);
      assert.ok(onDisk.every((id) => !privateIds.has(id)), "a private file reached the disk");
      assert.deepEqual(onDisk, [...model.keys()].filter((id) => !privateIds.has(id)).sort((a, b) => a - b));
    }
  }), runs(20));
});

test("[33f1849 B18][bf5e325 #23] concurrent attached messages lose no sign-in, in memory, on disk, or while the disk write is in flight", async () => {
  await fc.assert(fc.asyncProperty(
    fc.constantFrom("disk", "memory", "inFlight"),
    fc.array(fc.boolean(), { minLength: 1, maxLength: 5 }),
    async (store, flags) => {
      const env = await H.loadBackground();
      let release = () => {};
      if (store === "inFlight") {
        const disk = env.context.SynthIDPending, put = disk.put, gate = new Promise((r) => (release = r));
        disk.put = async (rec) => { await gate; return put(rec); };
      }
      env.click(H.imageClick(H.dataUrl([7, 7, 7])), env.addTab(H.sourceTab({ incognito: store === "memory" })));
      await H.waitFor(() => env.createdTabs.length === 1, "synthid tab");
      const id = env.createdTabs[0].id, sender = env.synthidSender(id);
      await H.waitFor(async () => (await H.getPending(env, id)).found, "record readable");
      if (store === "disk") await H.waitFor(() => env.inContext("tabDiskOps.size === 0 && hotHandoff.size === 0"), "disk write");
      const check = async (what) => {
        const rec = await H.getPending(env, id);
        assert.deepEqual([rec.found, rec.signInSeen, rec.autoAttach], [true, flags.includes(true), flags.at(-1)], what);
      };
      // Sent back to back, without waiting for each other (the disk write may still be in flight).
      const replies = flags.map((f) => env.send({ type: "synthid:attached", signInRequired: f }, sender));
      if (store === "inFlight") await check("from the in-flight copy");
      release();
      assert.ok((await Promise.all(replies)).every((r) => r.ok === true));
      await check("right after");
      await H.waitFor(() => env.inContext("tabDiskOps.size === 0 && hotHandoff.size === 0"), "disk ops");
      await check("after the disk write");
      if (store !== "memory") {
        const [rec] = await H.diskRecords(env);
        assert.deepEqual([rec.signInSeen, rec.autoAttach, typeof rec.attachedAt], [flags.includes(true), flags.at(-1), "number"]);
      }
    }), runs(20));
});

test("[33f1849 B18/P2] synthid:attached never revives an expired record, in memory or on disk, for any record age", async () => {
  const TTL = 10 * 60 * 1000, MARGIN = 10_000;
  await fc.assert(fc.asyncProperty(
    fc.constantFrom("disk", "memory"),
    fc.oneof(fc.integer({ min: 0, max: TTL - MARGIN }), fc.integer({ min: TTL + MARGIN, max: 3 * TTL })),
    fc.boolean(),
    async (store, age, signIn) => {
      const env = await H.loadBackground();
      const id = 77, createdAt = Date.now() - age;
      const rec = { tabId: id, createdAt, name: "x.png", type: "image/png", blob: new Blob([Uint8Array.of(1)]),
        autoAttach: true, attachedAt: null, signInSeen: false };
      if (store === "disk") await env.context.SynthIDPending.put(rec);
      else env.inContext("memoryPending").set(id, rec);
      assert.deepEqual(H.plain(await env.send({ type: "synthid:attached", signInRequired: signIn }, env.synthidSender(id))), { ok: true });
      await H.waitFor(() => env.inContext("tabDiskOps.size === 0"), "disk ops");
      const fresh = age < TTL;
      const reply = await H.getPending(env, id);
      assert.equal(reply.found, fresh);
      if (fresh) assert.deepEqual([reply.autoAttach, reply.signInSeen], [signIn, signIn]);
      const disk = await H.diskRecords(env);
      assert.deepEqual(disk.map((r) => [r.tabId, r.createdAt]), store === "disk" && fresh ? [[id, createdAt]] : []);
      assert.equal(env.inContext("memoryPending.size"), store === "memory" && fresh ? 1 : 0);
    }), runs(20));
});

// ---------------------------------------------------------------------------------------------------------------
// Checks and their notices

test("[33f1849 B4b] with overlapping checks, only the newest check in each tab may show a notice; every check opens at most one tab", async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(fc.record({ tab: fc.constantFrom(5, 6), ok: fc.boolean(), delay: fc.nat({ max: 15 }) }), { minLength: 1, maxLength: 5 }),
    async (checks) => {
      const env = await H.loadBackground();
      const urls = checks.map((c, i) => `https://cdn.example.com/${i}.png`);
      env.fetchHandler = async (url) => {
        const i = urls.indexOf(url), c = checks[i];
        await sleep(c.delay);
        return c.ok ? pngResponse([1, 2, 3]) : new Response("no", { status: 400 + i });
      };
      const tabs = { 5: env.addTab(H.sourceTab({ id: 5 })), 6: env.addTab(H.sourceTab({ id: 6, index: 4 })) };
      checks.forEach((c, i) => H.pick(env, tabs[c.tab], media(urls[i])));
      const last = (tab) => checks.findLastIndex((c) => c.tab === tab);
      const superseded = checks.filter((c, i) => !c.ok && i !== last(c.tab)).length;
      const okCount = checks.filter((c) => c.ok).length;
      await H.waitFor(() => env.createdTabs.length === okCount
        && env.calls.consoleWarn.filter((w) => /superseded/.test(w[0])).length === superseded
        && env.inContext("acquireGens.size === 0 && noticeQueues.size === 0"), "all checks done", 2500);
      await H.ticks(3);
      for (const tab of [5, 6]) {
        const i = last(tab);
        const want = i >= 0 && !checks[i].ok ? [`Couldn't download the file (${400 + i}). Try saving it and uploading it on synthid.com.`] : [];
        assert.deepEqual(H.noticeMessages(env, tab), want, `tab ${tab}`);
      }
      assert.equal(env.calls.tabsCreate.length, okCount);
      assert.equal(env.calls.fetch.length, checks.length, "one download per check, no retries");
    }), runs(15));
});

test("[da24479][33f1849 X6] each tab's notices run one at a time in order, a stalled tab never blocks another, and closing it drops its queue", async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(fc.record({
      tab: fc.constantFrom(11, 12, 13), hide: fc.boolean(),
      message: fc.string({ maxLength: 8 }), owner: fc.option(fc.constantFrom("synthid", "notice", "")),
    }), { minLength: 1, maxLength: 8 }),
    fc.array(fc.nat({ max: 3 }), { minLength: 4, maxLength: 4 }),
    fc.option(fc.constantFrom(11, 12, 13)),
    async (ops, latencies, stalled) => {
      const env = await H.loadBackground();
      const releases = [];
      let n = 0, stalledOnce = false;
      env.scriptHandler = async (d) => {
        if (d.target.tabId === stalled && !stalledOnce) {
          stalledOnce = true;
          await new Promise((r) => releases.push(r)); // released at the end
        }
        await H.ticks(latencies[n++ % latencies.length]);
        return [{}];
      };
      const notify = env.inContext("notify"), hideNotice = env.inContext("hideNotice");
      for (const o of ops) {
        if (o.hide) hideNotice(o.tab);
        else notify(o.tab, { state: "info", message: o.message, ...(o.owner !== null && { owner: o.owner }) });
      }
      const expectedCalls = (tab) => ops.filter((o) => o.tab === tab).flatMap((o) => (o.hide ? ["hide"] : ["banner.js", "show"]));
      const kind = (d) => (d.files ? d.files.join() === "src/content/banner.js" && "banner.js" : d.args?.[0] === "notice" ? "hide" : "show");
      const callsIn = (tab) => env.calls.executeScript.filter((d) => d.target.tabId === tab);
      for (const tab of [11, 12, 13].filter((t) => t !== stalled)) {
        await H.waitFor(() => callsIn(tab).length === expectedCalls(tab).length && callsIn(tab).every((d) => d.endSeq), `tab ${tab}`);
        const calls = callsIn(tab);
        assert.deepEqual(calls.map(kind), expectedCalls(tab), `order in tab ${tab}`);
        for (let i = 1; i < calls.length; i++) assert.ok(calls[i].startSeq > calls[i - 1].endSeq, `overlap in tab ${tab}`);
        const shows = calls.filter((d) => kind(d) === "show").map((d) => d.args[0]);
        assert.deepEqual(shows.map((s) => s.message), ops.filter((o) => o.tab === tab && !o.hide).map((o) => o.message));
        assert.ok(shows.every((s) => s.owner === "notice" && s.title === "SynthID Check"), "shown as the notice owner");
        assert.ok(calls.filter((d) => kind(d) === "hide").every((d) => d.args.length === 1), "hidden as the notice owner");
        assert.ok(calls.every((d) => d.injectImmediately === true && d.target.frameIds === undefined), "immediately, top frame");
      }
      if (stalled !== null && ops.some((o) => o.tab === stalled)) {
        await H.ticks(5);
        assert.equal(callsIn(stalled).length, 1, "the stalled tab's later notices wait their turn");
        env.closeTab(stalled);
        notify(stalled, { state: "info", message: "after close" });
        await H.waitFor(() => H.noticeMessages(env, stalled).includes("after close"), "a reused tab id isn't blocked");
      }
      releases.forEach((r) => r());
      await H.ticks(3);
    }), runs(20));
});

// ---------------------------------------------------------------------------------------------------------------
// Downloading: size caps, fallbacks

test("[da24479][33f1849 B10] the background download enforces the size cap for any chunking and any content-length", async () => {
  const MAX = 64;
  await fc.assert(fc.asyncProperty(chunkSizes, lengthModes, async (sizes, mode) => {
    const env = await H.loadBackground();
    env.inContext(`SynthIDMedia.MAX_BYTES = ${MAX}`);
    const total = sizes.reduce((a, b) => a + b, 0), cl = contentLengthOf(mode, total, MAX);
    const { stream, stats } = chunkedBody(sizes);
    env.fetchHandler = async () => new Response(stream, { status: 200,
      headers: { "content-type": "image/png", ...(cl !== undefined && { "content-length": String(cl) }) } });
    const tab = env.addTab(H.sourceTab());
    H.pick(env, tab, media("https://cdn.example.com/x.png"));
    await H.waitFor(() => env.createdTabs.length + H.bannerCalls(env, 5).length > 0, "outcome");
    await H.ticks(3);
    const tooLarge = (cl !== undefined && cl > MAX) || total > MAX;
    const notices = H.noticeMessages(env, 5);
    if (tooLarge) {
      assert.equal(notices.length, 1);
      assert.match(notices[0], /larger than/);
      assert.equal(env.createdTabs.length, 0);
      assert.equal(env.calls.fetch[0].init.signal.aborted, true, "the download is aborted");
      const k = crossingIndex(sizes, MAX);
      if (!(cl > MAX)) assert.ok(stats.pulls <= k + 2, `read ${stats.pulls} chunks past the cap at chunk ${k}`);
      else assert.ok(stats.pulls <= 1, "a too-large content-length is refused before reading");
    } else if (total === 0) {
      assert.deepEqual(notices, ["The file is empty."]);
    } else {
      assert.deepEqual(notices, []);
      const reply = await H.getPending(env, env.createdTabs[0].id);
      assert.deepEqual(await H.bytesOf(reply.blob), concatChunks(sizes));
    }
  }), runs(30));
});

test("[33f1849 B10][5da1130] the in-page fallback download enforces the size cap for any chunking, in Firefox and Chrome", async () => {
  const MAX = 64;
  await fc.assert(fc.asyncProperty(fc.boolean(), chunkSizes, lengthModes, async (chrome, sizes, mode) => {
    const env = await H.loadBackground({ chrome, allSites: false });
    env.inContext(`SynthIDMedia.MAX_BYTES = ${MAX}`);
    const total = sizes.reduce((a, b) => a + b, 0), cl = contentLengthOf(mode, total, MAX);
    const { stream, stats } = chunkedBody(sizes);
    const fetch = async () => new Response(stream, { status: 200,
      headers: { "content-type": "image/png", ...(cl !== undefined && { "content-length": String(cl) }) } });
    let pageResult, pageArgs;
    env.scriptHandler = async (d) => {
      if (!d.func || d.args?.length !== 3) return [{}];
      pageArgs = H.plain(d.args);
      pageResult = await H.runInjected(d, { fetch, Blob });
      const r = pageResult.ok && chrome ? { ...pageResult, blob: intoRealm(env, pageResult.blob) } : pageResult;
      return [{ result: r }];
    };
    const tab = env.addTab(H.sourceTab());
    H.pick(env, tab, media("https://example.com/x.png"));
    await H.waitFor(() => env.createdTabs.length + H.bannerCalls(env, 5).length > 0, "outcome");
    await H.ticks(3);
    assert.equal(env.calls.fetch.length, 0, "no background download without access");
    assert.deepEqual(pageArgs, ["https://example.com/x.png", MAX, chrome]);
    const tooLarge = (cl !== undefined && cl > MAX) || total > MAX;
    const notices = H.noticeMessages(env, 5);
    if (tooLarge) {
      assert.deepEqual(H.plain(pageResult), { ok: false, tooLarge: true });
      assert.equal(notices.length, 1);
      assert.match(notices[0], /larger than/);
      assert.equal(env.createdTabs.length, 0);
      if (!(cl > MAX)) {
        assert.ok(stats.cancelled || stats.closed, "the page cancels a stream it stops reading");
        assert.ok(stats.pulls <= crossingIndex(sizes, MAX) + 2, "read past the cap");
      }
    } else if (total === 0) {
      assert.deepEqual(notices, ["The file is empty."]);
    } else {
      assert.deepEqual(notices, []);
      assert.equal(pageResult.blob instanceof ArrayBuffer, chrome, "Chrome gets bytes, Firefox a Blob");
      const reply = await H.getPending(env, env.createdTabs[0].id);
      assert.deepEqual(await H.bytesOf(reply.blob), concatChunks(sizes));
      assert.equal(reply.type, "image/png");
    }
  }), runs(30));
});

test("[33f1849 B10] a data: URL is size-checked before it is decoded, for any size and encoding", async () => {
  const MAX = 32;
  await fc.assert(fc.asyncProperty(
    fc.uint8Array({ maxLength: 2 * MAX }), fc.constantFrom("base64", "percent"),
    async (bytes, encoding) => {
      const env = await H.loadBackground();
      env.inContext(`SynthIDMedia.MAX_BYTES = ${MAX}`);
      let decoded = 0;
      const M = env.context.SynthIDMedia, decode = M.dataUrlToBlob;
      M.dataUrlToBlob = (u) => (decoded++, decode(u));
      const url = encoding === "base64" ? H.dataUrl(bytes)
        : "data:image/png," + Array.from(bytes, (b) => "%" + b.toString(16).padStart(2, "0")).join("");
      H.pick(env, env.addTab(H.sourceTab()), media(url));
      await H.waitFor(() => env.createdTabs.length + H.bannerCalls(env, 5).length > 0, "outcome");
      await H.ticks(3);
      const notices = H.noticeMessages(env, 5);
      if (bytes.length > MAX) {
        assert.equal(decoded, 0, "decoded an oversized data: URL");
        assert.match(notices[0], /larger than/);
        assert.equal(env.createdTabs.length, 0);
      } else if (bytes.length === 0) {
        assert.deepEqual(notices, ["The file is empty."]);
      } else {
        assert.deepEqual(notices, []);
        assert.deepEqual(await H.bytesOf((await H.getPending(env, env.createdTabs[0].id)).blob), Array.from(bytes));
      }
      assert.equal(env.calls.fetch.length, 0);
    }), runs(25));
});

// getFile's http(s) path as a decision table: access granted or not, Firefox private window or not, Chrome or not,
// where the media is same-origin (clicked frame / top page / neither), and what each download attempt does.
function expectedDownload({ granted, incognito, chrome, rel, bg, page }) {
  const isolate = incognito && !chrome, frameId = rel === "frame" ? 7 : rel === "page" ? 0 : null;
  const out = { bgFetches: 0, pageFetches: [], init: isolate ? ["omit", "no-store"] : ["include", "force-cache"] };
  const tryPage = () => {
    if (frameId === null) return null;
    out.pageFetches.push(frameId);
    if (page === "ok") return "opened";
    if (page === "http") throw /Couldn't download the file \(403\)/;
    if (page === "big") throw /larger than/;
    return null; // the script couldn't run, or returned nothing
  };
  try {
    if (isolate && tryPage()) return { ...out, result: "opened" };
    if (granted) {
      out.bgFetches = 1;
      if (bg === "ok") return { ...out, result: "opened" };
      if (bg === "http") throw /Couldn't download the file \(404\)/;
      if (bg === "big") throw /larger than/;
    }
    if (!isolate && tryPage()) return { ...out, result: "opened" };
    throw granted ? /Couldn't download the file \(network error\)/ : /needs access to websites to download this file/;
  } catch (notice) {
    return { ...out, result: notice };
  }
}
test("[da24479][7056a36][de49da0][33f1849 B11a/B11b] downloads follow the fallback model: one background try, one same-origin page try, the right notice", async () => {
  await fc.assert(fc.asyncProperty(
    fc.record({
      granted: fc.boolean(), incognito: fc.boolean(), chrome: fc.boolean(), rel: fc.constantFrom("frame", "page", "none"),
      bg: fc.constantFrom("ok", "network", "http", "big"), page: fc.constantFrom("ok", "http", "big", "throws", "nothing"),
    }),
    async (c) => {
      const want = expectedDownload(c);
      const env = await H.loadBackground({ chrome: c.chrome, allSites: c.granted });
      const url = c.rel === "none" ? "https://cdn.example.net/a.png" : "https://example.com/a.png";
      const frameUrl = c.rel === "frame" ? "https://example.com/frame" : "https://ads.example.org/frame";
      const pageUrl = c.rel === "page" ? "https://example.com/page" : "https://other.example.org/page";
      env.fetchHandler = async () => {
        if (c.bg === "network") throw new TypeError("NetworkError when attempting to fetch resource.");
        if (c.bg === "http") return new Response("no", { status: 404 });
        return pngResponse([1, 2, 3], c.bg === "big" ? { "content-length": String(300 * 1024 * 1024) } : {});
      };
      env.scriptHandler = async (d) => {
        if (!d.func || d.args?.length !== 3) return [{}];
        if (c.page === "throws") throw new Error("Missing host permission for the tab");
        if (c.page === "nothing") return [{ result: undefined }];
        if (c.page === "http") return [{ result: { ok: false, status: 403 } }];
        if (c.page === "big") return [{ result: { ok: false, tooLarge: true } }];
        const blob = c.chrome ? intoRealm(env, Uint8Array.of(4, 5, 6).buffer) : new Blob([Uint8Array.of(4, 5, 6)], { type: "image/png" });
        return [{ result: { ok: true, blob, type: "image/png", url: d.args[0] } }];
      };
      const tab = env.addTab(H.sourceTab({ id: 5, url: pageUrl, incognito: c.incognito }));
      H.pick(env, tab, media(url), { url: frameUrl, frameId: 7 });
      await H.waitFor(() => env.createdTabs.length + H.bannerCalls(env, 5).length > 0, "outcome");
      await H.ticks(4);
      const pageCalls = env.calls.executeScript.filter((d) => d.func && d.args?.length === 3);
      assert.equal(env.calls.fetch.length, want.bgFetches, "background downloads");
      if (want.bgFetches) assert.deepEqual([env.calls.fetch[0].init.credentials, env.calls.fetch[0].init.cache], want.init);
      assert.deepEqual(pageCalls.map((d) => d.target.frameIds[0]), want.pageFetches, "page downloads");
      assert.equal(env.calls.permissionsRequest.length, 0, "a pick never prompts");
      assert.ok(env.calls.executeScript.every((d) => d.injectImmediately === true), "every injected script runs immediately");
      const shown = H.bannerCalls(env, 5).map((d) => d.args[0]);
      if (want.result === "opened") {
        assert.deepEqual(shown, []);
        assert.equal(env.createdTabs.length, 1);
        const reply = await H.getPending(env, env.createdTabs[0].id);
        assert.deepEqual(await H.bytesOf(reply.blob), c.bg === "ok" && want.bgFetches ? [1, 2, 3] : [4, 5, 6]);
      } else {
        assert.equal(env.createdTabs.length, 0);
        assert.equal(shown.length, 1);
        assert.match(shown[0].message, want.result);
        assert.deepEqual(H.plain(shown[0].actions), [], "notices carry no buttons");
      }
    }), runs(40));
});

test("[da24479][5da1130] a blob: read in the page: too large, unreadable and readable results map to the right outcome, with bytes intact in Chrome", async () => {
  await fc.assert(fc.asyncProperty(
    fc.boolean(), fc.constantFrom("image", "video", "audio"),
    fc.constantFrom("ok", "tooLarge", "error", "throws", "nothing"), nonEmptyBytes, fc.constantFrom(0, 7),
    async (chrome, kind, outcome, bytes, frameId) => {
      const env = await H.loadBackground({ chrome });
      const blobUrl = "blob:https://example.com/abc";
      const frames = [];
      env.scriptHandler = async (d) => {
        if (!d.func || d.args?.[0] !== blobUrl) return [{}];
        frames.push(H.plain(d.target.frameIds));
        if (outcome === "throws") throw new Error("No frame with id");
        if (outcome === "nothing") return [{ result: undefined }];
        const readBlobUrl = async () => (outcome === "ok"
          ? { ok: true, blob: new Blob([bytes], { type: "image/png" }), type: "image/png" }
          : { ok: false, error: outcome === "tooLarge" ? "too large" : "TypeError: failed" });
        const r = await H.runInjected(d, { SynthIDResolve: { readBlobUrl } });
        return [{ result: r.ok && chrome ? { ...r, blob: intoRealm(env, r.blob) } : r }];
      };
      H.pick(env, env.addTab(H.sourceTab()), { ...media(blobUrl, kind), isBlob: true }, { frameId });
      await H.waitFor(() => env.createdTabs.length + H.bannerCalls(env, 5).length > 0, "outcome");
      await H.ticks(3);
      const shown = H.bannerCalls(env, 5).map((d) => d.args[0]);
      if (outcome === "ok") {
        assert.deepEqual(shown, []);
        const reply = await H.getPending(env, env.createdTabs[0].id);
        assert.deepEqual(await H.bytesOf(reply.blob), Array.from(bytes));
        assert.equal(reply.blob.type, "image/png");
      } else {
        assert.equal(env.createdTabs.length, 0);
        const av = kind !== "image";
        const expected = outcome === "tooLarge" ? [/larger than/, "error"] : av ? [/streaming video/, "warn"] : [/Couldn't read this file from the page/, "error"];
        assert.match(shown[0].message, expected[0]);
        assert.equal(shown[0].state, expected[1]);
      }
      assert.equal(env.calls.fetch.length, 0);
      assert.deepEqual(frames, [[frameId]], "read once, in the frame the media is in");
      assert.ok(env.calls.executeScript.every((d) => d.injectImmediately === true), "every injected script runs immediately");
    }), runs(30));
});

// ---------------------------------------------------------------------------------------------------------------
// Opening synthid.com

test("[da24479] synthid.com opens once per check, next to the source tab in its window (or plainly in that window), and never without synthid.com access", async () => {
  await fc.assert(fc.asyncProperty(
    fc.record({
      windowId: fc.integer({ min: 1, max: 9 }), index: fc.nat({ max: 30 }), id: fc.integer({ min: 5, max: 60 }),
      failOpener: fc.boolean(), foreground: fc.constantFrom(true, false, undefined), synthidAccess: fc.boolean(),
      allSites: fc.boolean(), incognito: fc.boolean(),
    }),
    async (c) => {
      const allSites = c.synthidAccess && c.allSites; // all-sites access includes synthid.com
      const env = await H.loadBackground({ failOpenerTabId: c.failOpener, synthidGranted: c.synthidAccess, allSites,
        syncStorage: c.foreground === undefined ? {} : { openInForeground: c.foreground } });
      const tab = env.addTab(H.sourceTab({ id: c.id, windowId: c.windowId, index: c.index, incognito: c.incognito }));
      H.pick(env, tab, media(H.dataUrl([1, 2, 3])));
      await H.waitFor(() => env.createdTabs.length + H.bannerCalls(env, c.id).length > 0, "outcome");
      await H.ticks(3);
      if (!c.synthidAccess) {
        assert.equal(env.calls.tabsCreate.length, 0);
        assert.match(H.noticeMessages(env, c.id)[0], /needs access to synthid\.com/);
        return;
      }
      const active = c.foreground !== false;
      const near = { url: SYNTHID_URL, active, windowId: c.windowId, index: c.index + 1, openerTabId: c.id };
      assert.deepEqual(H.plain(env.calls.tabsCreate), c.failOpener ? [near, { url: SYNTHID_URL, active, windowId: c.windowId }] : [near]);
      assert.equal(env.createdTabs.length, 1);
      assert.equal((await H.getPending(env, env.createdTabs[0].id)).found, true);
      assert.deepEqual(H.noticeMessages(env, c.id), []);
    }), runs(25));
});

// ---------------------------------------------------------------------------------------------------------------
// Right-click: finding the media

const EL_URL = "https://cdn.example.com/element.png", SRC_URL = "https://cdn.example.com/src.png";
const BLOB_SRC = "blob:https://example.com/src";
function expectedFind({ chrome, menuItemId, src, targetId, ct, resolves, pickerFails }) {
  if (menuItemId === "check-media" && src === "http") return "fetch:" + SRC_URL;
  const canGet = !chrome, canTake = ct === "element" || ct === "empty";
  const noTarget = !canGet && !canTake;
  const el = noTarget ? null : canGet ? (targetId ? "el" : null) : ct === "element" ? "el" : null;
  if (el && resolves) return "fetch:" + EL_URL;
  if (src === "http") return "fetch:" + SRC_URL;
  if (src === "blob") return "blob";
  return noTarget && !pickerFails ? "picker" : "nothing";
}
test("[e4b37f6][5da1130][33f1849 X3] right-click finds media from the clicked element, then the click's URL, then pick mode, in Firefox and Chrome", async () => {
  await fc.assert(fc.asyncProperty(
    fc.record({
      chrome: fc.boolean(), menuItemId: fc.constantFrom("check-media", "find-media"), src: fc.constantFrom("none", "http", "blob"),
      targetId: fc.boolean(), ct: fc.constantFrom("absent", "element", "empty", "spoofed"), resolves: fc.boolean(),
      pickerFails: fc.boolean(),
    }),
    async (c) => {
      const want = expectedFind(c);
      const env = await H.loadBackground({ chrome: c.chrome });
      env.fetchHandler = async () => pngResponse([1, 2, 3]);
      const el = { tag: "img" };
      const take = () => (c.ct === "element" ? el : null);
      const globals = {
        browser: c.chrome ? {} : { menus: { getTargetElement: (id) => (id === 42 ? el : null) } },
        SynthIDResolve: { fromElement: (e) => (e === el && c.resolves ? media(EL_URL) : null) },
        // A page element named SynthIDContextTarget (a function) must not be trusted.
        ...(c.ct === "element" || c.ct === "empty" ? { SynthIDContextTarget: { take } } : {}),
        ...(c.ct === "spoofed" ? { SynthIDContextTarget: Object.assign(() => el, { take: () => el }) } : {}),
      };
      env.scriptHandler = async (d) => {
        if ((d.files || []).includes(PICKER_JS) && c.pickerFails) throw new Error("Cannot access contents of the page");
        if (d.func && d.args?.length === 1 && (d.args[0] === 42 || d.args[0] === null)) return [{ result: H.runInjected(d, globals) }];
        if (d.func && d.args?.[0] === BLOB_SRC) return [{ result: { ok: true, blob: c.chrome ? intoRealm(env, Uint8Array.of(9).buffer) : new Blob([Uint8Array.of(9)]), type: "image/png" } }];
        return [{}];
      };
      const info = { menuItemId: c.menuItemId, pageUrl: PAGE_URL, frameId: 0, mediaType: "image",
        ...(c.src === "http" && { srcUrl: SRC_URL }), ...(c.src === "blob" && { srcUrl: BLOB_SRC }),
        ...(!c.chrome && c.targetId && { targetElementId: 42 }) };
      env.click(info, env.addTab(H.sourceTab()));
      const outcomes = () => [
        ...env.calls.fetch.map((f) => "fetch:" + f.url),
        ...(env.calls.executeScript.some((d) => d.func && d.args?.[0] === BLOB_SRC) ? ["blob"] : []),
        ...(env.calls.executeScript.some((d) => d.func && /SynthIDPicker\.start/.test(String(d.func))) ? ["picker"] : []),
        ...(H.noticeMessages(env, 5).includes(NOTHING_FOUND) ? ["nothing"] : []),
      ];
      await H.waitFor(() => outcomes().length > 0, `outcome ${want}`);
      await H.ticks(5);
      assert.deepEqual(outcomes(), [want]);
      assert.ok(env.calls.executeScript.every((d) => d.injectImmediately === true), "every injected script runs immediately");
      if (want !== "picker" && want !== "nothing") await H.waitFor(() => env.createdTabs.length === 1, "synthid tab");
    }), runs(40));
});

test("[e4b37f6] on install/update Chrome loads context-target.js into every open tab (all frames), quietly skipping ones it can't; Firefox never does", async () => {
  await fc.assert(fc.asyncProperty(
    fc.boolean(),
    fc.uniqueArray(fc.record({ id: fc.integer({ min: 1, max: 40 }), fails: fc.boolean() }), { selector: (t) => t.id, maxLength: 5 }),
    fc.constantFrom("install", "update"),
    async (chrome, tabs, reason) => {
      const env = await H.loadBackground({ chrome });
      for (const t of tabs) env.addTab({ id: t.id, url: t.fails ? "chrome://settings/" : PAGE_URL });
      const failing = new Set(tabs.filter((t) => t.fails).map((t) => t.id));
      env.scriptHandler = async (d) => { if (failing.has(d.target.tabId)) throw new Error("Cannot access a chrome:// URL"); return [{}]; };
      env.events.onInstalled.fire({ reason });
      await H.waitFor(() => env.calls.menusCreate.length === 2, "menus");
      if (chrome) await H.waitFor(() => H.injections(env, H.CONTEXT_TARGET_JS).length === tabs.length, "injections");
      await H.ticks(6);
      const loaded = H.injections(env, H.CONTEXT_TARGET_JS);
      assert.deepEqual(loaded.map((d) => d.target.tabId).sort((a, b) => a - b), chrome ? tabs.map((t) => t.id).sort((a, b) => a - b) : []);
      assert.ok(loaded.every((d) => d.target.allFrames === true && d.injectImmediately === true));
      assert.equal(env.calls.consoleWarn.length, 0);
    }), runs(20));
});

// ---------------------------------------------------------------------------------------------------------------
// Drop zone registration and loading into open tabs

const dropZoneEvent = fc.oneof(
  { weight: 3, arbitrary: fc.record({ ev: fc.constant("set"), on: fc.boolean(), withOld: fc.boolean() }) },
  fc.record({ ev: fc.constantFrom("install", "grant", "revoke", "popupSync", "unrelated") }),
);
const DROP_ZONE_DEFINITION = { id: "drop-zone", matches: [ALL_URLS], excludeMatches: ["https://synthid.com/*"],
  js: ["src/content/resolve.js", "src/content/dropzone.js"], allFrames: true, runAt: "document_start" };
test("[3edfc13 #25][6fda783][b797523][e4b37f6] for any interleaving of setting changes, installs, grants and popup syncs, the drop zone registration and open tabs end consistent with the setting", async () => {
  await fc.assert(fc.asyncProperty(
    fc.boolean(), fc.boolean(),
    fc.array(fc.record({ e: dropZoneEvent, gap: fc.nat({ max: 3 }) }), { minLength: 1, maxLength: 6 }),
    fc.array(fc.nat({ max: 2 }), { minLength: 3, maxLength: 3 }),
    fc.boolean(),
    async (initiallyOn, allSites, events, latencies, offWhileLoading) => {
      const env = await H.loadBackground({ allSites, syncStorage: { dropZone: initiallyOn } });
      let n = 0;
      env.registryDelay = () => H.ticks(latencies[n++ % 3]);
      // Tab 1 a page, 2 can't be scripted, 3 synthid.com, 4 discarded, 5 navigating to synthid.com.
      env.addTab({ id: 1, active: false });
      env.addTab({ id: 2, url: "about:addons" });
      env.addTab({ id: 3, url: SYNTHID_URL });
      env.addTab({ id: 4, discarded: true });
      env.addTab({ id: 5, url: "", pendingUrl: SYNTHID_URL });
      // lastOffSeq: when the setting last turned off; lastTriggerSeq: the last install, grant or off-to-on change
      // made while the setting was on (a trigger while off may or may not see a later switch-on: not asserted).
      let on = initiallyOn, lastOffSeq = initiallyOn ? -1 : 0, lastTriggerSeq = null, raced = false;
      const switchOff = () => {
        env.syncStorage.dropZone = false;
        env.events.storageOnChanged.fire({ dropZone: { oldValue: on, newValue: false } }, "sync");
        on = false;
        lastOffSeq = ++env.seq;
      };
      env.scriptHandler = async (d) => {
        // Optionally switch it off while the files load into open tabs (the #25 race).
        if (offWhileLoading && !raced && on && (d.files || []).includes(DROP_ZONE_JS)) { raced = true; switchOff(); }
        await H.ticks(latencies[n++ % 3]);
        if (d.target.tabId === 2) throw new Error("Missing host permission for the tab");
        return [{}];
      };
      const replies = [];
      for (const { e, gap } of events) {
        const seq = ++env.seq;
        if (e.ev === "set") {
          const change = { newValue: e.on, ...(e.withOld && { oldValue: on }) };
          if (e.withOld && on === false && e.on) lastTriggerSeq = seq;
          on = e.on;
          if (!on) lastOffSeq = seq;
          env.syncStorage.dropZone = on;
          env.events.storageOnChanged.fire({ dropZone: change }, "sync");
        } else if (e.ev === "install") {
          if (on) lastTriggerSeq = seq;
          env.events.onInstalled.fire({ reason: "update" });
        } else if (e.ev === "grant") {
          if (on) lastTriggerSeq = seq;
          env.granted.add(ALL_URLS);
          env.events.permissionsOnAdded.fire({ origins: [ALL_URLS] });
        } else if (e.ev === "revoke") {
          env.granted.delete(ALL_URLS);
          env.events.permissionsOnRemoved.fire({ origins: [ALL_URLS] });
        } else if (e.ev === "popupSync") {
          replies.push(env.send({ type: "synthid:syncDropZone" }, { id: EXT_ID, url: POPUP_URL }));
        } else {
          env.events.storageOnChanged.fire({ openInForeground: { newValue: false } }, "sync");
        }
        await H.ticks(gap);
      }
      // Let everything settle: no sync queued and no script call in flight for a stretch of turns (bounded).
      for (let round = 0, seen = -1; round < 20; round++) {
        await env.inContext("dropZoneSync");
        await H.ticks(8);
        const inFlight = env.calls.executeScript.some((d) => !d.endSeq);
        if (!inFlight && env.calls.executeScript.length === seen) break;
        seen = env.calls.executeScript.length;
      }
      // Registered exactly when the setting is on, with the exact definition, and no failed register/unregister.
      assert.deepEqual(H.plain([...env.registeredScripts.values()]), on ? [DROP_ZONE_DEFINITION] : []);
      assert.deepEqual(env.calls.consoleWarn.map((w) => w[0]), []);
      for (const r of replies) assert.deepEqual(H.plain(await r), { ok: true });
      const loads = H.injections(env, DROP_ZONE_JS);
      assert.ok(loads.every((d) => [1, 2].includes(d.target.tabId) && d.target.allFrames), "never synthid.com or discarded tabs");
      const disables = env.calls.executeScript.filter((d) => d.func && /SynthIDDropZone/.test(String(d.func)));
      if (on && lastTriggerSeq !== null && lastTriggerSeq > lastOffSeq) {
        assert.ok(loads.some((d) => d.target.tabId === 1 && d.startSeq > lastTriggerSeq), "the open tab got the drop zone");
      }
      if (!on) {
        // A tab that finished loading it after the last switch-off never heard about it: it must be switched off.
        for (const load of loads.filter((d) => d.target.tabId === 1 && d.endSeq > lastOffSeq)) {
          assert.ok(disables.some((d) => d.target.tabId === 1 && d.startSeq > load.endSeq), "loaded after the switch-off and left on");
        }
      }
      if (!loads.length) assert.equal(disables.length, 0);
      assert.ok(env.calls.executeScript.every((d) => d.injectImmediately === true), "every injected script runs immediately");
    }), runs(30));
});

test("[33f1849 B9] the popup's drop-zone sync replies with the real outcome of each step, and a later sync recovers", async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(fc.record({ on: fc.boolean(), fails: fc.boolean() }), { minLength: 1, maxLength: 6 }),
    async (steps) => {
      const env = await H.loadBackground({ syncStorage: { dropZone: false } });
      let fail = false;
      const s = env.browser.scripting;
      for (const name of ["registerContentScripts", "unregisterContentScripts"]) {
        const real = s[name];
        s[name] = async (arg) => { if (fail) throw new Error(`${name} failed`); return real(arg); };
      }
      let registered = false;
      for (const step of steps) {
        env.syncStorage.dropZone = step.on;
        fail = step.fails;
        const needsChange = step.on !== registered;
        const reply = H.plain(await env.send({ type: "synthid:syncDropZone" }, { id: EXT_ID, url: POPUP_URL }));
        const ok = !(needsChange && step.fails);
        assert.deepEqual(reply, { ok });
        if (ok) registered = step.on;
        assert.equal(env.registeredScripts.size, registered ? 1 : 0);
      }
    }), runs(25));
});


// ---------------------------------------------------------------------------------------------------------------
// Code injected into pages trusts only a plain-object global

function globalShape(shape, method, spy) {
  switch (shape) {
    case "absent": return undefined;
    case "null": return null;
    case "plain": return { [method]: spy };
    case "crossRealm": return Object.assign(vm.runInNewContext("({})"), { [method]: spy });
    case "notCallable": return { [method]: {} };
    case "function": return Object.assign(function SynthIDGlobal() {}, { [method]: spy });
    case "array": return Object.assign([], { [method]: spy });
    case "element": return { [Symbol.toStringTag]: "HTMLDivElement", [method]: spy }; // a DOM named property
    default: return "SynthIDGlobal";
  }
}
const SHAPES = ["absent", "null", "plain", "crossRealm", "notCallable", "function", "array", "element", "string"];
test("[da24479][33f1849 X3/X6] injected hide, drop-zone switch-off and right-click code call a page global only when it is a plain object", async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom(...SHAPES), fc.constantFrom(...SHAPES), fc.constantFrom(...SHAPES),
    async (bannerShape, zoneShape, targetShape) => {
      const env = await H.loadBackground({ chrome: true });
      env.addTab({ id: 1, active: false });
      // Capture the code: a notice hide, a drop-zone switch-off (turned off while loading), and Chrome's finder.
      env.scriptHandler = async (d) => {
        if ((d.files || []).includes(DROP_ZONE_JS) && env.syncStorage.dropZone !== false) {
          env.syncStorage.dropZone = false;
          env.events.storageOnChanged.fire({ dropZone: { oldValue: true, newValue: false } }, "sync");
        }
        return [{}];
      };
      env.inContext("hideNotice")(1);
      env.events.onInstalled.fire({ reason: "update" });
      env.click({ menuItemId: "find-media", pageUrl: PAGE_URL, frameId: 0 }, H.sourceTab());
      const find = (pred) => env.calls.executeScript.find((d) => d.func && pred(d));
      const [hide, disable, finder] = await H.waitFor(() => {
        const found = [find((d) => d.args?.[0] === "notice"), find((d) => /SynthIDDropZone/.test(String(d.func))),
          find((d) => d.args?.length === 1 && d.args[0] === null)];
        return found.every(Boolean) && found;
      }, "the injected code");
      const calls = [];
      const spy = (name) => (...args) => (calls.push([name, ...args]), null);
      const trusted = (shape) => shape === "plain" || shape === "crossRealm";
      H.runInjected(hide, { SynthIDBanner: globalShape(bannerShape, "hide", spy("hide")) });
      H.runInjected(disable, { SynthIDDropZone: globalShape(zoneShape, "disable", spy("disable")) });
      const found = H.plain(H.runInjected(finder, {
        browser: {}, SynthIDResolve: { fromElement: () => null },
        SynthIDContextTarget: globalShape(targetShape, "take", spy("take")),
      }));
      const expected = [...(trusted(bannerShape) ? [["hide", "notice"]] : []), ...(trusted(zoneShape) ? [["disable"]] : []),
        ...(trusted(targetShape) ? [["take"]] : [])];
      assert.deepEqual(calls, expected);
      assert.deepEqual(found, trusted(targetShape) ? null : { noTarget: true });
    }), runs(30));
});

// ---------------------------------------------------------------------------------------------------------------
// Message guards

const SENDER_URLS = [POPUP_URL, POPUP_URL + "?view=settings", EXT_BASE + "src/popup/other.html", EXT_BASE + "src/options/options.html",
  "https://evil.example/src/popup/popup.html", SYNTHID_URL, SYNTHID_URL + "upload", "https://synthid.com.evil.example/",
  "http://synthid.com/", PAGE_URL, undefined];
const MESSAGE_TYPES = ["synthid:getPending", "synthid:attached", "synthid:clear", "synthid:syncDropZone", "synthid:startPicker",
  "synthid:granted", "synthid:openSettings", "nope", "constructor", "__proto__", "hasOwnProperty", "toString"];
test("[86235bf][b797523][a057379][de49da0] for any sender and message type, only the right sender is served; others are refused and change nothing", async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(fc.record({
      type: fc.constantFrom(...MESSAGE_TYPES), url: fc.constantFrom(...SENDER_URLS), otherExtension: fc.boolean(), withTab: fc.boolean(),
    }), { minLength: 1, maxLength: 5 }),
    async (messages) => {
      const env = await H.loadBackground({ syncStorage: { dropZone: false } });
      env.click(H.imageClick(H.dataUrl([1, 2, 3])), env.addTab(H.sourceTab()));
      await H.waitFor(() => env.createdTabs.length === 1, "synthid tab");
      const id = env.createdTabs[0].id;
      await H.waitFor(() => env.inContext("tabDiskOps.size === 0"), "record written");
      env.syncStorage.dropZone = true; // only a sync the popup asks for may register it now
      let exists = true, autoAttach = true;
      const baseScripts = env.calls.executeScript.length;
      for (const m of messages) {
        const sender = { id: m.otherExtension ? "other@ext" : EXT_ID, ...(m.url !== undefined && { url: m.url }), ...(m.withTab && { tab: { id } }) };
        const reply = H.plain(await env.send({ type: m.type, tabId: 5, signInRequired: false }, sender));
        const fromSynthid = m.withTab && typeof m.url === "string" && m.url.startsWith(SYNTHID_URL);
        const fromPopup = typeof m.url === "string" && m.url.startsWith(POPUP_URL);
        let want;
        if (m.otherExtension || !["synthid:getPending", "synthid:attached", "synthid:clear", "synthid:syncDropZone", "synthid:startPicker"].includes(m.type)) want = null;
        else if (m.type === "synthid:getPending") want = fromSynthid && exists ? "found" : { found: false };
        else if (m.type === "synthid:attached" || m.type === "synthid:clear") want = { ok: fromSynthid };
        else want = { ok: fromPopup };
        if (want === "found") assert.equal(reply.found, true, JSON.stringify(m));
        else assert.deepEqual(reply, want, JSON.stringify(m));
        if (fromSynthid && !m.otherExtension && m.type === "synthid:clear") exists = false;
        if (fromSynthid && !m.otherExtension && m.type === "synthid:attached") autoAttach = false;
        await H.waitFor(() => env.inContext("tabDiskOps.size === 0"), "disk ops");
      }
      const rec = await H.getPending(env, id);
      assert.equal(rec.found, exists);
      if (exists) assert.equal(rec.autoAttach, autoAttach);
      const started = messages.some((m) => !m.otherExtension && m.type === "synthid:startPicker" && typeof m.url === "string" && m.url.startsWith(POPUP_URL));
      const pickerCalls = env.calls.executeScript.slice(baseScripts).filter((d) => (d.files || []).includes(PICKER_JS));
      assert.equal(pickerCalls.length > 0, started, "pick mode only from the popup");
      assert.ok(pickerCalls.every((d) => d.target.tabId === 5));
      const synced = messages.some((m) => !m.otherExtension && m.type === "synthid:syncDropZone" && typeof m.url === "string" && m.url.startsWith(POPUP_URL));
      assert.equal(env.registeredScripts.size, synced ? 1 : 0, "drop zone synced only from the popup");
      assert.equal(env.calls.permissionsRequest.length, 0);
      assert.equal(env.calls.tabsCreate.length, 1, "no message opens a tab");
    }), runs(25));
});
