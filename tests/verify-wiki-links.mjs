import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { JSDOM } from "jsdom";
import JSZip from "jszip";
import path from "node:path";
import { htmlToChapter } from "../js/extract.js";
import { buildEpub } from "../js/epub-builder.js";
import { rewriteHref, inferDocumentBase } from "../js/xhtml.js";
import { spawnSync } from "node:child_process";

const require = createRequire(import.meta.url);
const Readability = require("../vendor/Readability.cjs");

function parseHTML(html, url) {
  const dom = new JSDOM(html, { url: url || "https://placeholder.invalid/" });
  return dom.window.document;
}

// unit checks
const cases = [
  ["#cite", "https://en.wikipedia.org/wiki/", "#cite"],
  ["https://example.com/a", "", "https://example.com/a"],
  ["javascript:alert(1)", "https://ex.com/", null],
  ["./Manuscript", "https://en.wikipedia.org/wiki/", "https://en.wikipedia.org/wiki/Manuscript"],
  ["//en.wikipedia.org/wiki/Foo", "", "https://en.wikipedia.org/wiki/Foo"],
  ["mailto:a@b.com", "", "mailto:a@b.com"],
  ["./Missing", "", null],
  ["mw-data:TemplateStyles:x", "https://en.wikipedia.org/wiki/", null],
];
let failed = 0;
for (const [href, base, expected] of cases) {
  const got = rewriteHref(href, base);
  if (got !== expected) {
    console.error("FAIL rewriteHref", href, base, "got", got, "expected", expected);
    failed++;
  } else console.log("OK rewriteHref", href, "→", got);
}

const html = await readFile("/tmp/epub-live-fixtures/illuminated/Illuminated-manuscript.html", "utf8");
const doc = parseHTML(html);
const base = inferDocumentBase(doc, "");
console.log("inferred base:", base);
if (!base.includes("wikipedia.org")) {
  console.error("FAIL infer base");
  failed++;
} else console.log("OK inferred Wikipedia base");

const chapter = await htmlToChapter(html, {
  parseHTML,
  extractReadable: true,
  Readability,
  titleHint: "Illuminated manuscript",
  resolveImage: async () => null, // skip packing images for this link check
  maxImages: 80,
});
const rel = chapter.bodyXhtml.match(/\bhref="(?!https?:|mailto:|#)[^"]+"/g) || [];
console.log("remaining non-absolute hrefs:", rel.length, rel.slice(0, 5));
if (rel.length) { console.error("FAIL leftover relative hrefs"); failed++; }
else console.log("OK no leftover relative hrefs");
const abs = chapter.bodyXhtml.match(/href="https:\/\/en\.wikipedia\.org\/wiki\/[^"]+"/g) || [];
console.log("absolute wiki links:", abs.length);
if (abs.length < 20) { console.error("FAIL too few absolute wiki links"); failed++; }
else console.log("OK absolute wiki links present");

const result = await buildEpub({
  title: chapter.title,
  author: "Wikipedia contributors",
  language: "en",
  chapters: [{ title: chapter.title, bodyXhtml: chapter.bodyXhtml, headings: chapter.headings }],
  images: [],
  generateCover: true,
  JSZip,
  outputType: "nodebuffer",
});
const out = "/tmp/wiki-link-fix.epub";
await writeFile(out, result.data);
const jar = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "tools", "epubcheck-5.4.0", "epubcheck.jar");
const java = spawnSync("java", ["-jar", jar, out], { encoding: "utf8" });
const output = `${java.stdout||""}${java.stderr||""}`;
const sum = output.match(/Messages:.*/);
console.log(sum ? sum[0] : output.slice(-400));
if (java.status !== 0) { console.error("FAIL epubcheck"); failed++; }
else console.log("OK epubcheck");

// multi-chapter titles without titleHint
const chs = [];
for (const file of [
  "/tmp/epub-live-fixtures/chapters/01-why-offline.html",
  "/tmp/epub-live-fixtures/chapters/02-how-epub-is-built.html",
  "/tmp/epub-live-fixtures/chapters/03-reading-the-book.html",
]) {
  const h = await readFile(file, "utf8");
  const c = await htmlToChapter(h, { parseHTML, extractReadable: false, titleHint: "" });
  console.log("chapter title:", c.title);
  chs.push(c);
}
if (
  chs[0].title.includes("Why People Read Offline") || chs[0].title.includes("Why People")
) {
  // title from <title> is "Chapter One: Why People Read Offline"
  console.log("OK ch1 title", chs[0].title);
} else { console.error("FAIL ch1", chs[0].title); failed++; }
if (/How an EPUB Is Built/i.test(chs[1].title)) console.log("OK ch2 title", chs[1].title);
else { console.error("FAIL ch2", chs[1].title); failed++; }
if (/Reading the Finished Book/i.test(chs[2].title)) console.log("OK ch3 title", chs[2].title);
else { console.error("FAIL ch3", chs[2].title); failed++; }

process.exitCode = failed ? 1 : 0;
console.log(failed ? `${failed} failed` : "all link/toc unit checks passed");
