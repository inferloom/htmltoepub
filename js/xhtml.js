/**
 * Shared XML/XHTML helpers used by the extractor and EPUB builder.
 * Works in the browser and in Node.
 */

export function escapeXml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function stripInvalidXmlChars(value) {
  // XML 1.0 allowed: #x9 | #xA | #xD | #x20-#xD7FF | #xE000-#xFFFD | #x10000-#x10FFFF
  // The u flag matches by code point, so emoji and other non-BMP characters
  // (surrogate pairs) are kept and only lone surrogates are removed.
  return String(value).replace(/[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "");
}

export function escapeXmlText(value) {
  return escapeXml(stripInvalidXmlChars(value));
}

const VOID_ELEMENTS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta",
  "param", "source", "track", "wbr",
]);

const ALLOWED_ATTRS = {
  p: ["id", "class"],
  div: ["id", "class"],
  h1: ["id", "class"],
  h2: ["id", "class"],
  h3: ["id", "class"],
  h4: ["id", "class"],
  h5: ["id", "class"],
  h6: ["id", "class"],
  span: ["id", "class"],
  em: ["id"],
  strong: ["id"],
  b: ["id"],
  i: ["id"],
  u: ["id"],
  s: ["id"],
  strike: ["id"],
  sub: ["id"],
  sup: ["id"],
  small: ["id"],
  mark: ["id"],
  abbr: ["id", "title"],
  cite: ["id"],
  q: ["id", "cite"],
  dfn: ["id"],
  code: ["id", "class"],
  pre: ["id", "class"],
  kbd: ["id"],
  samp: ["id"],
  var: ["id"],
  blockquote: ["id", "cite", "class"],
  a: ["id", "href", "title"],
  ul: ["id", "class"],
  ol: ["id", "class", "start", "type"],
  li: ["id", "class", "value"],
  dl: ["id", "class"],
  dt: ["id"],
  dd: ["id"],
  img: ["id", "src", "alt", "width", "height", "title"],
  figure: ["id", "class"],
  figcaption: ["id"],
  table: ["id", "class"],
  thead: ["id"],
  tbody: ["id"],
  tfoot: ["id"],
  tr: ["id"],
  th: ["id", "colspan", "rowspan", "scope"],
  td: ["id", "colspan", "rowspan"],
  caption: ["id"],
  br: [],
  hr: ["id"],
  section: ["id", "class"],
  article: ["id", "class"],
  header: ["id"],
  footer: ["id"],
  aside: ["id", "class"],
  nav: ["id"],
  main: ["id"],
  time: ["id", "datetime"],
};

// Elements dropped with their content. <form> is not listed: some sites
// (ASP.NET Web Forms, for example) wrap the whole page in one, so a form is
// unwrapped and only its controls (and their labels) are dropped.
const SKIP_ELEMENTS = new Set([
  "script", "style", "iframe", "object", "embed", "button", "input", "label",
  "textarea", "select", "option", "optgroup", "noscript", "template", "canvas",
  "video", "audio", "source", "track", "link", "meta", "svg", "math", "applet",
  "frame", "frameset", "map", "area", "dialog",
]);

const UNWRAP_ELEMENTS = new Set([
  "picture", "font", "center", "article", // article unwrapped only if we already extracted
]);

export function isSafeHref(href) {
  if (href == null) return false;
  const value = String(href).trim();
  if (!value) return false;
  if (value.startsWith("#")) return true;
  const lower = value.toLowerCase();
  if (lower.startsWith("javascript:") || lower.startsWith("vbscript:") || lower.startsWith("data:")) {
    return false;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) {
    return /^(https?:|mailto:)/i.test(value);
  }
  return true; // relative path — later rewritten to an absolute URL or stripped
}

function toAbsoluteHttpUrl(value, fallbackBase) {
  const v = String(value || "").trim();
  if (!v) return "";
  try {
    const url = v.startsWith("//")
      ? new URL(v, fallbackBase || "https://placeholder.invalid")
      : fallbackBase
        ? new URL(v, fallbackBase)
        : new URL(v);
    if (url.protocol === "http:" || url.protocol === "https:") {
      if (url.hostname === "placeholder.invalid") return "";
      return url.href;
    }
  } catch {
    /* ignore */
  }
  return "";
}

