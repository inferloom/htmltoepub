#!/usr/bin/env node
/**
 * Regression tests for: in-page links and ids, <form> pages, data: URLs,
 * file encodings, uploaded image names, emoji, download filenames, and
 * Readability link bases. Runs the same modules the browser uses (jsdom).
 */
import { createRequire } from "node:module";
import { JSDOM } from "jsdom";
import JSZip from "jszip";
import {
  htmlToChapter,
  decodeDataUrl,
  decodeHtmlBytes,
  imageNameCandidates,
  fallbackEncodingForLanguage,
} from "../js/extract.js";
import { buildEpub, bookFilename, makeSvgCover } from "../js/epub-builder.js";
import { stripInvalidXmlChars } from "../js/xhtml.js";

const require = createRequire(import.meta.url);
const Readability = require("../vendor/Readability.cjs");

// In the browser, DOMParser documents carry the converter page's own URL.
const PAGE_URL = "https://htmltoepubconverter.com/";
function parseHTML(html, url) {
  const doc = new JSDOM(html, { url: PAGE_URL }).window.document;
  if (url) {
    const base = doc.createElement("base");
    base.setAttribute("href", url);
    doc.head.insertBefore(base, doc.head.firstChild);
  }
  return doc;
}

let failures = 0;
function check(condition, message) {
  if (condition) console.log("OK:", message);
  else {
    failures += 1;
    console.error("FAIL:", message);
  }
}
const text = (bytes) => new TextDecoder().decode(bytes);
const encode = (s) => new TextEncoder().encode(s);

/** Every #x and TOC entry must point at an id written in that same file; no duplicate ids. */
async function linkProblems(epubData) {
  const zip = await JSZip.loadAsync(epubData);
  const files = {};
  for (const name of Object.keys(zip.files)) {
    if (name.endsWith(".xhtml")) files[name] = await zip.files[name].async("string");
  }
  const problems = [];
  const idsOf = {};
  for (const [name, xml] of Object.entries(files)) {
    const ids = [...xml.matchAll(/\sid="([^"]*)"/g)].map((m) => m[1]);
    const dup = ids.filter((id, i) => ids.indexOf(id) !== i);
    if (dup.length) problems.push(`${name}: duplicate ids ${dup.join(", ")}`);
    idsOf[name] = new Set(ids);
  }
  for (const [name, xml] of Object.entries(files)) {
    for (const [, href] of xml.matchAll(/\shref="([^"]*)"/g)) {
      if (/^(https?:|mailto:)/.test(href) || href.endsWith(".css")) continue;
      const [file, frag] = href.split("#");
      const target = file ? "OEBPS/" + file : name;
      if (!files[target] && file) problems.push(`${name}: missing file ${href}`);
      else if (frag !== undefined && !idsOf[target]?.has(frag)) problems.push(`${name}: missing id ${href}`);
    }
  }
  return problems;
}

async function book(sources, { readable = false } = {}) {
  const chapters = [];
  const images = [];
  const meta = [];
  for (let s = 0; s < sources.length; s++) {
    const source = typeof sources[s] === "string" ? { html: sources[s] } : sources[s];
    const ch = await htmlToChapter(source.html, {
      parseHTML,
      extractReadable: readable,
      Readability,
      sourceUrl: source.sourceUrl,
      imageNamePrefix: sources.length > 1 ? `c${String(s + 1).padStart(3, "0")}-` : "",
      resolveImage: async (src) => {
        if (src.startsWith("data:")) return decodeDataUrl(src);
        return imageNameCandidates(src).includes("my photo.png")
          ? { data: encode("\x89PNG\r\n\x1a\nfake"), mediaType: "image/png" }
          : null;
      },
    });
    chapters.push(ch);
    images.push(...ch.images);
    meta.push(ch);
  }
  const result = await buildEpub({
    title: chapters[0].title,
    chapters,
    images,
    JSZip,
    outputType: "uint8array",
    uuid: "00000000-0000-4000-8000-000000000000",
    modified: "2026-12-04T00:00:00Z",
  });
  return { result, meta };
}

// --- Characters -----------------------------------------------------------
check(stripInvalidXmlChars("a😀b𠀀c") === "a😀b𠀀c", "emoji and CJK Extension B are kept");
check(stripInvalidXmlChars("a\u0001b\uD800c￾") === "abc", "control characters and lone surrogates are removed");

// --- data: URLs -----------------------------------------------------------
check(text(decodeDataUrl("data:image/svg+xml;utf8,<svg width='100%'/>").data) === "<svg width='100%'/>",
  "data URL with ;utf8 and a stray % decodes");
