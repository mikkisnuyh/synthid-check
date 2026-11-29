"use strict";

(function () {
  const DB_NAME = "synthid-check";
  const STORE = "pending";
  const TTL_MS = 10 * 60 * 1000;

  let dbPromise = null;
  let currentDb = null;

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

  function put(record) {
    const full = {
      createdAt: Date.now(),
      autoAttach: true,
      attachedAt: null,
      signInSeen: false,
      ...record,
    };
    return withStore("readwrite", (store) => {
      store.put(full);
    });
  }

  // The expiry check and the delete share one transaction, so a fresh record
  // put() between them can't be deleted as if it were the expired one.
  async function get(tabId) {
    const out = { value: null };
    await withStore("readwrite", (store) => {
      const getReq = store.get(tabId);
      getReq.onsuccess = () => {
        const rec = getReq.result;
        if (!rec) return;
        if (isExpired(rec)) store.delete(tabId);
        else out.value = rec;
      };
    });
    return out.value;
  }

  // `patch` is an object, or a function (record) => patch that runs inside the
  // transaction so read-modify-write is atomic; returning null/undefined leaves
  // the record unchanged. Expired records are deleted, never revived.
  // Resolves with the stored record, or null if there is none.
  async function update(tabId, patch) {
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
    return out.value;
  }

  function remove(tabId) {
    return withStore("readwrite", (store) => {
      store.delete(tabId);
    });
  }

  function clear() {
    return withStore("readwrite", (store) => {
      store.clear();
    });
  }

  function purgeExpired() {
    const now = Date.now();
    return withStore("readwrite", (store) => {
      const cursorReq = store.openCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) return;
        if (isExpired(cursor.value, now)) cursor.delete();
        cursor.continue();
      };
    });
  }

  globalThis.SynthIDPending = { TTL_MS, put, get, update, remove, clear, purgeExpired };
})();
