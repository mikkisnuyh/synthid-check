"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Media = require("../src/lib/media.js");

const table = (fn, rows) => rows.forEach((row) => assert.equal(fn(...row.slice(0, -1)), row.at(-1), JSON.stringify(row)));
test("exposes the global and constants", () => {
  assert.equal(globalThis.SynthIDMedia, Media); assert.equal(Media.MAX_BYTES, 200 * 1024 * 1024);
  assert.ok(Media.ACCEPTED_EXTENSIONS.includes("heic")); table((m) => Media.MIME_TO_EXTENSION[m], [["image/jpeg", "jpg"],
    ["audio/mpeg", "mp3"], ["video/quicktime", "mov"]]);
  for (const ext of Object.values(Media.MIME_TO_EXTENSION)) assert.ok(Media.ACCEPTED_EXTENSIONS.includes(ext), ext); });
test("extensionFromUrl ignores query and hash", () => table(Media.extensionFromUrl, [
  ["https://a.example/img/photo.JPG", "jpg"], ["https://a.example/photo.png?w=200&fmt=webp", "png"],
  ["https://a.example/clip.mp4#t=10", "mp4"], ["https://a.example/a.b/song.mp3?x=1#y", "mp3"],
  ["https://a.example/dir.v2/", ""], ["https://a.example/image", ""], ["https://a.example/?file=x.png", ""],
  ["https://a.example/my%20pic.webp", "webp"], ["blob:https://a.example/123e4567-e89b", ""], ["", ""], [undefined, ""]]));
test("extensionFromUrl uses the MIME for data: URLs", () => table(Media.extensionFromUrl, [
  ["data:image/png;base64,iVBORw0KGgo=", "png"], ["data:image/jpg;base64,AAAA", "jpg"], ["data:audio/mpeg,abc", "mp3"],
  ["data:image/svg+xml,<svg/>", ""], ["data:,hello", ""]]));
test("isAcceptedType: accepted MIME types and aliases", () => {
  for (const mime of ["image/jpeg", "image/jpg", "image/pjpeg", "IMAGE/PNG", "image/webp; q=1", "image/avif", "image/heic", "image/heif",
    "image/tiff", "image/bmp", "image/gif", "audio/mpeg", "audio/wav", "audio/x-wav", "audio/ogg", "audio/flac", "audio/aac", "audio/mp4",
    "video/mp4", "video/quicktime", "video/webm"]) assert.equal(Media.isAcceptedType(mime, ""), true, mime); });
test("isAcceptedType: falls back to the file name", () => table(Media.isAcceptedType, [
  ["application/octet-stream", "photo.jpeg", true], ["", "clip.MOV", true], [undefined, "song.m4a", true],
  ["binary/octet-stream", "scan.tif", true]]));
test("isAcceptedType: rejects other types", () => table(Media.isAcceptedType, [
  ["image/svg+xml", "logo.svg", false], ["video/x-matroska", "movie.mkv", false], ["application/pdf", "doc.pdf", false],
  ["", "", false], ["application/octet-stream", "file", false], ["image/x-icon", "favicon.ico", false],
  ["text/html; charset=utf-8", "photo.jpg", false], ["application/json", "photo.jpg", false]]));
test("fileNameFor: uses the URL's name and the MIME's extension", () => table(Media.fileNameFor, [
  ["https://cdn.example/clip.mov", "application/octet-stream", "clip.mov"], ["https://cdn.example/photo.jpeg", "image/jpeg", "photo.jpeg"],
  ["https://cdn.example/a/photo.jpg?w=1", "image/jpeg", "photo.jpg"], ["https://cdn.example/photo.jpg", "image/webp", "photo.webp"],
  ["https://cdn.example/my%20cat.png", "image/png", "my cat.png"], ["https://cdn.example/photo", "image/png", "photo.png"]]));
