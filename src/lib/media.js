"use strict";

(function () {
  // Copied from synthid.com's <input accept>.
  const ACCEPTED_EXTENSIONS = [
    "jpg", "jpeg", "png", "bmp", "webp", "avif", "heic", "heif", "tiff", "tif", "gif",
    "wav", "mp3", "ogg", "flac", "aac", "m4a",
    "mp4", "mov", "webm",
  ];

  // Lookup tables have no prototype, and lookups only read own keys, so
  // "constructor" or "__proto__" never resolves to an inherited value.
  const table = (entries) => Object.freeze(Object.assign(Object.create(null), entries));
  const lookup = (map, key) => (Object.hasOwn(map, key) ? map[key] : "");

  const MIME_TO_EXTENSION = table({
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/apng": "png",
    "image/bmp": "bmp",
    "image/x-bmp": "bmp",
    "image/x-ms-bmp": "bmp",
    "image/webp": "webp",
    "image/avif": "avif",
    "image/heic": "heic",
    "image/heic-sequence": "heic",
    "image/heif": "heif",
    "image/heif-sequence": "heif",
    "image/tiff": "tiff",
    "image/gif": "gif",
    "audio/wav": "wav",
    "audio/wave": "wav",
    "audio/x-wav": "wav",
    "audio/vnd.wave": "wav",
    "audio/mpeg": "mp3",
    "audio/mp3": "mp3",
    "audio/ogg": "ogg",
    "audio/opus": "ogg",
    "video/ogg": "ogg",
    "application/ogg": "ogg",
    "audio/flac": "flac",
    "audio/x-flac": "flac",
    "audio/aac": "aac",
    "audio/x-aac": "aac",
    "audio/aacp": "aac",
    "audio/mp4": "m4a",
    "audio/x-m4a": "m4a",
    "audio/m4a": "m4a",
    "video/mp4": "mp4",
    "video/quicktime": "mov",
    "video/webm": "webm",
    "audio/webm": "webm",
  });

  const MIME_ALIASES = table({
    "image/jpg": "image/jpeg",
    "image/pjpeg": "image/jpeg",
    "image/x-png": "image/png",
    "image/x-tiff": "image/tiff",
    "audio/x-mpeg": "audio/mpeg",
    "audio/x-mp3": "audio/mpeg",
  });

  const EXTENSION_TO_MIME = table({
    jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", bmp: "image/bmp",
    webp: "image/webp", avif: "image/avif", heic: "image/heic", heif: "image/heif",
    tiff: "image/tiff", tif: "image/tiff", gif: "image/gif",
    wav: "audio/wav", mp3: "audio/mpeg", ogg: "audio/ogg", flac: "audio/flac",
    aac: "audio/aac", m4a: "audio/mp4",
    mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm",
  });

  // Extensions that name the same format, so "photo.jpeg" keeps its spelling.
  const SAME_FORMAT = table({ jpeg: "jpg", tif: "tiff", heif: "heic" });

  // Types that say nothing about the content, so the file name may decide.
  // Any other unknown type (text/html login pages, image/svg+xml, application/pdf, ...)
  // is a real claim about the bytes and is never overridden by the URL's extension.
  const GENERIC_MIME = new Set([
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
  ]);

  const DEFAULT_BASE_NAME = "synthid-check";
  const MAX_NAME_LENGTH = 100;
  const MAX_BYTES = 200 * 1024 * 1024;

  const ACCEPTED_SET = new Set(ACCEPTED_EXTENSIONS);
  const HAS_FROM_BASE64 = typeof Uint8Array.fromBase64 === "function";
  const NON_ASCII_WS = /[^\S \t\n\f\r]/;
  const TEXT_ENCODER = new TextEncoder();
  const HEX = new Int8Array(128).fill(-1);
  for (let i = 0; i < 10; i++) HEX[48 + i] = i;
  for (let i = 0; i < 6; i++) {
    HEX[65 + i] = 10 + i;
    HEX[97 + i] = 10 + i;
  }

  function normalizeMime(mime) {
    if (typeof mime !== "string") return "";
    const semi = mime.indexOf(";");
    const bare = (semi < 0 ? mime : mime.slice(0, semi)).trim().toLowerCase();
    return lookup(MIME_ALIASES, bare) || bare;
  }

  function extensionForMime(mime) {
    return lookup(MIME_TO_EXTENSION, normalizeMime(mime));
  }

  function mimeForExtension(ext) {
    return lookup(EXTENSION_TO_MIME, String(ext || "").toLowerCase());
  }

  function isAcceptedExtension(ext) {
    return ACCEPTED_SET.has(String(ext || "").toLowerCase());
  }

  function canonicalExtension(ext) {
    return lookup(SAME_FORMAT, ext) || ext;
  }

  function dataUrlMime(url) {
    const comma = url.indexOf(",", 5);
    const semi = url.indexOf(";", 5);
    const end = semi >= 0 && (comma < 0 || semi < comma) ? semi : comma;
    return normalizeMime(end < 0 ? url.slice(5) : url.slice(5, end));
  }

  // Last path segment of a URL, decoded, without query or hash.
  function lastPathSegment(url) {
    if (typeof url !== "string" || !url) return "";
    if (/^\s*(data|blob):/i.test(url)) return "";
    let path;
    try {
      const u = new URL(url);
      if (u.protocol === "blob:" || u.protocol === "data:") return "";
      path = u.pathname;
    } catch {
      const q = url.indexOf("?");
      const h = url.indexOf("#");
      const end = q < 0 ? h : h < 0 ? q : Math.min(q, h);
      path = end < 0 ? url : url.slice(0, end);
    }
    const slash = path.lastIndexOf("/");
    const segment = slash < 0 ? path : path.slice(slash + 1);
    if (!segment || segment.indexOf("%") === -1) return segment;
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  }

  function splitName(segment) {
    const dot = segment.lastIndexOf(".");
    if (dot <= 0) return { base: segment, ext: "" };
    const ext = segment.slice(dot + 1).toLowerCase();
    if (!/^[a-z0-9]{1,8}$/.test(ext)) return { base: segment, ext: "" };
    return { base: segment.slice(0, dot), ext };
  }

  function extensionFromUrl(url) {
    if (typeof url !== "string" || !url) return "";
    if (/^data:/i.test(url)) return extensionForMime(dataUrlMime(url));
    return splitName(lastPathSegment(url)).ext;
  }

  function isAcceptedType(mime, fileName) {
    const type = normalizeMime(mime);
    if (lookup(MIME_TO_EXTENSION, type)) return true;
    if (!GENERIC_MIME.has(type)) return false;
    const name = String(fileName || "");
    const slash = Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\"));
    const ext = splitName(slash < 0 ? name : name.slice(slash + 1)).ext;
    return isAcceptedExtension(ext);
  }

  function sanitizeBase(base) {
    return base
      .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]+/g, "_")
      .replace(LONE_SURROGATE, "\ufffd")
      .replace(/\s+/g, " ")
      .replace(/^[\s._]+|[\s.]+$/g, "");
  }

  const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

  // First `max` UTF-16 units of `str`, without splitting a surrogate pair.
  function truncateUnits(str, max) {
    if (str.length <= max) return str;
    const high = max > 0 && /[\ud800-\udbff]/.test(str[max - 1]);
    return str.slice(0, high ? max - 1 : max);
  }

  function fileNameFor(url, mime) {
    const isInline = typeof url === "string" && /^(data|blob):/i.test(url);
    const parts = isInline ? { base: "", ext: "" } : splitName(lastPathSegment(url));
    const mimeExt = extensionForMime(mime);
    const urlExt = isInline ? "" : parts.ext;

    let ext;
    if (mimeExt) {
      ext = urlExt && canonicalExtension(urlExt) === canonicalExtension(mimeExt) ? urlExt : mimeExt;
    } else {
      ext = urlExt;
    }

    const suffix = ext ? "." + ext : "";
    let base = sanitizeBase(parts.base) || DEFAULT_BASE_NAME;
    base = truncateUnits(base, MAX_NAME_LENGTH - suffix.length).replace(/[\s.]+$/, "") || DEFAULT_BASE_NAME;
    return base + suffix;
  }

  function percentDecodeToBytes(str) {
    if (str.indexOf("%") === -1) return TEXT_ENCODER.encode(str);
    const len = str.length;
    let out = new Uint8Array(len);
    let pos = 0;
    for (let i = 0; i < len; i++) {
      const code = str.charCodeAt(i);
      if (code === 37 && i + 2 < len) {
        const c1 = str.charCodeAt(i + 1);
        const c2 = str.charCodeAt(i + 2);
        if (c1 < 128 && c2 < 128) {
          const hi = HEX[c1];
          const lo = HEX[c2];
          if (hi >= 0 && lo >= 0) {
            out[pos++] = (hi << 4) | lo;
            i += 2;
            continue;
          }
        }
      }
      if (code < 0x80) {
        out[pos++] = code;
      } else {
        let j = i + 1;
        while (j < len && str.charCodeAt(j) >= 0x80) j++;
        const encoded = TEXT_ENCODER.encode(str.slice(i, j));
        const needed = pos + encoded.length + (len - j);
        if (needed > out.length) {
          const next = new Uint8Array(Math.max(out.length * 2, needed));
          next.set(out.subarray(0, pos));
          out = next;
        }
        out.set(encoded, pos);
        pos += encoded.length;
        i = j - 1;
      }
    }
    return pos === out.length ? out : out.subarray(0, pos);
  }

  function parseDataUrl(dataUrl) {
    if (typeof dataUrl !== "string" || !/^data:/i.test(dataUrl)) {
      throw new Error("Not a data: URL");
    }
    // As in fetch's data: URL processor, the fragment is not part of the body.
    const hash = dataUrl.indexOf("#");
    const end = hash < 0 ? dataUrl.length : hash;
    const comma = dataUrl.indexOf(",", 5);
    if (comma < 0 || comma > end) throw new Error("Malformed data: URL");
    const semi = dataUrl.indexOf(";", 5);
    let isBase64 = false;
    let type;
    if (semi >= 0 && semi < comma) {
      type = normalizeMime(dataUrl.slice(5, semi)) || "text/plain";
      const lastSemi = dataUrl.lastIndexOf(";", comma - 1);
      isBase64 = dataUrl.slice(lastSemi + 1, comma).trim().toLowerCase() === "base64";
    } else {
      type = normalizeMime(dataUrl.slice(5, comma)) || "text/plain";
    }
    return { type, isBase64, start: comma + 1, end };
  }

  const isHexAt = (s, i) => /^[0-9a-fA-F]{2}$/.test(s.slice(i, i + 2));
  const BASE64_CHAR = /[A-Za-z0-9+/]/;
  const NOT_BASE64_OR_PAD = /[^A-Za-z0-9+/=]/;
  const NOT_ASCII = /[^\u0000-\u007f]/;

  // Size of the body dataUrlToBlob would produce, counted without decoding (or
  // allocating) anything, so an oversized data: URL can be refused up front.
  // Throws like dataUrlToBlob on a non-data: URL; malformed base64 is counted
  // as if valid (dataUrlToBlob still rejects it).
  function dataUrlByteLength(dataUrl) {
    const { isBase64, start, end } = parseDataUrl(dataUrl);
    const pct = dataUrl.indexOf("%", start);
    if (pct < 0 || pct >= end) {
      // Common case, no escapes: one native scan instead of a per-character walk.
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
        n += isBase64 ? +BASE64_CHAR.test(String.fromCharCode(parseInt(dataUrl.slice(i + 1, i + 3), 16))) : 1;
        i += 3;
        continue;
      }
      const cp = dataUrl.codePointAt(i);
      if (isBase64) n += +BASE64_CHAR.test(dataUrl[i]);
      else n += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
      i += cp > 0xffff ? 2 : 1;
    }
    return isBase64 ? Math.floor((n * 3) / 4) : n;
  }

  function dataUrlToBlob(dataUrl) {
    const { type, isBase64, start, end } = parseDataUrl(dataUrl);
    const payload = dataUrl.slice(start, end);

    let bytes;
    if (isBase64) {
      try {
        const raw = payload.indexOf("%") === -1 ? payload : decodeURIComponent(payload);
        if (HAS_FROM_BASE64) {
          try {
            bytes = Uint8Array.fromBase64(raw);
          } catch (e) {
            if (!NON_ASCII_WS.test(raw)) throw e;
            bytes = Uint8Array.fromBase64(raw.replace(/\s+/g, ""));
          }
        } else {
          let bin;
          try {
            bin = atob(raw);
          } catch (e) {
            if (!NON_ASCII_WS.test(raw)) throw e;
            bin = atob(raw.replace(/\s+/g, ""));
          }
          const len = bin.length;
          bytes = new Uint8Array(len);
          for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
        }
      } catch {
        throw new Error("Malformed base64 in data: URL");
      }
    } else {
      bytes = percentDecodeToBytes(payload);
    }
    return new Blob([bytes], { type });
  }

  function originPattern(url) {
    if (typeof url !== "string" || !/^\s*https?:/i.test(url)) return null;
    let u;
    try {
      u = new URL(url);
    } catch {
      return null;
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    // Match patterns can't express IPv6 literals ("[::1]"); requesting one throws.
    if (u.hostname.startsWith("[")) return null;
    // Match patterns can't carry a port; they match all ports.
    return `${u.protocol}//${u.hostname}/*`;
  }

  const api = {
    ACCEPTED_EXTENSIONS,
    MIME_TO_EXTENSION,
    MAX_BYTES,
    normalizeMime,
    extensionForMime,
    mimeForExtension,
    isAcceptedExtension,
    extensionFromUrl,
    isAcceptedType,
    fileNameFor,
    dataUrlByteLength,
    dataUrlToBlob,
    originPattern,
  };

  globalThis.SynthIDMedia = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})();
