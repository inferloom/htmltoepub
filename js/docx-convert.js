/**
 * Helpers for turning a .docx file into HTML in the browser (or Node).
 * Mammoth does the document conversion; JSZip is used only to read
 * core properties (title and author) from docProps/core.xml.
 */

const OLE_MAGIC = [0xd0, 0xcf, 0x11, 0xe0];
const ZIP_MAGIC = [0x50, 0x4b]; // "PK"

function firstBytesAre(bytes, magic) {
  if (!bytes || bytes.length < magic.length) return false;
  return magic.every((b, i) => bytes[i] === b);
}

/**
 * True when the file is a legacy Word 97–2003 .doc (OLE compound file),
 * or is named .doc but is not a ZIP-based .docx.
 */
export function isLegacyWordDoc(bytes, filename = "") {
  const name = String(filename || "").toLowerCase();
  if (firstBytesAre(bytes, ZIP_MAGIC)) return false;
  if (firstBytesAre(bytes, OLE_MAGIC)) return true;
  if (name.endsWith(".doc") && !name.endsWith(".docx") && !name.endsWith(".docm")) {
    return true;
  }
  return false;
}

export function isDocxFilename(filename = "") {
  const name = String(filename || "").toLowerCase();
  return name.endsWith(".docx") || name.endsWith(".docm") || name.endsWith(".dotx");
}

export const LEGACY_DOC_MESSAGE =
  "Old .doc files (Word 97–2003) are not supported. Please open the file in Word or Google Docs and save or export it as .docx, then try again.";

export const NOT_DOCX_MESSAGE =
  "Please upload a Word .docx file. Old .doc files are not supported — save them as .docx first.";

function xmlText(xml, localName) {
  if (!xml) return "";
  const re = new RegExp(`<(?:[a-zA-Z0-9]+:)?${localName}(?:\\s[^>]*)?>([^<]*)</(?:[a-zA-Z0-9]+:)?${localName}>`, "i");
  const m = xml.match(re);
  return m ? decodeXml(m[1]).replace(/\s+/g, " ").trim() : "";
}

function decodeXml(s) {
  return String(s || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

/**
 * Read dc:title and dc:creator from a .docx array buffer.
 */
export async function readCoreProperties(arrayBuffer, JSZipLib) {
  const Zip = JSZipLib || (typeof JSZip !== "undefined" ? JSZip : null);
  if (!Zip) return { title: "", author: "" };
  try {
    const zip = await Zip.loadAsync(arrayBuffer);
    const file = zip.file("docProps/core.xml");
    if (!file) return { title: "", author: "" };
    const xml = await file.async("string");
    return {
      title: xmlText(xml, "title"),
      author: xmlText(xml, "creator"),
    };
  } catch {
    return { title: "", author: "" };
  }
}

/**
 * Convert a .docx array buffer to HTML with Mammoth.
 * Images are inlined as data URLs (Mammoth's default).
 */
export async function docxToHtml(arrayBuffer, options = {}) {
  const mammothLib = options.mammoth || (typeof mammoth !== "undefined" ? mammoth : null);
  if (!mammothLib || typeof mammothLib.convertToHtml !== "function") {
    throw new Error("Mammoth failed to load. Refresh the page and try again.");
  }
  const styleMap = [
    "p[style-name='Title'] => h1:fresh",
    "p[style-name='Subtitle'] => p.subtitle:fresh",
  ];
  const result = await mammothLib.convertToHtml(
    { arrayBuffer },
    { styleMap },
  );
  return {
    html: result.value || "",
    messages: result.messages || [],
  };
}

export function summarizeMammothMessages(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const warnings = list.filter((m) => m && (m.type === "warning" || m.type === "error"));
  return warnings;
}
