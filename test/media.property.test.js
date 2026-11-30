"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { fc, runs } = require("./helpers/fc");
const Media = require("../src/lib/media.js");

const GENERIC_MIMES = [
  "",
  "application/octet-stream",
  "binary/octet-stream",
  "application/x-octet-stream",
  "application/binary",
  "application/unknown",
  "application/x-unknown",
  "application/download",
  "application/x-download",
  "application/force-download",
];

const MIME_ALIASES_LIST = [
  "image/jpg",
  "image/pjpeg",
  "image/x-png",
  "image/x-tiff",
  "audio/x-mpeg",
  "audio/x-mp3",
];

const ACCEPTED_MIMES = [...Object.keys(Media.MIME_TO_EXTENSION), ...MIME_ALIASES_LIST];
const ACCEPTED_MIME_SET = new Set(ACCEPTED_MIMES);
const GENERIC_MIME_SET = new Set(GENERIC_MIMES);

const PROTO_KEYS = Object.getOwnPropertyNames(Object.prototype);

const randomCase = (s) =>
  fc.array(fc.boolean(), { minLength: s.length, maxLength: s.length }).map((bits) =>
    [...s].map((ch, i) => (bits[i] ? ch.toUpperCase() : ch.toLowerCase())).join(""),
  );

const withMimeNoise = (baseArb) =>
  fc
    .tuple(
      baseArb.chain(randomCase),
      fc.constantFrom("", " ", "\t", "  "),
      fc.constantFrom("", " ", "\t"),
      fc.constantFrom("", "; charset=utf-8", "; q=0.9; foo=bar", ";"),
    )
    .map(([mime, pre, post, params]) => `${pre}${mime}${post}${params}`);

const nonMediaMimeArb = fc
  .oneof(
    fc.constantFrom(
      "image/svg+xml",
      "application/pdf",
      "text/html",
      "text/plain",
      "application/json",
      "application/xml",
      "video/x-matroska",
      "application/zip",
      "image/x-icon",
      "multipart/x-mixed-replace",
      "font/woff2",
      "application/javascript",
    ),
    fc
      .tuple(
        fc.constantFrom("text", "application", "image", "audio", "video", "font", "multipart"),
        fc.stringMatching(/^[a-z0-9][a-z0-9.+-]{0,12}$/),
      )
      .map(([a, b]) => `${a}/${b}`)
      .filter((m) => !ACCEPTED_MIME_SET.has(m) && !GENERIC_MIME_SET.has(m)),
  );

const bytesToArray = async (blob) => new Uint8Array(await blob.arrayBuffer());