/**
 * Find a URL that can resolve relative links in a saved HTML page:
 * <base href>, canonical / og:url / dc:isVersionOf, or an explicit source URL.
 */
export function inferDocumentBase(doc, sourceUrl) {
  const candidates = [];
  if (sourceUrl) candidates.push(sourceUrl);
  if (doc && doc.querySelector) {
    const baseEl = doc.querySelector("base[href]");
    if (baseEl) candidates.push(baseEl.getAttribute("href"));
    const canon = doc.querySelector('link[rel="canonical"][href], link[rel="dc:isVersionOf"][href]');
    if (canon) candidates.push(canon.getAttribute("href"));
    const og = doc.querySelector('meta[property="og:url"]');
    if (og) candidates.push(og.getAttribute("content") || og.getAttribute("value"));
  }
  if (doc && doc.documentElement) {
    const about = doc.documentElement.getAttribute("about");
    if (about && !/Special:Redirect/i.test(about)) candidates.push(about);
  }
  for (const c of candidates) {
    const abs = toAbsoluteHttpUrl(c, "https://placeholder.invalid");
    if (abs) return abs;
  }
  return "";
}

/**
 * Turn a hyperlink into something safe to put in an EPUB:
 * keep fragments, mailto, and http(s); resolve relative links against the
 * page's base URL; drop javascript/data and unresolved relative paths
 * (those would fail EPUBCheck as missing package resources).
 * Returns null when the href should be removed.
 */
