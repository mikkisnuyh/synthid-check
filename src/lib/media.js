"use strict";

(function () {
  const ACCEPTED_EXTENSIONS = [ // copied from synthid.com's <input accept>
    "jpg", "jpeg", "png", "bmp", "webp", "avif", "heic", "heif", "tiff", "tif", "gif",
    "wav", "mp3", "ogg", "flac", "aac", "m4a", "mp4", "mov", "webm",
  ];
  const table = (entries) => Object.freeze(Object.assign(Object.create(null), entries));
  const lookup = (map, key) => (Object.hasOwn(map, key) ? map[key] : "");

  const EXTENSION_TO_MIME = table({
    jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", bmp: "image/bmp", webp: "image/webp", avif: "image/avif",
    heic: "image/heic", heif: "image/heif", tiff: "image/tiff", tif: "image/tiff", gif: "image/gif",
    wav: "audio/wav", mp3: "audio/mpeg", ogg: "audio/ogg", flac: "audio/flac", aac: "audio/aac", m4a: "audio/mp4",
    mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm",
  });
  const mimeMap = Object.create(null);
  for (const [ext, mime] of Object.entries(EXTENSION_TO_MIME)) if (!mimeMap[mime]) mimeMap[mime] = ext;
  const MIME_TO_EXTENSION = table(Object.assign(mimeMap, {
    "image/apng": "png", "image/x-bmp": "bmp", "image/x-ms-bmp": "bmp", "image/heic-sequence": "heic",
    "image/heif-sequence": "heif", "audio/wave": "wav", "audio/x-wav": "wav", "audio/vnd.wave": "wav",
    "audio/mp3": "mp3", "audio/opus": "ogg", "video/ogg": "ogg", "application/ogg": "ogg", "audio/x-flac": "flac",
    "audio/x-aac": "aac", "audio/aacp": "aac", "audio/x-m4a": "m4a", "audio/m4a": "m4a", "audio/webm": "webm",
  }));
  const MIME_ALIASES = table({
    "image/jpg": "image/jpeg", "image/pjpeg": "image/jpeg", "image/x-png": "image/png",
    "image/x-tiff": "image/tiff", "audio/x-mpeg": "audio/mpeg", "audio/x-mp3": "audio/mpeg",
  });
  const SAME_FORMAT = table({ jpeg: "jpg", tif: "tiff", heif: "heic" });
  // Only generic types fall back to the URL/file extension; specific non-media types (svg, pdf, html...) are rejected.
  const GENERIC_MIME = new Set([
    "", "application/octet-stream", "binary/octet-stream", "application/x-octet-stream", "application/binary",
    "application/unknown", "application/x-unknown", "application/download", "application/x-download", "application/force-download",
  ]);
  const DEFAULT_BASE_NAME = "synthid-check", MAX_NAME_LENGTH = 100, MAX_BYTES = 200 * 1024 * 1024;
  const ACCEPTED_SET = new Set(ACCEPTED_EXTENSIONS);
  const HAS_FROM_BASE64 = typeof Uint8Array.fromBase64 === "function";
  const NON_ASCII_WS = /[^\S \t\n\f\r]/, LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
  const BASE64_CHAR = /[A-Za-z0-9+/]/, NOT_BASE64_OR_PAD = /[^A-Za-z0-9+/=]/, NOT_ASCII = /[^\u0000-\u007f]/;
  const TEXT_ENCODER = new TextEncoder();
  const HEX = new Int8Array(128).fill(-1);
  for (let i = 0; i < 10; i++) HEX[48 + i] = i;
  for (let i = 0; i < 6; i++) HEX[65 + i] = HEX[97 + i] = 10 + i;

  function normalizeMime(mime) {
    if (typeof mime !== "string") return "";
    const semi = mime.indexOf(";");
    const bare = (semi < 0 ? mime : mime.slice(0, semi)).trim().toLowerCase();
    return lookup(MIME_ALIASES, bare) || bare;
  }
  const extensionForMime = (mime) => lookup(MIME_TO_EXTENSION, normalizeMime(mime));
  const mimeForExtension = (ext) => lookup(EXTENSION_TO_MIME, String(ext || "").toLowerCase());
  const isAcceptedExtension = (ext) => ACCEPTED_SET.has(String(ext || "").toLowerCase());
  const canonicalExtension = (ext) => lookup(SAME_FORMAT, ext) || ext;
  const isHexAt = (s, i) => i + 1 < s.length && s.charCodeAt(i) < 128 && s.charCodeAt(i + 1) < 128 && HEX[s.charCodeAt(i)] >= 0 && HEX[s.charCodeAt(i + 1)] >= 0;

  function dataUrlMime(url) {
    const comma = url.indexOf(",", 5), semi = url.indexOf(";", 5);
    const end = semi >= 0 && (comma < 0 || semi < comma) ? semi : comma;
    return normalizeMime(end < 0 ? url.slice(5) : url.slice(5, end));
  }
  function lastPathSegment(url) {
    if (typeof url !== "string" || !url || /^\s*(data|blob):/i.test(url)) return "";
    let path;
    try {
      const u = new URL(url);
      if (u.protocol === "blob:" || u.protocol === "data:") return "";
      path = u.pathname;
    } catch {
      const q = url.indexOf("?"), h = url.indexOf("#");
      const end = q < 0 ? h : h < 0 ? q : Math.min(q, h);
      path = end < 0 ? url : url.slice(0, end);
    }
    const slash = path.lastIndexOf("/"), seg = slash < 0 ? path : path.slice(slash + 1);
    if (!seg || seg.indexOf("%") === -1) return seg;
    try { return decodeURIComponent(seg); } catch { return seg; }
  }
  function splitName(segment) {
    const dot = segment.lastIndexOf("."), ext = dot > 0 ? segment.slice(dot + 1).toLowerCase() : "";
    return /^[a-z0-9]{1,8}$/.test(ext) ? { base: segment.slice(0, dot), ext } : { base: segment, ext: "" };
  }
  function extensionFromUrl(url) {
    if (typeof url !== "string" || !url) return "";
    return /^data:/i.test(url) ? extensionForMime(dataUrlMime(url)) : splitName(lastPathSegment(url)).ext;
  }
  function isAcceptedType(mime, fileName) {
    const type = normalizeMime(mime);
    if (lookup(MIME_TO_EXTENSION, type)) return true;
    if (!GENERIC_MIME.has(type)) return false;
    const name = String(fileName || ""), slash = Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\"));
    return isAcceptedExtension(splitName(slash < 0 ? name : name.slice(slash + 1)).ext);
  }
  const sanitizeBase = (base) =>
    base.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]+/g, "_").replace(LONE_SURROGATE, "\ufffd")
      .replace(/\s+/g, " ").replace(/^[\s._]+|[\s.]+$/g, "");
  const truncateUnits = (str, max) =>
    str.length <= max ? str : str.slice(0, max > 0 && /[\ud800-\udbff]/.test(str[max - 1]) ? max - 1 : max);

  function fileNameFor(url, mime) {
    const isInline = typeof url === "string" && /^(data|blob):/i.test(url);
    const parts = isInline ? { base: "", ext: "" } : splitName(lastPathSegment(url));
    const mimeExt = extensionForMime(mime), urlExt = isInline ? "" : parts.ext;
    const ext = mimeExt ? (urlExt && canonicalExtension(urlExt) === canonicalExtension(mimeExt) ? urlExt : mimeExt) : urlExt;
    const suffix = ext ? "." + ext : "";
    let base = sanitizeBase(parts.base) || DEFAULT_BASE_NAME;
    base = truncateUnits(base, MAX_NAME_LENGTH - suffix.length).replace(/[\s.]+$/, "") || DEFAULT_BASE_NAME;
    return base + suffix;
  }

  function percentDecodeToBytes(str) {
    if (str.indexOf("%") === -1) return TEXT_ENCODER.encode(str);
    const len = str.length;
    let out = new Uint8Array(len), pos = 0;
    for (let i = 0; i < len; i++) {
      const code = str.charCodeAt(i);
      if (code === 37 && isHexAt(str, i + 1)) {
        out[pos++] = (HEX[str.charCodeAt(i + 1)] << 4) | HEX[str.charCodeAt(i + 2)];
        i += 2; continue;
      }
      if (code < 0x80) { out[pos++] = code; continue; }
      let j = i + 1;
      while (j < len && str.charCodeAt(j) >= 0x80) j++;
      const enc = TEXT_ENCODER.encode(str.slice(i, j)), needed = pos + enc.length + (len - j);
      if (needed > out.length) { const next = new Uint8Array(Math.max(out.length * 2, needed)); next.set(out.subarray(0, pos)); out = next; }
      out.set(enc, pos); pos += enc.length; i = j - 1;
    }
    return pos === out.length ? out : out.subarray(0, pos);
  }

  function parseDataUrl(dataUrl) {
    if (typeof dataUrl !== "string" || !/^data:/i.test(dataUrl)) throw new Error("Not a data: URL");
    const hash = dataUrl.indexOf("#"), end = hash < 0 ? dataUrl.length : hash;
    const comma = dataUrl.indexOf(",", 5);
    if (comma < 0 || comma > end) throw new Error("Malformed data: URL");
    const semi = dataUrl.indexOf(";", 5), hasSemi = semi >= 0 && semi < comma;
    const type = normalizeMime(dataUrl.slice(5, hasSemi ? semi : comma)) || "text/plain";
    const isBase64 = hasSemi && dataUrl.slice(dataUrl.lastIndexOf(";", comma - 1) + 1, comma).trim().toLowerCase() === "base64";
    return { type, isBase64, start: comma + 1, end };
  }

  function dataUrlByteLength(dataUrl) {
    const { isBase64, start, end } = parseDataUrl(dataUrl);
    const pct = dataUrl.indexOf("%", start);
    if (pct < 0 || pct >= end) {
      const body = dataUrl.slice(start, end);
      if (isBase64 && !NOT_BASE64_OR_PAD.test(body)) {
        let pad = 0;
        for (let k = body.indexOf("="); k !== -1; k = body.indexOf("=", k + 1)) pad++;
        return Math.floor(((body.length - pad) * 3) / 4);
      }
      if (!isBase64 && !NOT_ASCII.test(body)) return body.length;
    }
    let n = 0;
    for (let i = start; i < end; ) {
      if (dataUrl[i] === "%" && isHexAt(dataUrl, i + 1)) {
        n += isBase64 ? +BASE64_CHAR.test(String.fromCharCode((HEX[dataUrl.charCodeAt(i + 1)] << 4) | HEX[dataUrl.charCodeAt(i + 2)])) : 1;
        i += 3; continue;
      }
      const cp = dataUrl.codePointAt(i);
      n += isBase64 ? +BASE64_CHAR.test(dataUrl[i]) : cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
      i += cp > 0xffff ? 2 : 1;
    }
    return isBase64 ? Math.floor((n * 3) / 4) : n;
  }

  function decodeBase64(raw) {
    const decode = (s) => {
      if (HAS_FROM_BASE64) return Uint8Array.fromBase64(s);
      const bin = atob(s), bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return bytes;
    };
    try { return decode(raw); }
    catch (e) { if (!NON_ASCII_WS.test(raw)) throw e; return decode(raw.replace(/\s+/g, "")); }
  }

  function dataUrlToBlob(dataUrl) {
    const { type, isBase64, start, end } = parseDataUrl(dataUrl), payload = dataUrl.slice(start, end);
    if (!isBase64) return new Blob([percentDecodeToBytes(payload)], { type });
    try { return new Blob([decodeBase64(payload.indexOf("%") === -1 ? payload : decodeURIComponent(payload))], { type }); }
    catch { throw new Error("Malformed base64 in data: URL"); }
  }

  function originPattern(url) {
    if (typeof url !== "string" || !/^\s*https?:/i.test(url)) return null;
    try {
      const u = new URL(url);
      if ((u.protocol !== "http:" && u.protocol !== "https:") || u.hostname.startsWith("[")) return null;
      return `${u.protocol}//${u.hostname}/*`;
    } catch { return null; }
  }

  const api = { ACCEPTED_EXTENSIONS, MIME_TO_EXTENSION, MAX_BYTES, normalizeMime, extensionForMime, mimeForExtension,
    isAcceptedExtension, extensionFromUrl, isAcceptedType, fileNameFor, dataUrlByteLength, dataUrlToBlob, originPattern };
  globalThis.SynthIDMedia = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})();