check(text(decodeDataUrl("data:image/svg+xml;charset=utf-8,%3Csvg%2F%3E").data) === "<svg/>",
  "percent-encoded data URL decodes");
check(text(decodeDataUrl("data:text/plain;base64,aGVs\nbG8=").data) === "hello", "base64 with a line break decodes");
check(text(decodeDataUrl("data:text/plain;base64,aGVsbG8%3D").data) === "hello", "percent-encoded base64 decodes");
check(decodeDataUrl("data:image/png;base64,aGVsbG8=").mediaType === "image/png", "media type is kept");
check(decodeDataUrl("not a data url") === null, "non-data URL returns null");

// --- Encodings ------------------------------------------------------------
const gbkHtml = new Uint8Array([
  ...encode('<meta charset="gbk"><p>'), 0xd6, 0xd0, 0xce, 0xc4, ...encode("</p>"),
]);
check(decodeHtmlBytes(gbkHtml).text.includes("中文"), "GBK file with <meta charset> decodes");
check(decodeHtmlBytes(new Uint8Array([...encode("<p>"), 0xd6, 0xd0, 0xce, 0xc4]), { contentType: "text/html; charset=GBK" }).text.includes("中文"),
  "charset from Content-Type is used");
check(decodeHtmlBytes(encode('<meta charset="iso-8859-1"><p>Ünï 中文</p>')).text.includes("Ünï 中文"),
  "valid UTF-8 wins over a wrong <meta> label");
check(decodeHtmlBytes(new Uint8Array([...encode("<p>Caf"), 0xe9])).text.includes("Café"),
  "unlabelled non-UTF-8 falls back to windows-1252");
check(decodeHtmlBytes(new Uint8Array([0xd6, 0xd0, 0xce, 0xc4]), { fallbackEncoding: "gb18030" }).text === "中文",
  "fallback encoding is used for unlabelled legacy files");
check(decodeHtmlBytes(new Uint8Array([...encode("<p>Caf"), 0xe9, ...encode(" cr"), 0xe8, ...encode("me</p>")]), { fallbackEncoding: "gb18030" }).text.includes("Café crème"),
  "Latin-1 file is not forced into a multi-byte fallback it is not valid in");
check(decodeHtmlBytes(new Uint8Array([0xef, 0xbb, 0xbf, ...encode("bom")])).text === "bom", "UTF-8 BOM is stripped");
check(decodeHtmlBytes(new Uint8Array([0xff, 0xfe, 0x68, 0x00, 0x69, 0x00])).text === "hi", "UTF-16LE BOM decodes");
check(decodeHtmlBytes(new Uint8Array([...encode("中文中文中文中文中文中文"), 0xff])).encoding === "utf-8",
  "mostly-UTF-8 file with one bad byte stays UTF-8");
check(decodeHtmlBytes(new Uint8Array([...encode('<meta charset="no-such-charset">'), 0xe9])).encoding === "windows-1252",
  "unknown charset label does not throw");
check(fallbackEncodingForLanguage("zh-CN") === "gb18030" && fallbackEncodingForLanguage("zh-TW") === "big5"
  && fallbackEncodingForLanguage("ja") === "shift_jis" && fallbackEncodingForLanguage("en-GB") === "windows-1252",
  "fallback encodings follow the browser language");

// --- Image names and filenames --------------------------------------------
check(imageNameCandidates("Page_files/my%20photo.png?v=2#x").join("|") === "my%20photo.png|my photo.png",
  "image src is matched raw and percent-decoded, without query or fragment");
check(bookFilename("测试书 Colors") === "测试书-Colors.epub", "Chinese title keeps its characters in the filename");
check(bookFilename("A Short History of the EPUB Format") === "A-Short-History-of-the-EPUB-Format.epub",
  "ASCII title filename is unchanged");
check(bookFilename("!!!") === "book.epub", "title with no letters falls back to book.epub");
const coverLines = (makeSvgCover({ title: "这是一个非常长的中文书名用来测试封面自动换行" }).match(/font-size="92"/g) || []).length;
check(coverLines > 1, "long Chinese title wraps on the generated cover");