function refPercentDecode(str) {
  const chunks = [];
  const enc = new TextEncoder();
  const isHex = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
  let textStart = 0;
  for (let i = 0; i < str.length; ) {
    if (str.charCodeAt(i) === 37 && i + 2 < str.length && isHex(str.charCodeAt(i + 1)) && isHex(str.charCodeAt(i + 2))) {
      if (i > textStart) chunks.push(enc.encode(str.slice(textStart, i)));
      chunks.push(Uint8Array.of(parseInt(str.slice(i + 1, i + 3), 16)));
      i += 3;
      textStart = i;
    } else {
      i++;
    }
  }
  if (textStart < str.length) chunks.push(enc.encode(str.slice(textStart)));
  const total = chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

const astralCharArb = fc.integer({ min: 0x10000, max: 0x10ffff }).map((cp) => String.fromCodePoint(cp));
const loneSurrogateArb = fc.integer({ min: 0xd800, max: 0xdfff }).map((u) => String.fromCharCode(u));
const bmpMultiByteArb = fc.constantFrom("é", "€", "한", "中", "Ω", "☃");
const hexByteArb = fc.integer({ min: 0, max: 255 }).map((b) => "%" + b.toString(16).padStart(2, "0").toUpperCase());

test("[33f1849/#24 M2] lookup tables are null-prototype frozen and never resolve Object.prototype keys", () => {
  assert.equal(Object.getPrototypeOf(Media.MIME_TO_EXTENSION), null);
  assert.ok(Object.isFrozen(Media.MIME_TO_EXTENSION));

  const keyArb = fc.oneof(
    fc.constantFrom(...PROTO_KEYS),
    withMimeNoise(fc.constantFrom(...PROTO_KEYS)),
    fc.string({ maxLength: 30 }),
  );
  fc.assert(
    fc.property(keyArb, (key) => {
      const ext = Media.extensionForMime(key);
      const mime = Media.mimeForExtension(key);
      const norm = Media.normalizeMime(key);
      assert.equal(typeof ext, "string");
      assert.equal(typeof mime, "string");
      assert.equal(typeof norm, "string");
      if (ext !== "") assert.ok(Media.ACCEPTED_EXTENSIONS.includes(ext));
      assert.equal(Media.isAcceptedType(key, ""), ext !== "");
      if (PROTO_KEYS.includes(norm)) {
        assert.equal(ext, "");
        assert.equal(mime, "");
        assert.equal(Media.isAcceptedType(key, ""), false);
        assert.equal(Media.fileNameFor("https://x.example/a", key), "a");
      }
    }),
  );
});

test("[33f1849/#24 M3b] fileNameFor enforces max length 100, strips unsafe chars, and never produces lone surrogates", () => {
  const segCharArb = fc.oneof(
    fc.constantFrom("a", "b", " ", ".", "_", "-", "\\", "/", ":", "*", "?", '"', "<", ">", "|", "\u0000", "\u000a", "\u007f"),
    bmpMultiByteArb,
    astralCharArb,
    loneSurrogateArb,
  );
  const segArb = fc.array(segCharArb, { minLength: 0, maxLength: 130 }).map((a) => a.join(""));
  const extArb = fc.oneof(fc.constant(""), fc.constantFrom(...Media.ACCEPTED_EXTENSIONS, "txt", "bin"));
  const urlArb = fc.oneof(
    fc.tuple(segArb, extArb).map(([s, e]) => `https://x.example/${s}${e ? "." + e : ""}`),
    fc.tuple(segArb, extArb).map(([s, e]) => `https://x.example/${encodeURIComponent(s.toWellFormed())}${e ? "." + e : ""}`),
    fc.tuple(segArb, extArb).map(([s, e]) => `${s}${e ? "." + e : ""}`),
    fc.constantFrom("data:image/png;base64,AAAA", "  DATA:image/jpeg,abc", "blob:https://x.example/1234", "  BLOB:https://x.example/5678"),
  );
  const mimeArb = fc.oneof(
    fc.constantFrom("", "application/octet-stream", "image/png", "image/jpeg", "video/quicktime", "constructor"),
    nonMediaMimeArb,
  );

  fc.assert(
    fc.property(urlArb, mimeArb, (url, mime) => {
      const name = Media.fileNameFor(url, mime);
      assert.ok(name.length >= 1 && name.length <= 100, `length=${name.length}`);
      assert.equal(name, name.toWellFormed(), `ill-formed UTF-16 in ${JSON.stringify(name)}`);
      assert.equal(/[\\/:*?"<>|\u0000-\u001f\u007f]/.test(name), false);
      assert.equal(/^[\s._]/.test(name), false);
      assert.equal(/[\s.]$/.test(name), false);
      if (/^\s*(data|blob):/i.test(url)) {
        const mimeExt = Media.extensionForMime(mime);
        assert.equal(name, mimeExt ? `synthid-check.${mimeExt}` : "synthid-check");
      }
    }),
  );
});

test("[33f1849/#24 M4] only generic MIME types fall back to the file extension", () => {
  const dirPrefixArb = fc.constantFrom("", "a/b/", "C:\\dir\\sub\\", "/");
  const fileNameArb = fc
    .tuple(dirPrefixArb, fc.stringMatching(/^[a-zA-Z0-9_-]{1,12}$/), fc.constantFrom(...Media.ACCEPTED_EXTENSIONS, "svg", "pdf", "mkv", ""))
    .map(([dir, base, ext]) => `${dir}${base}${ext ? "." + ext : ""}`);

  fc.assert(
    fc.property(withMimeNoise(nonMediaMimeArb), fileNameArb, (mime, fileName) => {
      assert.equal(Media.isAcceptedType(mime, fileName), false);
    }),
  );

  const genericArb = fc.oneof(fc.constant(undefined), fc.constant(null), withMimeNoise(fc.constantFrom(...GENERIC_MIMES)));
  fc.assert(
    fc.property(genericArb, fileNameArb, (mime, fileName) => {
      const leaf = fileName.slice(Math.max(fileName.lastIndexOf("/"), fileName.lastIndexOf("\\")) + 1);
      const dot = leaf.lastIndexOf(".");
      const ext = dot > 0 ? leaf.slice(dot + 1).toLowerCase() : "";
      assert.equal(Media.isAcceptedType(mime, fileName), Media.isAcceptedExtension(ext));
    }),
  );

  fc.assert(
    fc.property(withMimeNoise(fc.constantFrom(...ACCEPTED_MIMES)), fileNameArb, (mime, fileName) => {
      assert.equal(Media.isAcceptedType(mime, fileName), true);
      assert.ok(Media.ACCEPTED_EXTENSIONS.includes(Media.extensionForMime(mime)));
    }),
  );
});

test("[33f1849/#24 M5 & bf5e325/#23] percent-decoded data: URLs preserve astral code points and trailing ASCII across buffer growth", async () => {
  const tokenArb = fc.oneof(
    fc.constantFrom("a", "z", " ", "!", "=", ";", "aaaa"),
    bmpMultiByteArb,
    astralCharArb,
    hexByteArb,
    fc.constantFrom("%", "%ZZ", "%G0", "%1"),
  );
  const payloadArb = fc.array(tokenArb, { minLength: 0, maxLength: 80 }).map((t) => t.join(""));

  await fc.assert(
    fc.asyncProperty(payloadArb, async (payload) => {
      const blob = Media.dataUrlToBlob(`data:text/plain,${payload}`);
      assert.equal(blob.type, "text/plain");
      assert.deepEqual(await bytesToArray(blob), refPercentDecode(payload));
    }),
    runs(60),
  );

  // Valid UTF-8 text round-trip mixing raw astral/BMP chars and percent-encoded UTF-8 sequences.
  const textTokenArb = fc.oneof(fc.constantFrom("a", "b", " ", "!", "\n"), bmpMultiByteArb, astralCharArb);
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.tuple(textTokenArb, fc.boolean()), { minLength: 0, maxLength: 50 }),
      async (items) => {
        const expected = items.map(([ch]) => ch).join("");
        const encoded = items
          .map(([ch, pct]) =>
            pct
              ? [...new TextEncoder().encode(ch)].map((b) => "%" + b.toString(16).padStart(2, "0")).join("")
              : ch,
          )
          .join("");
        const blob = Media.dataUrlToBlob(`data:text/plain;charset=utf-8,${encoded}`);
        assert.equal(await blob.text(), expected);
      },
    ),
    runs(60),
  );
});

