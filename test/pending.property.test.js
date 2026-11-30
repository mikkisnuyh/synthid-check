"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { IDBFactory } = require("fake-indexeddb");
const { fc, runs } = require("./helpers/fc");

const PENDING_SRC = fs.readFileSync(path.join(__dirname, "..", "src", "lib", "pending.js"), "utf8");
const TTL_MS = 10 * 60 * 1000;

function makePending(startNow = 1_000_000_000) {
  let now = startNow;
  const idb = new IDBFactory();
  const FakeDate = Object.assign(
    function (...args) {
      return args.length ? new Date(...args) : new Date(now);
    },
    Date,
    { now: () => now },
  );
  const context = vm.createContext({
    indexedDB: idb,
    Date: FakeDate,
    setTimeout,
    clearTimeout,
  });
  new vm.Script(PENDING_SRC, { filename: "src/lib/pending.js" }).runInContext(context);
  return {
    pending: context.SynthIDPending,
    idb,
    advance: (ms) => {
      now += ms;
    },
    now: () => now,
  };
}

function readAllRaw(idb, version) {
  return new Promise((resolve, reject) => {
    const req = idb.open("synthid-check", version);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains("pending")) req.result.createObjectStore("pending", { keyPath: "tabId" });
    };
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction("pending", "readonly");
      const all = tx.objectStore("pending").getAll();
      all.onerror = () => reject(all.error);
      tx.oncomplete = () => {
        const map = new Map(all.result.map((r) => [r.tabId, JSON.parse(JSON.stringify(r))]));
        db.close();
        resolve(map);
      };
    };
  });
}

const isExpiredModel = (rec, now) => !rec || typeof rec.createdAt !== "number" || now - rec.createdAt > TTL_MS;

test("[33f1849/#24 P3] concurrent get() on an expired record never deletes a fresh put()", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 1, max: 50 }),
      fc.integer({ min: 1, max: 3_600_000 }),
      fc.stringMatching(/^[a-z0-9_-]{1,12}\.png$/),
      fc.integer({ min: 1, max: 3 }),
      async (tabId, expiredBy, freshName, extraGets) => {
        const env = makePending();
        await env.pending.put({ tabId, createdAt: env.now() - TTL_MS - expiredBy, name: "stale.png" });
        await env.pending.put({ tabId: tabId + 100, name: "other.png" });

        const ops = [env.pending.put({ tabId, name: freshName })];
        for (let i = 0; i < extraGets; i++) ops.splice(i % 2, 0, env.pending.get(tabId));
        await Promise.all(ops);

        const after = await env.pending.get(tabId);
        assert.ok(after, "fresh record was deleted by concurrent expired get()");
        assert.equal(after.name, freshName);
        assert.equal((await env.pending.get(tabId + 100)).name, "other.png");
      },
    ),
    runs(25),
  );
});

test("[33f1849/#24 P2/B18 & bf5e325/#23] model equivalence: update() never revives expired records, aborts on error, and preserves tabId", async () => {
  const tabArb = fc.integer({ min: 1, max: 4 });
  const opArb = fc.oneof(
    fc.record({
      kind: fc.constant("put"),
      tabId: tabArb,
      name: fc.stringMatching(/^[a-z]{1,6}\.png$/),
      age: fc.constantFrom(0, TTL_MS - 1, TTL_MS, TTL_MS + 1, "bad"),
    }),
    fc.record({ kind: fc.constant("advance"), ms: fc.constantFrom(0, 1, 1000, TTL_MS, TTL_MS + 1) }),
    fc.record({ kind: fc.constant("get"), tabId: tabArb }),
    fc.record({ kind: fc.constant("remove"), tabId: tabArb }),
    fc.record({ kind: fc.constant("clear") }),
    fc.record({ kind: fc.constant("purge") }),
    fc.record({
      kind: fc.constant("update"),
      tabId: tabArb,
      mode: fc.constantFrom("obj", "fn", "null", "undefined", "rekey", "throw"),
      flag: fc.boolean(),
    }),
  );

  await fc.assert(
    fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 25 }), async (ops) => {
      const env = makePending();
      const model = new Map();

      for (const op of ops) {
        if (op.kind === "advance") {
          env.advance(op.ms);
        } else if (op.kind === "put") {
          const createdAt = op.age === "bad" ? "not-a-number" : env.now() - op.age;
          const rec = { createdAt, autoAttach: true, attachedAt: null, signInSeen: false, tabId: op.tabId, name: op.name };
          await env.pending.put({ tabId: op.tabId, name: op.name, createdAt });
          model.set(op.tabId, rec);
        } else if (op.kind === "get") {
          const got = await env.pending.get(op.tabId);
          const m = model.get(op.tabId);
          if (!m || isExpiredModel(m, env.now())) {
            model.delete(op.tabId);
            assert.equal(got, null);
          } else {
            assert.deepEqual(JSON.parse(JSON.stringify(got)), m);
          }
        } else if (op.kind === "remove") {
          await env.pending.remove(op.tabId);
          model.delete(op.tabId);
        } else if (op.kind === "clear") {
          await env.pending.clear();
          model.clear();
        } else if (op.kind === "purge") {
          await env.pending.purgeExpired();
          for (const [k, v] of model) if (isExpiredModel(v, env.now())) model.delete(k);
        } else if (op.kind === "update") {
          const m = model.get(op.tabId);
          const patch =
            op.mode === "obj"
              ? { autoAttach: op.flag }
              : op.mode === "fn"
                ? (r) => ({ signInSeen: !r.signInSeen, autoAttach: op.flag })
                : op.mode === "null"
                  ? () => null
                  : op.mode === "undefined"
                    ? () => undefined
                    : op.mode === "rekey"
                      ? { tabId: 999, autoAttach: op.flag }
                      : () => {
                          throw new Error("updater-boom");
                        };

          if (op.mode === "throw" && m && !isExpiredModel(m, env.now())) {
            await assert.rejects(env.pending.update(op.tabId, patch), /updater-boom/);
          } else {
            const updated = await env.pending.update(op.tabId, patch);
            if (!m || isExpiredModel(m, env.now())) {
              model.delete(op.tabId);
              assert.equal(updated, null);
            } else {
              const p = typeof patch === "function" ? patch(m) : patch;
              const expected = p == null ? m : { ...m, ...p, tabId: op.tabId };
              model.set(op.tabId, expected);
              assert.deepEqual(JSON.parse(JSON.stringify(updated)), expected);
            }
          }
        }
      }

      const raw = await readAllRaw(env.idb, 1);
      assert.equal(raw.size, model.size);
      for (const [k, v] of model) assert.deepEqual(raw.get(k), v);
    }),
    runs(25),
  );
});