// --- Anchors, ids and forms ------------------------------------------------
const anchorPage = `<!DOCTYPE html><html><head><title>Anchors</title></head><body>
<form id="aspnetForm"><input type="hidden" name="v" value="1">
<div><label for="q">Search the site</label><input id="q"><button>Go</button></div>
<h1>Anchors</h1>
<p><a href="#第一节">one</a> <a href="#%E7%AC%AC%E4%BA%8C%E8%8A%82">two</a> <a href="#old">named</a>
<a href="#missing">missing</a> <a href="#">empty</a> <a href="#dup">dup</a> <a href="#f">font</a> <a href="#ns">ns</a></p>
<h2 id="第一节">Section one</h2><h2 id="第二节">Section two</h2>
<p><a name="old"></a>Named target</p><p id="dup">A</p><p id="dup">B</p><font id="f">Font</font>
<h3>Inside the form</h3></form><noscript><h2 id="ns">Hidden</h2></noscript>
<p><img src="data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg'/>"> <img src="my%20photo.png"> <img src="gone.png"></p>
</body></html>`;
{
  const { result, meta } = await book([anchorPage]);
  const ch = meta[0];
  const problems = await linkProblems(result.data);
  check(problems.length === 0, `every link and TOC entry resolves (${problems.join("; ") || "none"})`);
  check(ch.bodyXhtml.includes("Inside the form") && ch.headings.some((h) => h.text === "Inside the form"),
    "content inside <form> is kept and listed in the TOC");
  check(!ch.bodyXhtml.includes("Search the site") && !/<input|<button|<label/.test(ch.bodyXhtml),
    "form controls and their labels are dropped");
  check(!ch.headings.some((h) => h.text === "Hidden"), "headings inside <noscript> are not in the TOC");
  const sectionOne = ch.headings.find((h) => h.text === "Section one").id;
  check(ch.bodyXhtml.includes(`href="#${sectionOne}">one`), "link to a non-ASCII id follows the renamed id");
  check(ch.bodyXhtml.includes(`href="#${ch.headings.find((h) => h.text === "Section two").id}">two`),
    "percent-encoded fragment link follows the renamed id");
  check(/<a id="old"/.test(ch.bodyXhtml) && ch.bodyXhtml.includes('href="#old"'), "<a name> becomes an id");
  check(ch.bodyXhtml.includes('<a>missing</a>') && ch.bodyXhtml.includes('<a>empty</a>'),
    "links to missing anchors lose their href but keep their text");
  check(ch.bodyXhtml.includes('id="dup-2"') && ch.bodyXhtml.includes('href="#dup"'), "duplicate ids are made unique");
  check(ch.bodyXhtml.includes('<span id="f"></span>Font'), "id on an unwrapped element survives as a span");
  check(ch.images.length === 2 && ch.missingImages === 1, "data URL and percent-encoded upload name resolve; one missing image is counted");
}
{
  const { result, meta } = await book([
    `<html><head><title>No H1</title></head><body><p id="chapter-title">Clash</p><p><a href="#chapter-title">x</a></p></body></html>`,
    anchorPage,
  ]);
  const problems = await linkProblems(result.data);
  check(problems.length === 0, `merged book: every link resolves (${problems.join("; ") || "none"})`);
  check(meta[0].bodyXhtml.includes('id="chapter-title-2"'), "an id that clashes with the added chapter title is renamed");
  check(meta[1].images.every((img) => img.filename.startsWith("c002-")), "second chapter's images get their own prefix");
}

// --- Image cap ---------------------------------------------------------------
{
  const imgs = Array.from({ length: 81 }, (_, i) => `<img src="data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' id='i${i}'/>">`).join("");
  const ch = await htmlToChapter(`<html><body><p>${imgs}</p></body></html>`, {
    parseHTML,
    maxImages: 80,
    resolveImage: async (src) => decodeDataUrl(src),
  });
  check(ch.images.length === 80 && ch.skippedImages === 1 && ch.missingImages === 0,
    "81 images with a limit of 80: 80 kept, 1 counted as left out");
}

// --- Readability and link bases ---------------------------------------------
const article = (links) => `<html><head><title>Readable</title></head><body><nav>NAVJUNK</nav><article><h1>Readable</h1>
<p>${links}</p>${"<p>Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua.</p>".repeat(6)}
<h2 id="part">Part</h2><p>Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo consequat.</p></article></body></html>`;
{
  const { result, meta } = await book([article('<a href="#part">jump</a> <a href="other.html">other</a> <a href="https://example.com/x">ext</a>')], { readable: true });
  const body = meta[0].bodyXhtml;
  check(!body.includes("htmltoepubconverter.com"), "uploaded file's relative links do not point at the converter site");
  check(body.includes('href="#part"') && body.includes('href="https://example.com/x"'), "in-page and external links survive Readability");
  check((await linkProblems(result.data)).length === 0, "Readability output links all resolve");
}
{
  const { meta } = await book([{ html: article('<a href="#part">jump</a> <a href="other.html">other</a>'), sourceUrl: "https://example.com/docs/page.html" }], { readable: true });
  const body = meta[0].bodyXhtml;
  check(body.includes('href="#part"'), "fetched page: in-page link stays inside the book");
  check(body.includes('href="https://example.com/docs/other.html"'), "fetched page: relative link points at the original site");
}

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("\nAll fix checks passed");
