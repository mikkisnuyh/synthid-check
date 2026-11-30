"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { fc, runs } = require("./helpers/fc");
const { build, chromeManifest, merge, referencedFiles } = require("../scripts/build-chrome.js");

const ROOT = path.join(__dirname, "..");
const FIREFOX = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function refMerge(base, overrides) {
  const out = { ...base };
  for (const [k, v] of Object.entries(overrides)) {
    if (k.startsWith("+")) {
      const target = k.slice(1);
      out[target] = [...(out[target] || []), ...v];
    } else if (v === null) {
      delete out[k];
    } else if (isPlainObject(v) && isPlainObject(out[k])) {
      out[k] = refMerge(out[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

const keyArb = fc.stringMatching(/^[a-z_]{1,8}$/);
const jsonLeafArb = fc.oneof(fc.string({ maxLength: 10 }), fc.integer({ min: -50, max: 50 }), fc.boolean());
const plainObjArb = fc.letrec((tie) => ({
  val: fc.oneof(
    { depthSize: "small" },
    jsonLeafArb,
    fc.array(jsonLeafArb, { maxLength: 4 }),
    tie("obj"),
  ),
  obj: fc.dictionary(keyArb, tie("val"), { maxKeys: 5, noNullPrototype: true }),
})).obj;

test("[1e5b9da & 5da1130] merge() recursively merges objects, deletes null keys, appends +key arrays, and never mutates inputs", () => {
  const overrideEntryArb = fc.tuple(keyArb, fc.oneof(fc.constant("set"), fc.constant("null"), fc.constant("append"), fc.constant("obj")), fc.array(jsonLeafArb, { maxLength: 3 }), plainObjArb);
  const overridesArb = fc.array(overrideEntryArb, { maxLength: 6 }).map((entries) => {
    const o = {};
    const used = new Set();
    for (const [k, mode, arr, sub] of entries) {
      if (used.has(k)) continue;
      used.add(k);
      if (mode === "null") o[k] = null;
      else if (mode === "append") o["+" + k] = arr;
      else if (mode === "obj") o[k] = sub;
      else o[k] = arr;
    }
    return o;
  });

  fc.assert(
    fc.property(plainObjArb, overridesArb, (base, overrides) => {
      // Domain precondition for `+k`: base[k] (if present) is an array.
      const cleanBase = structuredClone(base);
      for (const k of Object.keys(overrides)) {
        if (k.startsWith("+")) {
          const target = k.slice(1);
          if (target in cleanBase && !Array.isArray(cleanBase[target])) cleanBase[target] = [cleanBase[target]];
        }
      }
      const baseCopy = structuredClone(cleanBase);
      const ovCopy = structuredClone(overrides);
      const got = merge(cleanBase, overrides);
      assert.deepEqual(cleanBase, baseCopy);
      assert.deepEqual(overrides, ovCopy);
      assert.deepEqual(got, refMerge(cleanBase, overrides));
      for (const [k, v] of Object.entries(overrides)) {
        if (k.startsWith("+")) assert.equal(k in got, false);
        else if (v === null) assert.equal(k in got, false);
      }
    }),
  );
});

test("[1e5b9da & 5da1130] chromeManifest() rewrites menus to contextMenus in order and applies overrides", () => {
  const permArb = fc.array(fc.constantFrom("menus", "activeTab", "scripting", "storage", "clipboardWrite", "tabs"), { maxLength: 8 });
  const csArb = fc.array(
    fc.record({ matches: fc.constant(["https://example.com/*"]), js: fc.array(fc.stringMatching(/^src\/[a-z]+\.js$/), { minLength: 1, maxLength: 2 }) }),
    { maxLength: 3 },
  );

  fc.assert(
    fc.property(permArb, csArb, csArb, fc.string({ maxLength: 120 }), (permissions, ffCs, extraCs, desc) => {
      const ff = {
        manifest_version: 3,
        name: "Test",
        version: "1.0.0",
        description: "ff",
        permissions,
        content_scripts: ffCs,
        browser_specific_settings: { gecko: { id: "@test" } },
      };
      const ov = {
        description: desc,
        browser_specific_settings: null,
        "+content_scripts": extraCs,
      };
      const out = chromeManifest(ff, ov);
      assert.equal(out.permissions.includes("menus"), false);
      assert.deepEqual(
        out.permissions,
        permissions.map((p) => (p === "menus" ? "contextMenus" : p)),
      );
      assert.equal("browser_specific_settings" in out, false);
      assert.equal(out.description, desc);
      assert.deepEqual(out.content_scripts, [...ffCs, ...extraCs]);
    }),
  );
});

test("[1e5b9da] referencedFiles() returns the exact deduplicated set of all manifest-referenced paths", () => {
  const filePathArb = fc.stringMatching(/^[a-z]{1,6}\/[a-z0-9_-]{1,8}\.(js|css|png|svg|html)$/);
  const iconFieldArb = fc.oneof(
    fc.constant(undefined),
    filePathArb,
    fc.dictionary(fc.constantFrom("16", "32", "48", "128"), filePathArb, { maxKeys: 4 }),
  );
  const manifestArb = fc.record({
    icons: iconFieldArb,
    action: fc.option(
      fc.record({
        default_icon: iconFieldArb,
        default_popup: fc.option(filePathArb, { nil: undefined }),
      }),
      { nil: undefined },
    ),
    background: fc.option(fc.record({ service_worker: fc.option(filePathArb, { nil: undefined }) }), { nil: undefined }),
    content_scripts: fc.option(
      fc.array(
        fc.record({
          js: fc.option(fc.array(filePathArb, { maxLength: 3 }), { nil: undefined }),
          css: fc.option(fc.array(filePathArb, { maxLength: 2 }), { nil: undefined }),
        }),
        { maxLength: 3 },
      ),
      { nil: undefined },
    ),
  });

  fc.assert(
    fc.property(manifestArb, (m) => {
      const files = referencedFiles(m);
      const expected = new Set();
      const addIcon = (v) => {
        if (typeof v === "string") expected.add(v);
        else if (v) for (const f of Object.values(v)) expected.add(f);
      };
      addIcon(m.icons);
      addIcon(m.action?.default_icon);
      if (m.action?.default_popup) expected.add(m.action.default_popup);
      if (m.background?.service_worker) expected.add(m.background.service_worker);
      for (const cs of m.content_scripts || []) {
        for (const f of [...(cs.js || []), ...(cs.css || [])]) expected.add(f);
      }
      assert.equal(new Set(files).size, files.length);
      assert.deepEqual(new Set(files), expected);
    }),
  );
});

test("[8b7a52b & 45697d3] manifest descriptions satisfy Firefox (<=250) and Chrome (<=132) store limits", () => {
  assert.ok(FIREFOX.description.length > 0 && FIREFOX.description.length <= 250, `Firefox description=${FIREFOX.description.length}`);
  const chrome = chromeManifest();
  assert.ok(chrome.description.length > 0 && chrome.description.length <= 132, `Chrome description=${chrome.description.length}`);
});

test("[e50a9c4] Chrome build and Firefox web-ext ignore rules preserve every required file per target", async (t) => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "synthid-build-prop-"));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));

  const { manifest } = build(out);
  const walkFiles = (dir, prefix = "") => {
    const outList = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) outList.push(...walkFiles(path.join(dir, entry.name), rel));
      else outList.push(rel);
    }
    return outList;
  };

  // Every source file in src/, every icon in icons/ and chrome/icons/, and all manifest references must exist in Chrome build.
  const srcFiles = walkFiles(path.join(ROOT, "src"), "src");
  const chromeIconFiles = fs.readdirSync(path.join(ROOT, "chrome", "icons")).map((f) => `icons/${f}`);
  const chromeRequired = [...new Set([...srcFiles, ...chromeIconFiles, "icons/icon.svg", "LICENSE", ...referencedFiles(manifest), ...FIREFOX.background.scripts])];
  assert.ok(chromeRequired.includes("src/content/context-target.js"));
  for (const rel of chromeRequired) {
    assert.ok(fs.existsSync(path.join(out, rel)), `missing in Chrome build: ${rel}`);
  }

  // Chrome's zip script must bypass web-ext-config.mjs so context-target.js is not stripped from the Chrome zip.
  assert.match(PKG.scripts["build:chrome"], /--no-config-discovery/);

  // Firefox's ignoreFiles must ignore context-target.js and must NOT ignore any file Firefox needs at runtime.
  const webExtConfig = (await import(path.join(ROOT, "web-ext-config.mjs"))).default;
  const ignored = new Set(webExtConfig.ignoreFiles || []);
  assert.ok(ignored.has("src/content/context-target.js"));

  const firefoxRuntimeFiles = srcFiles.filter((f) => f !== "src/content/context-target.js");
  const firefoxRequired = [
    ...firefoxRuntimeFiles,
    ...Object.values(FIREFOX.icons),
    FIREFOX.action.default_icon,
    FIREFOX.action.default_popup,
    ...FIREFOX.background.scripts,
    ...FIREFOX.content_scripts.flatMap((c) => [...(c.js || []), ...(c.css || [])]),
    "LICENSE",
  ];
  for (const rel of firefoxRequired) {
    const isIgnored = [...ignored].some((pat) => rel === pat || rel.startsWith(pat + "/"));
    assert.equal(isIgnored, false, `Firefox web-ext ignoreFiles excludes required file: ${rel}`);
  }
});