test("[33f1849/#24 M7] data: URL #fragments are ignored in decoding/sizing and # before comma throws", async () => {
  const bytesArb = fc.uint8Array({ minLength: 0, maxLength: 64 });
  const fragArb = fc.string({ maxLength: 30 }).map((s) => s.replace(/#/g, "") + ",;=base64@@%FF");
  const asciiBodyArb = fc.array(fc.constantFrom("a", "b", "%20", "😀", "€"), { maxLength: 20 }).map((a) => a.join(""));

  await fc.assert(
    fc.asyncProperty(bytesArb, asciiBodyArb, fragArb, fc.boolean(), async (bytes, textBody, frag, isB64) => {
      const baseUrl = isB64
        ? `data:image/png;base64,${Buffer.from(bytes).toString("base64")}`
        : `data:text/plain,${textBody}`;
      const withFrag = `${baseUrl}#${frag}`;
      const b1 = Media.dataUrlToBlob(baseUrl);
      const b2 = Media.dataUrlToBlob(withFrag);
      assert.equal(b2.type, b1.type);
      assert.deepEqual(await bytesToArray(b2), await bytesToArray(b1));
      assert.equal(Media.dataUrlByteLength(withFrag), Media.dataUrlByteLength(baseUrl));
    }),
    runs(60),
  );

  fc.assert(
    fc.property(
      fc.stringMatching(/^[a-z0-9/;=-]{0,16}$/),
      fc.stringMatching(/^[a-z0-9/;=-]{0,16}$/),
      fc.stringMatching(/^[A-Za-z0-9+/=]{0,16}$/),
      (pre, post, body) => {
        const bad = `data:${pre}#${post},${body}`;
        assert.throws(() => Media.dataUrlToBlob(bad));
        assert.throws(() => Media.dataUrlByteLength(bad));
      },
    ),
  );
});

test("[33f1849/#24 M8 & bf5e325/#23] originPattern rejects IPv6 literals and non-HTTP(S) URLs, normalizes HTTP(S) origins", () => {
  const ipv6Arb = fc
    .tuple(
      fc.constantFrom("http", "https", "HTTP", "HTTPS"),
      fc.constantFrom("::1", "2001:db8::1", "fe80::1ff:fe23:4567:890a", "::ffff:192.0.2.1"),
      fc.option(fc.integer({ min: 1, max: 65535 }), { nil: undefined }),
      fc.stringMatching(/^\/[a-z0-9/_.-]{0,12}$/),
    )
    .map(([p, h, port, path]) => `${p}://[${h}]${port ? ":" + port : ""}${path}`);

  fc.assert(
    fc.property(ipv6Arb, (url) => {
      assert.equal(Media.originPattern(url), null);
    }),
  );

  const nonHttpArb = fc.oneof(
    fc.constant(undefined),
    fc.constant(null),
    fc.integer(),
    fc.constantFrom("data:image/png;base64,AAAA", "blob:https://example.com/123", "ftp://example.com/a.png", "file:///etc/passwd", "javascript:alert(1)", "not a url", ""),
    fc.stringMatching(/^(ftp|file|ws|wss|chrome|about):\/\/[a-z]{1,10}\.[a-z]{2,4}\/a$/),
  );
  fc.assert(
    fc.property(nonHttpArb, (url) => {
      assert.equal(Media.originPattern(url), null);
    }),
  );

  const labelArb = fc.stringMatching(/^[a-zA-Z0-9]{1,8}$/);
  const hostArb = fc.oneof(
    fc.tuple(labelArb, fc.constantFrom("com", "org", "example", "co.uk")).map(([a, b]) => `${a}.${b}`),
    fc.tuple(fc.integer({ min: 1, max: 254 }), fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }), fc.integer({ min: 1, max: 254 })).map((q) => q.join(".")),
  );
  fc.assert(
    fc.property(
      fc.constantFrom("http", "https", "HTTP", "Https"),
      hostArb,
      fc.option(fc.integer({ min: 1, max: 65535 }), { nil: undefined }),
      fc.stringMatching(/^\/[a-zA-Z0-9_.-]{0,15}$/),
      fc.constantFrom("", "?x=1&y=2", "#frag", "?a=1#b"),
      (proto, host, port, path, tail) => {
        const url = `${proto}://${host}${port ? ":" + port : ""}${path}${tail}`;
        assert.equal(Media.originPattern(url), `${proto.toLowerCase()}://${host.toLowerCase()}/*`);
      },
    ),
  );
});

