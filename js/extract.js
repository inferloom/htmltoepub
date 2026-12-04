/**
 * Turn raw HTML into a chapter: readable extract, heading IDs, inlined images,
 * and an XHTML body fragment.
 */
import {
  sanitizeId,
  serializeToXhtml,
  stripInvalidXmlChars,
  inferDocumentBase,
  rewriteExternalLinks,
  pruneSkippedElements,
  normalizeAnchors,
  dropDanglingFragmentLinks,
  LOCAL_LINK_BASE,
} from "./xhtml.js";

export function sniffImage(data, contentTypeHint = "", urlHint = "") {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const hint = `${contentTypeHint} ${urlHint}`.toLowerCase();

  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { ext: "png", mediaType: "image/png" };
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { ext: "jpg", mediaType: "image/jpeg" };
  }
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return { ext: "gif", mediaType: "image/gif" };
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return { ext: "webp", mediaType: "image/webp" };
  }
  const asText = new TextDecoder("utf-8", { fatal: false }).decode(bytes.slice(0, 256)).trim().toLowerCase();
  if (asText.startsWith("<svg") || asText.startsWith("<?xml") && asText.includes("<svg") || hint.includes("svg")) {
    return { ext: "svg", mediaType: "image/svg+xml" };
  }
  if (hint.includes("image/png") || hint.endsWith(".png")) return { ext: "png", mediaType: "image/png" };
  if (hint.includes("image/jpeg") || hint.includes("image/jpg") || hint.endsWith(".jpg") || hint.endsWith(".jpeg")) {
    return { ext: "jpg", mediaType: "image/jpeg" };
  }
  if (hint.includes("image/gif") || hint.endsWith(".gif")) return { ext: "gif", mediaType: "image/gif" };
  return null;
}

function isHexByte(b) {
  return (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x46) || (b >= 0x61 && b <= 0x66);
}

/** Percent-decode a string to bytes. A "%" not followed by two hex digits stays as is. */
function percentDecodeToBytes(text) {
  const bytes = new TextEncoder().encode(text);
  const out = new Uint8Array(bytes.length);
  let n = 0;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b === 0x25 && i + 2 < bytes.length && isHexByte(bytes[i + 1]) && isHexByte(bytes[i + 2])) {
      out[n++] = parseInt(String.fromCharCode(bytes[i + 1], bytes[i + 2]), 16);
      i += 2;
    } else {
      out[n++] = b;
    }
  }
  return out.subarray(0, n);
}

function bytesToLatin1(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    out += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return out;
}

function base64ToBytes(b64) {
  if (typeof atob === "function") {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }
  return new Uint8Array(Buffer.from(b64, "base64"));
}

/**
 * Decode a data: URL. Handles any parameters before the payload
 * (";base64", ";charset=utf-8", ";utf8", ...), percent-encoded payloads
 * (with or without base64), and stray "%" signs such as width="100%".
 */
export function decodeDataUrl(dataUrl) {
  const match = String(dataUrl || "").match(/^\s*data:([^,]*),([\s\S]*)$/i);
  if (!match) return null;
  const params = match[1].split(";").map((part) => part.trim());
  const isBase64 = params.slice(1).some((part) => part.toLowerCase() === "base64");
  const mime = params[0] && params[0].includes("/") ? params[0].toLowerCase() : "application/octet-stream";
  const payload = match[2];
  try {
    if (isBase64) {
      const text = payload.includes("%") ? bytesToLatin1(percentDecodeToBytes(payload)) : payload;
      return { data: base64ToBytes(text.replace(/[\t\n\f\r ]+/g, "")), mediaType: mime };
    }
    return { data: percentDecodeToBytes(payload), mediaType: mime };
  } catch {
    return null;
  }
}

/**
 * Names an <img src> may match among uploaded files: the last path part with
 * any query or fragment removed, as written and percent-decoded
 * ("my%20photo.png" also tries "my photo.png").
 */
export function imageNameCandidates(src) {
  const path = String(src || "").split("#")[0].split("?")[0];
  const base = path.split(/[\\/]/).pop() || "";
  const names = [];
  const add = (name) => {
    if (name && !names.includes(name)) names.push(name);
  };
  add(base);
  try {
    add(decodeURIComponent(base));
  } catch {
    /* not valid percent-encoding: keep the raw name only */
  }
  return names;
}

