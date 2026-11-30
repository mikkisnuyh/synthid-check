"use strict";

(function () {
  const DB_NAME = "synthid-check";
  const STORE = "pending";
  const TTL_MS = 10 * 60 * 1000;

  let dbPromise = null;
  let currentDb = null;
  // Keys that may be stored, so a lookup for any other key needs no
  // transaction. Relies on this module being the store's only writer (only the
  // background loads it). null (unknown) until purgeExpired() or clear() has seen the
  // whole store, and again after the connection is lost.
  let knownKeys = null;
  // tabId -> number of put() calls not yet committed. A key being written
  // always counts as known, so a get() during a put() still reaches the store
  // (and waits for the write) instead of answering from a stale set.
  const writing = new Map();

  function mayExist(tabId) {
    return knownKeys === null || knownKeys.has(tabId) || writing.has(tabId);
  }

  // Called after a committed transaction found no record (or deleted it).
  function dropKey(tabId) {
    if (knownKeys !== null && !writing.has(tabId)) knownKeys.delete(tabId);
  }

  function req(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  function done(tx) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error("Transaction aborted"));
    });
  }

  // Forget a connection that closed (storage cleared, browser shutting down) or
  // that another context wants to upgrade, so the next call reopens instead of
  // failing forever on a dead handle.
  function forget(db) {
    if (currentDb !== db) return;
    currentDb = null;
    dbPromise = null;
    knownKeys = null;
  }

  function open() {
    if (!dbPromise) {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore(STORE, { keyPath: "tabId" });
      };
      dbPromise = req(request).then(
        (db) => {
          currentDb = db;
          db.onclose = () => forget(db);
          db.onversionchange = () => {
            forget(db);
            db.close();
          };
          return db;
        },
        (e) => {
          dbPromise = null;
          throw e;
        },
      );
    }
    return dbPromise;
  }

  // Runs fn(store) inside one transaction and resolves with fn's return value
  // once the transaction commits. fn must not return a promise: request results
  // are read in their onsuccess handlers, so a failed request surfaces only as
  // the transaction's rejection, never as a second, unhandled one.
  async function withStore(mode, fn, retry = true) {
    const db = await open();
    let tx;
    try {
      tx = db.transaction(STORE, mode);
    } catch (e) {
      // The connection is closing; reopen once.
      forget(db);
      if (retry && e && e.name === "InvalidStateError") return withStore(mode, fn, false);
      throw e;
    }
    const committed = done(tx);
    let result;
    try {
      result = fn(tx.objectStore(STORE));
    } catch (e) {
      committed.catch(() => {});
      try {
        tx.abort();
      } catch {
        // Already finished.
      }
      throw e;
    }
    await committed;
    return result;
  }

  function isExpired(record, now = Date.now()) {
    return !record || typeof record.createdAt !== "number" || now - record.createdAt > TTL_MS;
  }

  async function put(record) {
    const full = {
      createdAt: Date.now(),
      autoAttach: true,
      attachedAt: null,
      signInSeen: false,
      ...record,
    };
    const key = full.tabId;
    writing.set(key, (writing.get(key) || 0) + 1);
    try {
      await withStore("readwrite", (store) => {
        store.put(full);
      });
      if (knownKeys !== null) knownKeys.add(key);
    } finally {
      const n = writing.get(key) - 1;
      if (n > 0) writing.set(key, n);
      else writing.delete(key);
    }
  }

  async function get(tabId) {
    if (!mayExist(tabId)) return null;
    // Usually the record is live or missing: a readonly transaction answers
    // without queueing behind other writes.
    const out = { value: null };
    await withStore("readonly", (store) => {
      const getReq = store.get(tabId);
      getReq.onsuccess = () => {
        out.value = getReq.result || null;
      };
    });
    if (out.value && !isExpired(out.value)) return out.value;
    let gone = !out.value;
    if (out.value) {
      // Expired: the expiry check and the delete share one transaction, so a
      // fresh record put() since the read can't be deleted as if it were the
      // expired one. This call still answers as of its read: null.
      await withStore("readwrite", (store) => {
        const getReq = store.get(tabId);
        getReq.onsuccess = () => {
          const rec = getReq.result;
          if (rec && !isExpired(rec)) return;
          if (rec) store.delete(tabId);
          gone = true;
        };
      });
    }
    if (gone) dropKey(tabId);
    return null;
  }

  // `patch` is an object, or a function (record) => patch that runs inside the
  // transaction so read-modify-write is atomic; returning null/undefined leaves
  // the record unchanged. Expired records are deleted, never revived.
  // Resolves with the stored record, or null if there is none.
  async function update(tabId, patch) {
    if (!mayExist(tabId)) return null;
    const out = { value: null, error: null };
    try {
      await withStore("readwrite", (store) => {
        const getReq = store.get(tabId);
        getReq.onsuccess = () => {
          const rec = getReq.result;
          if (!rec) return;
          if (isExpired(rec)) {
            store.delete(tabId);
            return;
          }
          let p;
          try {
            p = typeof patch === "function" ? patch(rec) : patch;
          } catch (e) {
            out.error = e;
            store.transaction.abort();
            return;
          }
          if (p == null) {
            out.value = rec;
            return;
          }
          out.value = { ...rec, ...p, tabId };
          store.put(out.value);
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
    await withStore("readwrite", (store) => {
      store.delete(tabId);
    });
    dropKey(tabId);
  }

  async function clear() {
    await withStore("readwrite", (store) => {
      store.clear();
    });
    knownKeys = new Set();
  }

  async function purgeExpired() {
    const now = Date.now();
    const keys = new Set();
    await withStore("readwrite", (store) => {
      const cursorReq = store.openCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) return;
        if (isExpired(cursor.value, now)) cursor.delete();
        else keys.add(cursor.key);
        cursor.continue();
      };
    });
    knownKeys = keys;
  }

  globalThis.SynthIDPending = { TTL_MS, put, get, update, remove, clear, purgeExpired };
})();
