"use strict";

(function () {
  const STORE = "pending", TTL_MS = 10 * 60 * 1000;
  let dbPromise = null, currentDb = null, knownKeys = null;
  const writing = new Map(); // tabId -> in-flight put() count

  const mayExist = (tabId) => knownKeys === null || knownKeys.has(tabId) || writing.has(tabId);
  const dropKey = (tabId) => { if (knownKeys !== null && !writing.has(tabId)) knownKeys.delete(tabId); };
  const isExpired = (r, now = Date.now()) => !r || typeof r.createdAt !== "number" || now - r.createdAt > TTL_MS;
  const req = (r) => new Promise((ok, fail) => { r.onsuccess = () => ok(r.result); r.onerror = () => fail(r.error); });
  const done = (tx) => new Promise((ok, fail) => {
    tx.oncomplete = () => ok();
    tx.onerror = () => fail(tx.error);
    tx.onabort = () => fail(tx.error || new Error("Transaction aborted"));
  });

  function forget(db) {
    if (currentDb !== db) return;
    currentDb = dbPromise = knownKeys = null;
  }

  function open() {
    if (!dbPromise) {
      const r = indexedDB.open("synthid-check", 1);
      r.onupgradeneeded = () => r.result.createObjectStore(STORE, { keyPath: "tabId" });
      dbPromise = req(r).then(
        (db) => {
          currentDb = db;
          db.onclose = () => forget(db);
          db.onversionchange = () => { forget(db); db.close(); };
          return db;
        },
        (e) => { dbPromise = null; throw e; },
      );
    }
    return dbPromise;
  }

  // Runs fn(store) in one transaction and awaits commit; fn must not return a detached promise.
  async function withStore(mode, fn, retry = true) {
    const db = await open();
    let tx;
    try {
      tx = db.transaction(STORE, mode);
    } catch (e) {
      forget(db);
      if (retry && e?.name === "InvalidStateError") return withStore(mode, fn, false);
      throw e;
    }
    const committed = done(tx);
    let result;
    try {
      result = fn(tx.objectStore(STORE));
    } catch (e) {
      committed.catch(() => {});
      try { tx.abort(); } catch {}
      throw e;
    }
    await committed;
    return result;
  }

  async function put(record) {
    const full = { createdAt: Date.now(), autoAttach: true, attachedAt: null, signInSeen: false, ...record };
    const key = full.tabId;
    writing.set(key, (writing.get(key) || 0) + 1);
    try {
      await withStore("readwrite", (s) => { s.put(full); });
      if (knownKeys !== null) knownKeys.add(key);
    } finally {
      const n = writing.get(key) - 1;
      if (n > 0) writing.set(key, n); else writing.delete(key);
    }
  }

  async function get(tabId) {
    if (!mayExist(tabId)) return null;
    const out = { value: null };
    await withStore("readonly", (s) => { const g = s.get(tabId); g.onsuccess = () => { out.value = g.result || null; }; });
    if (out.value && !isExpired(out.value)) return out.value;
    let gone = !out.value;
    if (out.value) {
      // Atomic re-check + delete so a fresh put() in between is never deleted.
      await withStore("readwrite", (s) => {
        const g = s.get(tabId);
        g.onsuccess = () => {
          const rec = g.result;
          if (rec && !isExpired(rec)) return;
          if (rec) s.delete(tabId);
          gone = true;
        };
      });
    }
    if (gone) dropKey(tabId);
    return null;
  }

  async function update(tabId, patch) {
    if (!mayExist(tabId)) return null;
    const out = { value: null, error: null };
    try {
      await withStore("readwrite", (s) => {
        const g = s.get(tabId);
        g.onsuccess = () => {
          const rec = g.result;
          if (!rec) return;
          if (isExpired(rec)) return void s.delete(tabId);
          let p;
          try { p = typeof patch === "function" ? patch(rec) : patch; }
          catch (e) { out.error = e; s.transaction.abort(); return; }
          if (p == null) return void (out.value = rec);
          out.value = { ...rec, ...p, tabId };
          s.put(out.value);
        };
      });
    } catch (e) {
      throw out.error || e;
    }
    if (!out.value) dropKey(tabId);
    return out.value;
  }

  async function remove(tabId) {
    if (!mayExist(tabId)) return;
    await withStore("readwrite", (s) => { s.delete(tabId); });
    dropKey(tabId);
  }

  async function clear() {
    await withStore("readwrite", (s) => { s.clear(); });
    knownKeys = new Set();
  }

  async function purgeExpired() {
    const now = Date.now(), keys = new Set();
    await withStore("readwrite", (s) => {
      const c = s.openCursor();
      c.onsuccess = () => {
        const cur = c.result;
        if (!cur) return;
        if (isExpired(cur.value, now)) cur.delete(); else keys.add(cur.key);
        cur.continue();
      };
    });
    knownKeys = keys;
  }

  globalThis.SynthIDPending = { TTL_MS, put, get, update, remove, clear, purgeExpired };
})();