function decoderFor(label) {
  if (!label) return null;
  try {
    return new TextDecoder(String(label).trim());
  } catch {
    return null;
  }
}

/** The charset named in a Content-Type value, or "". */
export function charsetFromContentType(contentType) {
  const m = /charset\s*=\s*["']?([^;"'\s]+)/i.exec(String(contentType || ""));
  return m ? m[1] : "";
}

/** The charset a <meta> tag declares near the start of an HTML file, or "". */
export function sniffMetaCharset(bytes) {
  const head = bytesToLatin1(bytes.subarray(0, 4096)).replace(/<!--[\s\S]*?-->/g, "");
  const m = head.match(/<meta\b[^>]*?charset\s*=\s*["']?\s*([A-Za-z0-9_:.+-]+)/i);
  return m ? m[1] : "";
}

/**
 * The legacy encoding a browser would guess for an unlabelled page in this
 * language (from the WHATWG list of locale defaults).
 */
export function fallbackEncodingForLanguage(language = "") {
  const tag = String(language || "").toLowerCase();
  if (/^zh-(tw|hk|mo)\b/.test(tag) || tag.startsWith("zh-hant")) return "big5";
  const primary = tag.split(/[-_]/)[0];
  if (primary === "zh") return "gb18030";
  if (primary === "ja") return "shift_jis";
  if (primary === "ko") return "euc-kr";
  if (["ru", "uk", "be", "bg", "mk", "sr", "kk", "ky", "tg"].includes(primary)) return "windows-1251";
  if (["pl", "cs", "sk", "hu", "sl", "hr", "ro", "bs", "sq"].includes(primary)) return "windows-1250";
  if (primary === "el") return "windows-1253";
  if (primary === "tr" || primary === "az") return "windows-1254";
  if (primary === "he" || primary === "iw") return "windows-1255";
  if (["ar", "fa", "ur"].includes(primary)) return "windows-1256";
  if (["lt", "lv", "et"].includes(primary)) return "windows-1257";
  if (primary === "vi") return "windows-1258";
  if (primary === "th") return "windows-874";
  return "windows-1252";
}

/**
 * Decode an HTML file's bytes to text. Order: byte order mark; valid UTF-8
 * (so every file that worked before decodes the same); the charset from the
 * HTTP Content-Type, then from <meta>; then a mostly-UTF-8 check; then the
 * fallback encoding.
 *
 * @param {Uint8Array|ArrayBuffer} input
 * @param {{contentType?: string, fallbackEncoding?: string}} [options]
 * @returns {{text: string, encoding: string}}
 */
export function decodeHtmlBytes(input, options = {}) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const bom = (a, b, c) => bytes[0] === a && bytes[1] === b && (c === undefined || bytes[2] === c);
  if (bom(0xef, 0xbb, 0xbf)) return { text: new TextDecoder("utf-8").decode(bytes), encoding: "utf-8" };
  if (bom(0xff, 0xfe)) return { text: new TextDecoder("utf-16le").decode(bytes), encoding: "utf-16le" };
  if (bom(0xfe, 0xff)) return { text: new TextDecoder("utf-16be").decode(bytes), encoding: "utf-16be" };
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes), encoding: "utf-8" };
  } catch {
    /* not valid UTF-8 */
  }
  const lossyUtf8 = () => ({ text: new TextDecoder("utf-8").decode(bytes), encoding: "utf-8" });
  for (const label of [charsetFromContentType(options.contentType), sniffMetaCharset(bytes)]) {
    const decoder = decoderFor(label);
    if (!decoder) continue;
    // A page that says UTF-8 but has a few bad bytes: keep it UTF-8.
    if (decoder.encoding === "utf-8") return lossyUtf8();
    // A <meta> UTF-16 label cannot be right for a file we could read it from.
    if (decoder.encoding.startsWith("utf-16")) continue;
    return { text: decoder.decode(bytes), encoding: decoder.encoding };
  }
  const lossy = new TextDecoder("utf-8").decode(bytes);
  let bad = 0;
  let good = 0;
  for (const ch of lossy) {
    if (ch === "\uFFFD") bad += 1;
    else if (ch.codePointAt(0) > 0x7f) good += 1;
  }
  if (good > 0 && good >= bad * 10) return { text: lossy, encoding: "utf-8" };
  const fallback = decoderFor(options.fallbackEncoding);
  if (fallback && !fallback.encoding.startsWith("windows-")) {
    // A multi-byte guess (GBK, Big5, Shift_JIS, EUC-KR) is used only if the
    // whole file is valid in it; Latin-1 text usually is not.
    try {
      const text = new TextDecoder(fallback.encoding, { fatal: true }).decode(bytes);
      return { text, encoding: fallback.encoding };
    } catch {
      /* not that encoding */
    }
  } else if (fallback) {
    return { text: fallback.decode(bytes), encoding: fallback.encoding };
  }
  return { text: new TextDecoder("windows-1252").decode(bytes), encoding: "windows-1252" };
}