test("fileNameFor: default base name for data:, blob: and empty paths", () => table(Media.fileNameFor, [
  ["data:image/png;base64,AAAA", "image/png", "synthid-check.png"], ["", "image/gif", "synthid-check.gif"],
  ["blob:https://x.example/1234-5678", "video/mp4", "synthid-check.mp4"], ["https://x.example/", "", "synthid-check"],
  ["https://x.example/", "audio/mpeg", "synthid-check.mp3"]]));
test("fileNameFor: sanitizes and limits length", () => {
  for (const [url, mime, valid] of [
    ["https://x.example/..%2F..%2Fetc%2Fpasswd.png", "image/png", (n) => !/[\\\/]/.test(n) && n.endsWith(".png") && !n.startsWith(".")],
    ["https://x.example/a%3Ab%2Ac%3F%22%3C%3E%7C%5Cd.jpg", "image/jpeg", (n) => !/[\\\/:*?"<>|]/.test(n) && n.endsWith(".jpg")],
    ["https://x.example/a%00b%0Ac.gif", "image/gif", (n) => !/[\u0000-\u001f]/.test(n)],
    [`https://x.example/${"a".repeat(300)}.webp`, "image/webp", (n) => n.length <= 100 && n.endsWith(".webp")],
  ]) assert.ok(valid(Media.fileNameFor(url, mime)), url);
  assert.equal(Media.fileNameFor("https://x.example/....png", "image/png"), "synthid-check.png"); });
test("dataUrlToBlob: base64 and percent-encoded", async () => {
  const b64 = Media.dataUrlToBlob("data:image/png;base64,iVBORw0KGgo="); assert.ok(b64 instanceof Blob);
  assert.equal(b64.type, "image/png"); assert.equal(Media.dataUrlToBlob("data:image/jpg;base64,/9j/").type, "image/jpeg");
  assert.deepEqual([...new Uint8Array(await b64.arrayBuffer())], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const text = Media.dataUrlToBlob("data:text/plain;charset=utf-8,a%20b%FF"); assert.equal(text.type, "text/plain");
  assert.deepEqual([...new Uint8Array(await text.arrayBuffer())], [0x61, 0x20, 0x62, 0xff]);
  const bare = Media.dataUrlToBlob("data:,hi"); assert.equal(bare.type, "text/plain"); assert.equal(await bare.text(), "hi"); });
test("dataUrlToBlob: percent-encoded non-ASCII runs with trailing ASCII bytes", async () => {
  for (const [url, exp] of [["data:text/plain,%€€€€€€aaaa", "%€€€€€€aaaa"], ["data:text/plain,%€€€€€€€€€€aa", "%€€€€€€€€€€aa"], ["data:text/plain,%20€€€€€€%21z", " €€€€€€!z"]]) {
    const blob = Media.dataUrlToBlob(url);
    assert.equal(blob.type, "text/plain"); assert.equal(await blob.text(), exp);
    assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), new TextEncoder().encode(exp));
  } });
test("dataUrlToBlob: throws on malformed input", () => {
  for (const bad of ["https://x.example/a.png", "data:image/png;base64", "data:image/png;base64,@@@", null])
    assert.throws(() => Media.dataUrlToBlob(bad)); });
test("originPattern", () => table(Media.originPattern, [
  ["https://cdn.example.com/a/b.jpg?x=1", "https://cdn.example.com/*"], ["HTTPS://Example.COM/x", "https://example.com/*"],
  ["http://example.com:8080/x.png", "http://example.com/*"], ["data:image/png;base64,AAAA", null], ["blob:https://example.com/123", null],
  ["ftp://example.com/a.png", null], ["not a url", null]]));
test("mimeForExtension and extensionForMime", () => {
  assert.equal(Media.mimeForExtension("JPG"), "image/jpeg"); assert.equal(Media.mimeForExtension("mov"), "video/quicktime");
  assert.equal(Media.mimeForExtension("svg"), ""); assert.equal(Media.extensionForMime("image/pjpeg"), "jpg");
  assert.equal(Media.extensionForMime("text/html"), ""); });
test("lookups never resolve inherited Object.prototype keys (M2)", () => {
  for (const k of ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"]) {
    assert.deepEqual([Media.extensionForMime(k), Media.mimeForExtension(k), Media.normalizeMime(k), Media.isAcceptedType(k, ""), Media.fileNameFor("https://x.example/a", k)],
      ["", "", k.toLowerCase(), false, "a"], k);
  }
  assert.equal(Object.getPrototypeOf(Media.MIME_TO_EXTENSION), null); assert.ok(Object.isFrozen(Media.MIME_TO_EXTENSION)); });
test("fileNameFor never splits a surrogate pair when truncating (M3b)", () => {
  const name = Media.fileNameFor(`https://x.example/${encodeURIComponent("a".repeat(95) + "😀".repeat(5))}.png`, "image/png");
  assert.ok(name.length <= 100 && name.endsWith(".png")); assert.equal(name, "a".repeat(95) + ".png"); assert.equal(name, name.toWellFormed());
  const lone = Media.fileNameFor("https://x.example/a\ud800b.png", "image/png"); assert.equal(lone, lone.toWellFormed()); });
test("only generic types fall back to the file name (M4)", () => {
  table(Media.isAcceptedType, [
    ["image/svg+xml", "logo.png", false], ["application/pdf", "scan.jpg", false], ["image/x-icon", "favicon.png", false],
    ["video/x-matroska", "movie.mp4", false], ["application/zip", "photos.jpg", false], ["text/html", "photo.jpg", false],
    ["application/xml", "photo.jpg", false], ["multipart/x-mixed-replace", "cam.jpg", false],
    ["", "photo.jpg", true], ["application/octet-stream", "photo.jpg", true], ["binary/octet-stream", "photo.jpg", true],
    ["application/force-download", "photo.jpg", true], ["APPLICATION/OCTET-STREAM; x=1", "photo.jpg", true], ["image/x-png", "a", true],
  ]);
  assert.equal(Media.extensionForMime("image/x-png"), "png"); });
test("percent-decoded data: URLs keep astral characters intact (M5)", async () => {
  const blob = Media.dataUrlToBlob("data:text/plain;charset=utf-8,😀%41é");
  assert.deepEqual([...new Uint8Array(await blob.arrayBuffer())], [...Buffer.from("😀Aé", "utf8")]);
  assert.equal(await blob.text(), "😀Aé"); });
test("dataUrlToBlob ignores the #fragment (M7)", async () => {
  const b64 = Media.dataUrlToBlob("data:image/png;base64,iVBORw0KGgo=#frag");
  assert.deepEqual([...new Uint8Array(await b64.arrayBuffer())], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(await Media.dataUrlToBlob("data:,hi#there").text(), "hi");
  assert.throws(() => Media.dataUrlToBlob("data:image/png#,AAAA")); });
test("originPattern rejects IPv6 literals, which match patterns can't express (M8)", () => table(Media.originPattern, [
  ["http://[::1]:8080/a.png", null], ["https://[2001:db8::1]/a.png", null], ["http://127.0.0.1/a.png", "http://127.0.0.1/*"]]));
test("dataUrlByteLength equals the decoded size without decoding", async () => {
  for (const url of ["data:image/png;base64,iVBORw0KGgo=", "data:image/png;base64,iVBORw0KGgo", "data:image/png;base64,iVBO%52w0K Ggo=",
    "data:text/plain;charset=utf-8,a%20b%FF", "data:text/plain,😀%41é%", "data:,hi#ignored", "data:,"])
    assert.equal(Media.dataUrlByteLength(url), Media.dataUrlToBlob(url).size, url);
  for (const bad of ["https://x.example/a.png", "data:image/png;base64"]) assert.throws(() => Media.dataUrlByteLength(bad)); });