test("[33f1849/#24 & bf5e325/#23] dataUrlByteLength equals dataUrlToBlob(url).size across base64/non-base64 fast and slow paths", () => {
  const base64UrlArb = fc
    .tuple(
      fc.uint8Array({ minLength: 0, maxLength: 200 }),
      fc.boolean(),
      fc.constantFrom("", " ", "\n", "\t", "\u00a0"),
      fc.boolean(),
      fc.constantFrom("", "#frag", "#a=b%20"),
    )
    .map(([bytes, stripPad, ws, pctEscape, frag]) => {
      let b64 = Buffer.from(bytes).toString("base64");
      if (stripPad) b64 = b64.replace(/=+$/, "");
      if (ws && b64.length > 2) b64 = b64.slice(0, 2) + ws + b64.slice(2);
      if (pctEscape && b64.length > 0) {
        const ch = b64[0];
        if (ch !== ws) b64 = "%" + ch.charCodeAt(0).toString(16).padStart(2, "0") + b64.slice(1);
      }
      return `data:image/png;base64,${b64}${frag}`;
    });

  const textTokenArb = fc.oneof(
    fc.constantFrom("a", "Z", "0", " ", "_", "-"),
    bmpMultiByteArb,
    astralCharArb,
    hexByteArb,
    fc.constantFrom("%", "%ZZ"),
  );
  const textUrlArb = fc
    .tuple(
      fc.oneof(
        fc.stringMatching(/^[a-zA-Z0-9 _.-]{0,40}$/),
        fc.array(textTokenArb, { minLength: 0, maxLength: 50 }).map((a) => a.join("")),
      ),
      fc.constantFrom("", "#ignored", "#%20"),
    )
    .map(([body, frag]) => `data:text/plain;charset=utf-8,${body}${frag}`);

  fc.assert(
    fc.property(fc.oneof(base64UrlArb, textUrlArb), (url) => {
      assert.equal(Media.dataUrlByteLength(url), Media.dataUrlToBlob(url).size);
    }),
  );

  fc.assert(
    fc.property(
      fc.oneof(
        fc.constantFrom("https://x.example/a.png", "blob:https://x.example/1", "data:image/png;base64", "data:", null, 123),
        fc.string({ maxLength: 30 }).filter((s) => !/^data:/i.test(s)),
      ),
      (bad) => {
        assert.throws(() => Media.dataUrlByteLength(bad));
        assert.throws(() => Media.dataUrlToBlob(bad));
      },
    ),
  );
});