export function resolveUrl(src, baseUrl) {
  if (!src) return src;
  try {
    return new URL(src, baseUrl || undefined).href;
  } catch {
    return src;
  }
}

function textContent(el) {
  return stripInvalidXmlChars((el && el.textContent) || "").replace(/\s+/g, " ").trim();
}

/**
 * Assign IDs to h1–h3 (and h4–h6) and return a flat heading list.
 */
export function assignHeadingIds(root, usedIds = new Set(), options = {}) {
  const headings = [];
  const nodes = root.querySelectorAll("h1, h2, h3, h4, h5, h6");
  let i = 0;
  for (const el of nodes) {
    const text = textContent(el);
    if (!text) continue;
    const existing = el.getAttribute("id");
    // keepExistingIds: the ids were already made valid and unique (normalizeAnchors).
    const id = options.keepExistingIds && existing
      ? existing
      : sanitizeId(existing || `h-${++i}-${text}`, usedIds);
    el.setAttribute("id", id);
    const level = Number(el.tagName[1]);
    headings.push({ level, text, id });
  }
  return headings;
}

/**
 * @param {string} html
 * @param {object} options
 * @param {(html: string, url?: string) => Document} options.parseHTML
 * @param {boolean} [options.extractReadable]
 * @param {Function} [options.Readability]
 * @param {string} [options.sourceUrl]
 * @param {string} [options.titleHint]
 * @param {string} [options.authorHint]
 * @param {(src: string, baseUrl?: string) => Promise<{filename:string, mediaType:string, data:Uint8Array|ArrayBuffer|Buffer}|null>} [options.resolveImage]
 * @param {number} [options.maxImages=80] Most images kept in this chapter.
 * @param {string} [options.imageNamePrefix] Prefix for packed image filenames.
 *   Give each chapter a different prefix when merging several chapters into
 *   one book, so their images do not share names in the EPUB.
 * @param {(info: {index:number, total:number}) => void} [options.onImage]
 * @param {() => Promise<void>} [options.yieldFn]
 */
