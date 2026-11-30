"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { build, chromeManifest, merge, referencedFiles } = require("../scripts/build-chrome.js");
const FIREFOX = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "manifest.json"), "utf8"));
test("merge: objects merge, other values replace, null removes, +key appends", () => assert.deepEqual(merge(
  { a: { x: 1, y: 2 }, list: [1, 2], more: [1], keep: true, drop: "me" },
  { a: { y: 3, z: 4 }, list: [5], "+more": [2, 3], "+fresh": [4], drop: null },
), { a: { x: 1, y: 3, z: 4 }, list: [5], more: [1, 2, 3], fresh: [4], keep: true }));

test("Chrome manifest: service worker, Chrome names and limits", () => {
  const m = chromeManifest();
  assert.equal(m.manifest_version, 3); assert.equal(m.version, FIREFOX.version); assert.equal(m.name, FIREFOX.name);
  assert.equal(m.incognito, "split"); assert.equal(m.message_serialization, "structured_clone");
  assert.equal(m.minimum_chrome_version, "148"); assert.equal(m.browser_specific_settings, undefined);
  assert.deepEqual(m.background, { service_worker: "service-worker.js" });
  assert.ok(m.description.length <= 132, `description is ${m.description.length} characters`);
  assert.ok(m.permissions.includes("contextMenus")); assert.ok(!m.permissions.includes("menus"));
  assert.deepEqual(m.permissions.filter((p) => p !== "contextMenus"), FIREFOX.permissions.filter((p) => p !== "menus"));
  assert.deepEqual(m.host_permissions, FIREFOX.host_permissions); const target = m.content_scripts.at(-1);
  assert.deepEqual(m.content_scripts.slice(0, -1), FIREFOX.content_scripts); assert.deepEqual(target.js, ["src/content/context-target.js"]);
  assert.deepEqual(target.matches, ["<all_urls>"]); assert.equal(target.all_frames, true); assert.equal(target.run_at, "document_start");
  assert.deepEqual(m.commands, FIREFOX.commands); assert.equal(m.action.default_popup, FIREFOX.action.default_popup);
  for (const icon of [...Object.values(m.icons), ...Object.values(m.action.default_icon)]) assert.match(icon, /\.png$/); });

test("build writes a complete Chrome package", (t) => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "synthid-chrome-"));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  const read = (f) => fs.readFileSync(path.join(out, f), "utf8"); const { manifest } = build(out);
  assert.deepEqual(JSON.parse(read("manifest.json")), manifest); const imported = [];
  new Function("importScripts", read("service-worker.js"))((...files) => imported.push(...files));
  assert.deepEqual(imported, FIREFOX.background.scripts); for (const f of [...referencedFiles(manifest), ...imported])
    assert.ok(fs.existsSync(path.join(out, f)), f);
  assert.ok(fs.existsSync(path.join(out, "icons", "icon.svg"))); // the popup links the SVG logo
  assert.deepEqual(fs.readdirSync(out).sort(), ["LICENSE", "icons", "manifest.json", "service-worker.js", "src"]); });