test("[bf5e325/#23] base64 dataUrlToBlob round-trips arbitrary bytes with whitespace, %XX escapes, metadata, and fragments", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.uint8Array({ minLength: 0, maxLength: 256 }),
      fc.constantFrom("image/png", "image/jpg", "IMAGE/WEBP", ""),
      fc.constantFrom(";base64", ";charset=utf-8;base64", ";foo=1; BASE64 "),
      fc.boolean(),
      fc.constantFrom("", " ", "\r\n", "\t", "\u00a0", "\u2003"),
      fc.boolean(),
      fc.constantFrom("", "#frag", "#a,b"),
      async (bytes, mime, meta, stripPad, ws, pctSome, frag) => {
        let b64 = Buffer.from(bytes).toString("base64");
        if (stripPad) b64 = b64.replace(/=+$/, "");
        if (ws && b64.length >= 2) {
          const mid = Math.floor(b64.length / 2);
          b64 = b64.slice(0, mid) + ws + b64.slice(mid);
        }
        if (pctSome) {
          b64 = b64.replace(/[+/=]/g, (c) => "%" + c.charCodeAt(0).toString(16).padStart(2, "0"));
        }
        const url = `data:${mime}${meta},${b64}${frag}`;
        const blob = Media.dataUrlToBlob(url);
        assert.equal(blob.type, Media.normalizeMime(mime) || "text/plain");
        assert.deepEqual(await bytesToArray(blob), bytes);
      },
    ),
    runs(60),
  );
});

test("[bf5e325/#23] normalizeMime is idempotent and URL query/hash never affect extensionFromUrl or fileNameFor", () => {
  fc.assert(
    fc.property(fc.string({ maxLength: 40 }), (raw) => {
      const once = Media.normalizeMime(raw);
      assert.equal(Media.normalizeMime(once), once);
      assert.equal(once.includes(";"), false);
      assert.equal(once, once.trim().toLowerCase());
    }),
  );

  fc.assert(
    fc.property(
      fc.stringMatching(/^[a-zA-Z0-9_-]{1,12}$/),
      fc.constantFrom(...Media.ACCEPTED_EXTENSIONS, "txt"),
      fc.stringMatching(/^[a-zA-Z0-9_=&.-]{0,20}$/),
      fc.stringMatching(/^[a-zA-Z0-9_=&.-]{0,20}$/),
      fc.constantFrom("image/png", "application/octet-stream", ""),
      (name, ext, q, h, mime) => {
        const base = `https://cdn.example.com/dir/${name}.${ext}`;
        const full = `${base}?${q}#${h}`;
        assert.equal(Media.extensionFromUrl(full), Media.extensionFromUrl(base));
        assert.equal(Media.fileNameFor(full, mime), Media.fileNameFor(base, mime));
      },
    ),
  );
});