export function rewriteHref(href, baseUrl) {
  if (href == null) return null;
  const value = String(href).trim();
  if (!value) return null;
  if (value.startsWith("#")) return value;
  const lower = value.toLowerCase();
  if (lower.startsWith("javascript:") || lower.startsWith("vbscript:") || lower.startsWith("data:")) {
    return null;
  }
  if (/^mailto:/i.test(value)) return value;
  if (/^https?:\/\//i.test(value)) return value;
  if (value.startsWith("//")) {
    return toAbsoluteHttpUrl(value) || null;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return null;
  if (!baseUrl) return null;
  return toAbsoluteHttpUrl(value, baseUrl) || null;
}

export function rewriteExternalLinks(root, baseUrl) {
  if (!root || !root.querySelectorAll) return;
  for (const a of root.querySelectorAll("a[href]")) {
    const next = rewriteHref(a.getAttribute("href"), baseUrl);
    if (next == null) a.removeAttribute("href");
    else a.setAttribute("href", next);
  }
}

/**
 * Base URL used while parsing a file that has no URL of its own, so relative
 * links resolve somewhere recognisable instead of to the converter's own page.
 * Links that end up on this host are not real web links and are removed.
 */
export const LOCAL_LINK_BASE = "https://local.invalid/";

function isLocalLinkUrl(url) {
  try {
    return new URL(url).hostname === "local.invalid";
  } catch {
    return false;
  }
}

function withoutHash(url) {
  const i = String(url).indexOf("#");
  return i < 0 ? String(url) : String(url).slice(0, i);
}

function decodeFragment(fragment) {
  try {
    return decodeURIComponent(fragment);
  } catch {
    return fragment;
  }
}

/** Remove elements the serializer would drop anyway, content and all. */
export function pruneSkippedElements(root) {
  if (!root || !root.querySelectorAll) return;
  for (const el of [...root.querySelectorAll([...SKIP_ELEMENTS].join(","))]) {
    if (el.isConnected !== false) el.remove();
  }
}

const ID_TAGS = new Set(Object.keys(ALLOWED_ATTRS).filter((tag) => ALLOWED_ATTRS[tag].includes("id")));

/**
 * Make in-page links work in the EPUB:
 * - every id (and old-style <a name>) gets a valid, unique XHTML id;
 * - links to "#x", or to this same page's URL with "#x", point at the final id;
 * - links to an anchor that is not in this chapter, and links that only
 *   resolved against LOCAL_LINK_BASE, lose their href (the text stays).
 * Run it after pruneSkippedElements and rewriteExternalLinks. The final ids
 * are already valid and unique, so serializeToXhtml keeps them unchanged.
 *
 * @param {Element} root
 * @param {{baseUrl?: string, usedIds?: Set<string>}} [options]
 *   baseUrl: the URL this page was resolved against (to spot self links).
 *   usedIds: ids already taken; filled with every id this pass assigns.
 * @returns {Map<string,string>} original id or name -> final id
 */
export function normalizeAnchors(root, options = {}) {
  const map = new Map();
  if (!root || !root.querySelectorAll) return map;
  const usedIds = options.usedIds || new Set();
  const pageUrl = options.baseUrl ? withoutHash(options.baseUrl) : "";
  const doc = root.ownerDocument;

  // Work out where each link points before ids change.
  const links = [];
  const wanted = new Set();
  for (const a of root.querySelectorAll("a[href]")) {
    const href = String(a.getAttribute("href") || "").trim();
    let fragment = null;
    if (href.startsWith("#")) {
      fragment = href.slice(1);
    } else if (/^https?:/i.test(href)) {
      let url = null;
      try {
        url = new URL(href);
      } catch {
        url = null;
      }
      if (url && pageUrl && withoutHash(url.href) === pageUrl) {
        fragment = url.hash ? url.hash.slice(1) : "";
      } else if (isLocalLinkUrl(href)) {
        fragment = "";
      }
    }
    if (fragment == null) continue;
    const decoded = decodeFragment(fragment);
    links.push({ a, fragment, decoded });
    wanted.add(fragment);
    wanted.add(decoded);
  }

  for (const el of root.querySelectorAll("[id], a[name]")) {
    const tag = el.tagName.toLowerCase();
    const id = el.getAttribute("id");
    const name = tag === "a" ? el.getAttribute("name") : null;
    const raw = id != null && id.trim() !== "" ? id : name;
    if (raw == null || raw.trim() === "") {
      el.removeAttribute("id");
      continue;
    }
    const finalId = sanitizeId(raw, usedIds);
    for (const key of [id, name]) {
      if (key && !map.has(key)) map.set(key, finalId);
    }
    if (ID_TAGS.has(tag)) {
      el.setAttribute("id", finalId);
    } else {
      // This element is unwrapped or has no id in XHTML output: keep the
      // anchor with an empty span just before it, if anything links here.
      el.removeAttribute("id");
      if (doc && el.parentNode && (wanted.has(id) || wanted.has(name))) {
        const marker = doc.createElement("span");
        marker.setAttribute("id", finalId);
        el.parentNode.insertBefore(marker, el);
      } else {
        usedIds.delete(finalId);
        if (map.get(id) === finalId) map.delete(id);
        if (map.get(name) === finalId) map.delete(name);
      }
    }
  }

  for (const { a, fragment, decoded } of links) {
    const target = map.get(decoded) ?? map.get(fragment);
    if (target) a.setAttribute("href", "#" + target);
    else a.removeAttribute("href");
  }
  return map;
}

/** Remove the href of any "#x" link whose target id is not in root. */
export function dropDanglingFragmentLinks(root) {
  if (!root || !root.querySelectorAll) return;
  const ids = new Set([...root.querySelectorAll("[id]")].map((el) => el.getAttribute("id")));
  for (const a of root.querySelectorAll('a[href^="#"]')) {
    if (!ids.has(a.getAttribute("href").slice(1))) a.removeAttribute("href");
  }
}

export function sanitizeId(raw, used) {
  let id = stripInvalidXmlChars(String(raw || "").trim())
    .replace(/\s+/g, "-")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!id || !/^[A-Za-z_]/.test(id)) {
    id = id ? "id-" + id : "id-section";
  }
  id = id.slice(0, 80);
  const base = id;
  let n = 2;
  while (used.has(id)) {
    id = `${base}-${n++}`;
  }
  used.add(id);
  return id;
}

function serializeText(text) {
  return escapeXmlText(text);
}

/**
 * Serialize a DOM node to an XHTML fragment (no named entities).
 * Unknown elements are unwrapped (children kept). Unsafe elements are dropped.
 */
export function serializeToXhtml(node, usedIds = new Set()) {
  if (!node) return "";
  const type = node.nodeType;
  if (type === 3 /* TEXT_NODE */) {
    return serializeText(node.nodeValue || "");
  }
  if (type === 8 /* COMMENT_NODE */ || type === 7) {
    return "";
  }
  if (type === 11 /* DOCUMENT_FRAGMENT_NODE */ || type === 9 /* DOCUMENT */) {
    const children = node.nodeType === 9 ? (node.body ? node.body.childNodes : node.childNodes) : node.childNodes;
    let out = "";
    for (const child of children) out += serializeToXhtml(child, usedIds);
    return out;
  }
  if (type !== 1 /* ELEMENT_NODE */) return "";

  const tag = node.tagName.toLowerCase();

  if (SKIP_ELEMENTS.has(tag)) return "";

  if (tag === "picture") {
    const img = node.querySelector("img");
    return img ? serializeToXhtml(img, usedIds) : serializeChildren(node, usedIds);
  }

  if (!ALLOWED_ATTRS[tag]) {
    return serializeChildren(node, usedIds);
  }

  const allowed = ALLOWED_ATTRS[tag];
  const attrs = [];
  for (const name of allowed) {
    let value = node.getAttribute(name);
    if (value == null || value === "") {
      if (name === "alt" && tag === "img") attrs.push('alt=""');
      continue;
    }
    value = stripInvalidXmlChars(value);
    if (name === "href" && !isSafeHref(value)) continue;
    if (name === "src" && tag === "img") {
      // already rewritten by the extractor, or drop unsafe schemes
      const lower = value.toLowerCase();
      if (lower.startsWith("javascript:") || lower.startsWith("vbscript:")) continue;
    }
    if (name === "id") {
      value = sanitizeId(value, usedIds);
    }
    if ((name === "colspan" || name === "rowspan" || name === "start" || name === "value" || name === "width" || name === "height")
        && !/^\d+$/.test(String(value))) {
      continue;
    }
    attrs.push(`${name}="${escapeXml(value)}"`);
  }

  // Ensure images always have alt for epubcheck / a11y
  if (tag === "img" && !attrs.some((a) => a.startsWith("alt="))) {
    attrs.push('alt=""');
  }

  const open = attrs.length ? `<${tag} ${attrs.join(" ")}` : `<${tag}`;
  if (VOID_ELEMENTS.has(tag)) {
    return `${open}/>`;
  }
  return `${open}>${serializeChildren(node, usedIds)}</${tag}>`;
}

function serializeChildren(node, usedIds) {
  let out = "";
  for (const child of node.childNodes) out += serializeToXhtml(child, usedIds);
  return out;
}

export function wrapChapterXhtml({ title, language = "en", bodyXhtml, stylesheet = "styles.css" }) {
  const lang = escapeXml(language || "en");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="${lang}" lang="${lang}">
<head>
  <title>${escapeXmlText(title || "Untitled")}</title>
  <meta charset="utf-8"/>
  <link rel="stylesheet" type="text/css" href="${escapeXml(stylesheet)}"/>
</head>
<body>
${bodyXhtml}
</body>
</html>
`;
}

export function utcTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return (
    date.getUTCFullYear() +
    "-" + pad(date.getUTCMonth() + 1) +
    "-" + pad(date.getUTCDate()) +
    "T" + pad(date.getUTCHours()) +
    ":" + pad(date.getUTCMinutes()) +
    ":" + pad(date.getUTCSeconds()) +
    "Z"
  );
}

export function makeUuid() {
  if (typeof crypto !== "undefined" && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  // Fallback RFC4122-ish
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export { VOID_ELEMENTS, ALLOWED_ATTRS, SKIP_ELEMENTS };