test("[33f1849/#24 P4] onversionchange, deleteDatabase, and closed handles never block upgrades and transparently reopen", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.integer({ min: 1, max: 3 }), { minLength: 1, maxLength: 5 }),
      fc.array(fc.constantFrom("delete", "close", "invalidState"), { minLength: 1, maxLength: 4 }),
      async (tabIds, interruptions) => {
        const openedDbs = [];
        let forceInvalidStateOnce = false;
        const env = makePending();
        const origOpen = env.idb.open.bind(env.idb);
        env.idb.open = (...args) => {
          const req = origOpen(...args);
          req.addEventListener("success", () => {
            const db = req.result;
            openedDbs.push(db);
            const origTx = db.transaction.bind(db);
            db.transaction = (...txArgs) => {
              if (forceInvalidStateOnce) {
                forceInvalidStateOnce = false;
                const err = new Error("Connection is closing");
                err.name = "InvalidStateError";
                throw err;
              }
              return origTx(...txArgs);
            };
          });
          return req;
        };

        for (const id of tabIds) await env.pending.put({ tabId: id, name: `f${id}.png` });

        for (let i = 0; i < interruptions.length; i++) {
          const kind = interruptions[i];
          if (kind === "delete") {
            let blocked = false;
            await new Promise((resolve, reject) => {
              const req = env.idb.deleteDatabase("synthid-check");
              req.onblocked = () => { blocked = true; };
              req.onsuccess = () => resolve();
              req.onerror = () => reject(req.error);
            });
            assert.equal(blocked, false, "deleteDatabase was blocked");
          } else if (kind === "close") {
            const db = openedDbs.at(-1);
            db.close();
            db.onclose?.();
          } else {
            forceInvalidStateOnce = true;
          }

          await env.pending.put({ tabId: 20 + i, name: `after-${i}.png` });
          assert.equal((await env.pending.get(20 + i))?.name, `after-${i}.png`);
        }

        // Finally an external version upgrade must never be blocked either.
        let blocked = false;
        const db = await new Promise((resolve, reject) => {
          const req = env.idb.open("synthid-check", 2);
          req.onblocked = () => { blocked = true; };
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        db.close();
        assert.equal(blocked, false, "upgrade to v2 was blocked");
      },
    ),
    runs(15),
  );
});

test("[bf5e325/#23] knownKeys cache and writing refcount never lose or invent records under concurrent ops", async () => {
  const stepArb = fc.record({
    kind: fc.constantFrom("put", "get", "update", "remove", "purge", "clear"),
    tabId: fc.integer({ min: 1, max: 4 }),
    name: fc.stringMatching(/^[a-z]{1,5}\.png$/),
  });

  await fc.assert(
    fc.asyncProperty(
      fc.boolean(),
      fc.array(stepArb, { minLength: 3, maxLength: 12 }),
      async (startWithClear, steps) => {
        const env = makePending();
        // Prime knownKeys as a Set via either clear() or purgeExpired().
        if (startWithClear) await env.pending.clear();
        else await env.pending.purgeExpired();

        await Promise.all(
          steps.map((s) => {
            if (s.kind === "put") return env.pending.put({ tabId: s.tabId, name: s.name });
            if (s.kind === "get") return env.pending.get(s.tabId);
            if (s.kind === "update") return env.pending.update(s.tabId, { signInSeen: true });
            if (s.kind === "remove") return env.pending.remove(s.tabId);
            if (s.kind === "purge") return env.pending.purgeExpired();
            return env.pending.clear();
          }),
        );

        const disk = await readAllRaw(env.idb, 1);
        for (let id = 1; id <= 4; id++) {
          const got = await env.pending.get(id);
          const expected = disk.get(id) || null;
          assert.deepEqual(got ? JSON.parse(JSON.stringify(got)) : null, expected);
        }
      },
    ),
    runs(25),
  );
});