export async function htmlToChapter(html, options = {}) {
  const {
    parseHTML,
    extractReadable = false,
    Readability,
    sourceUrl,
    titleHint = "",
    authorHint = "",
    resolveImage,
    maxImages = 80,
    imageNamePrefix = "",
    onImage,
    yieldFn,
  } = options;

  if (typeof parseHTML !== "function") {
    throw new Error("parseHTML is required");
  }

  const raw = String(html || "");
  const doc = parseHTML(raw, sourceUrl);
  // Where relative links in this page point: its URL, <base>, or canonical.
  const baseUrl = inferDocumentBase(doc, sourceUrl);
  const linkBase = baseUrl || LOCAL_LINK_BASE;

  let title = titleHint || textContent(doc.querySelector("title")) || "";
  let author = authorHint || "";
  let workingRoot;

  if (extractReadable && typeof Readability === "function") {
    try {
      const clone = doc.cloneNode(true);
      // Readability makes links absolute against the document's base URL.
      // Without this, an uploaded file's relative links would point at the
      // converter's own site.
      pointBaseAt(clone, linkBase);
      const article = new Readability(clone).parse();
      if (article && article.content) {
        title = title || article.title || "";
        author = author || article.byline || "";
        const contentDoc = parseHTML(`<div id="readable-root">${article.content}</div>`, sourceUrl);
        workingRoot = contentDoc.getElementById("readable-root") || contentDoc.body;
      }
    } catch (err) {
      console.warn("Readability failed, using original HTML:", err);
    }
  }

  if (!workingRoot) {
    workingRoot = doc.body || doc.documentElement;
  }

  if (!workingRoot) {
    throw new Error("Could not parse HTML content");
  }

  // Drop what the serializer would drop, so headings, ids and images inside
  // it do not reach the TOC or the image list.
  pruneSkippedElements(workingRoot);

  if (!title) {
    const h1 = workingRoot.querySelector("h1");
    title = textContent(h1) || "Untitled";
  }

  rewriteExternalLinks(workingRoot, baseUrl);
  // "chapter-title" is reserved for the heading buildEpub may add.
  const usedIds = new Set(["chapter-title"]);
  normalizeAnchors(workingRoot, { baseUrl: linkBase, usedIds });
  const headings = assignHeadingIds(workingRoot, usedIds, { keepExistingIds: true });

  const images = [];
  const seen = new Map(); // src -> filename
  let imageIndex = 0;
  let missingImages = 0; // could not be found or decoded
  let skippedImages = 0; // over maxImages
  const imgEls = [...workingRoot.querySelectorAll("img")];

  let imgIndex = 0;
  for (const img of imgEls) {
    imgIndex += 1;
    if (typeof onImage === "function") {
      onImage({ index: imgIndex, total: imgEls.length });
    }
    if (typeof yieldFn === "function") {
      await yieldFn();
    }
    const src = img.getAttribute("src") || (img.getAttribute("srcset") || "").split(/\s+/)[0];
    if (!src) {
      img.remove();
      continue;
    }
    if (seen.has(src)) {
      img.setAttribute("src", "images/" + seen.get(src));
      if (!img.getAttribute("alt")) img.setAttribute("alt", "");
      continue;
    }
    if (images.length >= maxImages) {
      skippedImages += 1;
      img.remove();
      continue;
    }
    if (typeof resolveImage !== "function") {
      // Keep only already-local or data URLs we can still try to decode later — drop remote
      if (!src.startsWith("images/")) {
        missingImages += 1;
        img.remove();
      }
      continue;
    }
    try {
      const resolved = await resolveImage(src, sourceUrl);
      if (!resolved || !resolved.data) {
        missingImages += 1;
        img.remove();
        continue;
      }
      imageIndex += 1;
      const sniff = sniffImage(resolved.data, resolved.mediaType || "", resolved.filename || src);
      const ext = sniff ? sniff.ext : (resolved.filename || "bin").split(".").pop() || "bin";
      const mediaType = sniff ? sniff.mediaType : (resolved.mediaType || "application/octet-stream");
      const filename = `${imageNamePrefix}img-${String(imageIndex).padStart(3, "0")}.${ext}`;
      images.push({ filename, mediaType, data: resolved.data });
      seen.set(src, filename);
      img.setAttribute("src", "images/" + filename);
      if (!img.getAttribute("alt")) img.setAttribute("alt", "");
    } catch (err) {
      console.warn("Image skipped:", src, err);
      missingImages += 1;
      img.remove();
    }
  }

  // An image that was removed may have been a link target.
  dropDanglingFragmentLinks(workingRoot);

  // Serialize the children of the working root so we do not wrap the chapter
  // in <body> or a helper <div>, and use a fresh ID set so assigned heading
  // IDs are not renamed.
  const writtenIds = new Set();
  let bodyXhtml = "";
  const rootTag = workingRoot.tagName ? workingRoot.tagName.toLowerCase() : "";
  const unwrapRoot = ["html", "body", "article", "main", "div", "section"].includes(rootTag);
  if (unwrapRoot) {
    for (const child of workingRoot.childNodes) {
      bodyXhtml += serializeToXhtml(child, writtenIds);
    }
  } else {
    bodyXhtml = serializeToXhtml(workingRoot, writtenIds);
  }
  bodyXhtml = bodyXhtml.trim();
  return {
    title: stripInvalidXmlChars(title).trim() || "Untitled",
    author: stripInvalidXmlChars(author).replace(/\s+/g, " ").trim(),
    bodyXhtml,
    headings,
    images,
    missingImages,
    skippedImages,
  };
}

/** Make the document's first <base href> (adding one if needed) point at url. */
function pointBaseAt(doc, url) {
  if (!doc || !url) return;
  let base = doc.querySelector("base[href]");
  if (!base) {
    base = doc.createElement("base");
    const head = doc.head || doc.documentElement;
    if (!head) return;
    head.insertBefore(base, head.firstChild);
  }
  base.setAttribute("href", url);
}
