#!/usr/bin/env node
/**
 * Tests for TXT to EPUB (js/txt-convert.js): encoding detection, chapter and
 * paragraph splitting, escaping, long files, and the EPUB that comes out.
 * Fixtures are original text written by tests/make-txt-fixtures.py.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import JSZip from "jszip";
import {
  decodeTxt,
  guessDoubleByte,
  normalizeText,
  guessLanguage,
  findBookInfo,
  classifyHeading,
  detectLayout,
  splitChapters,
  toEpubChapters,
  txtBookStyles,
  MAX_CHAPTER_CHARS,
} from "../js/txt-convert.js";
import { buildEpub } from "../js/epub-builder.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(HERE, "fixtures", "txt");
const fixture = (name) => new Uint8Array(fs.readFileSync(path.join(FIXTURES, name)));

let failures = 0;
function check(condition, message) {
  if (condition) console.log("OK:", message);
  else {
    failures += 1;
    console.error("FAIL:", message);
  }
}

// --- Encodings ---------------------------------------------------------------

const ENCODINGS = {
  "zh-hans-utf8.txt": ["utf-8", "清晨的码头"],
  "zh-hans-utf8-bom.txt": ["utf-8", "清晨的码头"],
  "zh-hans-utf16le-bom.txt": ["utf-16le", "清晨的码头"],
  "zh-hans-gbk-crlf.txt": ["gb18030", "清晨的码头"],
  "zh-hant-big5.txt": ["big5", "清晨的碼頭"],
  "zh-hant-gbk.txt": ["gb18030", "清晨的碼頭"],
  "ja-shift-jis.txt": ["shift_jis", "朝の港"],
  "ja-euc-jp.txt": ["euc-jp", "朝の港"],
  "ko-euc-kr.txt": ["euc-kr", "등대지기"],
  "en-wrapped.txt": ["utf-8", "LIGHTHOUSE"],
  "fr-latin1.txt": ["windows-1252", "L'élève arriva"],
  "en-cp1252-quotes.txt": ["windows-1252", "said “goodnight” — and"],
  "ru-cp1251.txt": ["windows-1251", "Старый маяк стоял"],
};
// The browser language must not change what a CJK file decodes as.
const HINTS = ["en-US", "zh-CN", "zh-TW", "ja", "ko", "fr"];
for (const [name, [expected, snippet]] of Object.entries(ENCODINGS)) {
  const bytes = fixture(name);
  const results = HINTS.map((hint) => decodeTxt(bytes, { languageHint: hint }));
  check(results.every((r) => r.encoding === expected), `${name}: detected as ${expected} in every browser language (${[...new Set(results.map((r) => r.encoding))].join(", ")})`);
  check(results.every((r) => r.text.includes(snippet) && !r.text.includes("\uFFFD")), `${name}: text decodes cleanly`);
}
{
  const cyrillic = new Uint8Array([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2, 0x20, 0xec, 0xe8, 0xf0, 0x21, 0x0a]);
  check(decodeTxt(cyrillic, { languageHint: "ru" }).text.startsWith("Привет мир"), "single-byte text follows the browser language (Russian: windows-1251)");
  check(decodeTxt(fixture("zh-hant-big5.txt"), { encoding: "gb18030" }).encoding === "gb18030", "a chosen encoding overrides detection");
  const le = new Uint8Array(Buffer.from("Chapter 1\nHello there, this is UTF-16 text without a byte order mark.\n", "utf16le"));
  check(decodeTxt(le).encoding === "utf-16le" && decodeTxt(le).text.startsWith("Chapter 1"), "UTF-16LE without a byte order mark is detected");
  const be = new Uint8Array(le.length);
  for (let i = 0; i < le.length; i += 2) [be[i], be[i + 1]] = [le[i + 1], le[i]];
  check(decodeTxt(be).encoding === "utf-16be", "UTF-16BE without a byte order mark is detected");
  const utf8 = fixture("zh-hans-utf8.txt");
  const cut = utf8.subarray(0, utf8.length - 2); // ends in the middle of a character
  check(decodeTxt(cut).encoding === "utf-8", "UTF-8 cut in the middle of a character stays UTF-8");
  check(decodeTxt(new Uint8Array(0)).text === "", "an empty file decodes to empty text");
  check(guessDoubleByte(new TextEncoder().encode("plain ASCII text only")) === "", "ASCII text is not double-byte");
}

// --- Text, language, book info ----------------------------------------------------

check(guessLanguage("Der Hund ist nicht in dem Haus, und die Katze schläft auf dem Sofa.") === "de", "German text guessed as de");
check(guessLanguage("El perro no está en la casa y los niños juegan del jardín, pero muy tarde.") === "es", "Spanish text guessed as es");
check(guessLanguage("Привет, как дела? Это текст на русском языке.") === "ru", "Cyrillic text guessed as ru");
check(guessLanguage("Hello there.") === "en", "short Latin text defaults to en");
check(normalizeText("\uFEFFa\r\nb\rc") === "a\nb\nc", "byte order mark removed and line breaks normalized");
const LANGUAGES = {
  "zh-hans-utf8.txt": "zh-Hans",
  "zh-hant-big5.txt": "zh-Hant",
  "ja-shift-jis.txt": "ja",
  "ko-euc-kr.txt": "ko",
  "ru-cp1251.txt": "ru",
  "en-wrapped.txt": "en",
  "fr-latin1.txt": "fr",
};
for (const [name, lang] of Object.entries(LANGUAGES)) {
  check(guessLanguage(decodeTxt(fixture(name)).text) === lang, `${name}: language guessed as ${lang}`);
}
{
  const zh = findBookInfo(decodeTxt(fixture("zh-hans-utf8.txt")).text);
  check(zh.title === "星河旅人" && zh.author === "林远", "title from 《》 and author from 作者：");
  const en = findBookInfo(decodeTxt(fixture("en-wrapped.txt")).text);
  check(en.author === "A. Example" && en.title === "The Lighthouse Keeper's Notebook", "title and author from a title line followed by 'by Name'");
  const lines = ["A Quiet Book", "", "Some opening words.", "More words.", "And more.", "Then the line:", "by the sea."];
  check(findBookInfo(lines.join("\n")).author === "", "'by the sea.' further down is not an author");
  check(findBookInfo("Title\nby lowercase words here").author === "", "'by' followed by lowercase words is not an author");
}

// --- Headings -------------------------------------------------------------------

const HEADINGS = [
  ["第一章 出发", "chapter"],
  ["第一章", "chapter"],
  ["第１２章　灯塔", "chapter"],
  ["第一百二十三章 归来", "chapter"],
  ["第三回 夜读", "chapter"],
  ["第一卷 星河", "part"],
  ["序章", "special"],
  ["番外 灯塔守望者", "special"],
  ["第一章　旅立ち", "chapter"],
  ["제1장 도착", "chapter"],
  ["Chapter 1", "chapter"],
  ["CHAPTER I.", "chapter"],
  ["Chapter XIV: The Storm", "chapter"],
  ["Chapter Twenty-One", "chapter"],
  ["Chapter 3 — Home", "chapter"],
  ["Chapter 3 The Storm", "chapter"],
  ["Chapter 1 Down the Rabbit-Hole", "chapter"],
  ["Chapter 3: the storm", "chapter"],
  ["PART ONE THE BEGINNING", "part"],
  ["Глава 1", "chapter"],
  ["Глава IV. Утро", "chapter"],
  ["Часть 2", "part"],
  ["第五章中毒", "chapter"],
  ["第八章对决", "chapter"],
  ["第三章后山", "chapter"],
  ["第六章在路上", "chapter"],
  ["Part One", "part"],
  ["BOOK II", "part"],
  ["Prologue", "special"],
  ["Epilogue: After the Storm", "special"],
];
for (const [line, kind] of HEADINGS) check(classifyHeading(line) === kind, `heading: ${JSON.stringify(line)} → ${kind}`);
const NOT_HEADINGS = [
  "第一章的故事其实发生在很多年以前。",
  "第一章的内容",
  "第二章是全书最长的一章",
  "第三章了结了这段往事",
  "第一章的故事其实发生在很多年以前，那时候码头上还没有电灯，人们只能依靠灯塔的光来辨认方向。",
  "Chapter 3 was the hardest.",
  "Chapter 2 of the old manual says so,",
  "Part did not matter",
  "Book mild and grey",
  "Part of the problem was the wind.",
  "Volume control is on the left.",
  "Глава 1 была самой длинной.",
  "Introduction to the island was brief and cold.",
  "序列号",
  "",
];
for (const line of NOT_HEADINGS) check(classifyHeading(line) === null, `not a heading: ${JSON.stringify(line)}`);

// --- Layout and chapters ------------------------------------------------------------

const titles = (r) => r.chapters.map((c) => c.title);
{
  const r = splitChapters(decodeTxt(fixture("zh-hans-utf8.txt")).text, { fallbackTitle: "星河旅人" });
  check(r.layout === "line", "Chinese web-novel text: one paragraph per line");
  check(JSON.stringify(titles(r)) === JSON.stringify(["星河旅人", "第一章 出发", "第二章 海上的灯塔", "第三章 归途", "番外 灯塔守望者"]), "Chinese chapters split at headings; full-width space normalized");
  check(r.chapters[0].paragraphs.includes("第一章 出发") && r.chapters[0].paragraphs.includes("目录"), "contents list stays as text in the opening section");
  check(r.chapters[1].paragraphs.some((p) => p.startsWith("第一章的故事")), "prose starting with 第一章 stays in its chapter");
  check(r.chapters[1].paragraphs.every((p) => !/^[\s\u3000]/.test(p)), "leading full-width indent removed from paragraphs");
  const gbk = splitChapters(decodeTxt(fixture("zh-hans-gbk-crlf.txt")).text, { fallbackTitle: "星河旅人" });
  check(JSON.stringify(gbk.chapters) === JSON.stringify(r.chapters), "GBK with CRLF gives the same chapters as UTF-8");
  const one = splitChapters(decodeTxt(fixture("zh-hans-utf8.txt")).text, { split: false, fallbackTitle: "书" });
  check(one.chapters.length === 1 && one.chapters[0].title === "书" && one.chapters[0].paragraphs.includes("第二章 海上的灯塔"), "splitting can be turned off");
}
{
  const r = splitChapters(decodeTxt(fixture("en-wrapped.txt")).text, { fallbackTitle: "Notebook" });
  check(r.layout === "wrapped", "hard-wrapped English is detected");
  check(JSON.stringify(titles(r)) === JSON.stringify(["Notebook", "CHAPTER I. The Arrival", "CHAPTER II. The Long Night"]), "two-line headings join; contents list is not split");
  check(r.chapters[1].paragraphs.length === 2 && r.chapters[1].paragraphs[1].includes("as described in Chapter 2 of the old manual"), "wrapped lines join into paragraphs; 'Chapter 2 of…' mid-paragraph is not a heading");
  check(r.chapters[1].paragraphs.every((p) => !p.includes("  ")), "joined lines have single spaces");
}
{
  const r = splitChapters(decodeTxt(fixture("fr-latin1.txt")).text, { fallbackTitle: "Carnet" });
  check(r.chapters.length === 1 && r.chapters[0].title === "Carnet" && r.headings === 0, "text with no headings is one chapter named after the book");
}
{
  const lines = (s) => s.split("\n");
  const perLine = "The ship left at dawn.\n\nNobody waved from the pier.\n\nThe sea was calm and grey.\n\nBy noon the coast was gone.\n\nShe wrote it all down.\n";
  check(detectLayout(lines(perLine)) === "line", "one paragraph per line with blank lines between: line layout");
  const dialogue = [
    "\"Are you coming?\" she asked, and he looked up from the rope he",
    "had been coiling for an hour. \"Not yet,\" he said. The tide was",
    "turning and the gulls had gone quiet over the harbour wall.",
    "",
    "\"Then I will go alone,\" she said. \"Someone has to light the",
    "lamp tonight.\" He watched her walk to the end of the pier and",
    "climb down into the little boat without looking back at him.",
    "",
    "The boat moved off slowly. He stood there until it was only a",
    "dot on the water, and then he went inside and lit the stove.",
  ].join("\n");
  check(detectLayout(lines(dialogue)) === "wrapped", "wrapped dialogue with quote marks mid-paragraph: wrapped layout");
  const zhBlank = "　　清晨的码头还没有完全醒来。\n\n　　阿远把背包放在脚边。\n\n　　老船长笑了笑，没有回答。\n\n　　船离岸以后，海面变得开阔起来。\n\n　　远处有一座白色的灯塔。\n";
  check(detectLayout(lines(zhBlank)) === "line", "Chinese with a blank line after every paragraph: line layout");
  const noBlank = dialogue.replace(/\n\n/g, "\n");
  const r = splitChapters(noBlank);
  check(r.layout === "line" && r.chapters[0].paragraphs.length === 8, "wrapped text with no blank lines keeps each line (no way to find paragraphs)");
}
{
  const text = "第一卷 起航\n第一章 出发\n正文一。\n第二章 海上\n正文二。\n第二卷 归来\n第三章 回家\n正文三。\n";
  const r = splitChapters(text, { fallbackTitle: "书" });
  check(JSON.stringify(r.chapters.map((c) => c.kind)) === JSON.stringify(["part", "chapter", "chapter", "part", "chapter"]), "volume headings become their own entries");
  const epubChapters = toEpubChapters(r.chapters);
  check(JSON.stringify(epubChapters.map((c) => c.tocLevel)) === JSON.stringify([1, 2, 2, 1, 2]), "chapters sit under their volume in the table of contents");
}
{
  const r = splitChapters("第一卷 起航\n楔子\n开头。\n第一章 出发\n正文一。\n第二章 海上\n正文二。\n后记\n写在最后。\n", { fallbackTitle: "书" });
  const levels = toEpubChapters(r.chapters).map((c) => `${c.title}:${c.tocLevel}`);
  check(JSON.stringify(levels) === JSON.stringify(["第一卷 起航:1", "楔子:2", "第一章 出发:2", "第二章 海上:2", "后记:1"]), `a prologue inside a volume nests; an afterword at the end does not (${levels.join(", ")})`);
}
{
  const r = splitChapters(decodeTxt(fixture("ru-cp1251.txt")).text, { fallbackTitle: "Записки" });
  check(JSON.stringify(titles(r)) === JSON.stringify(["Записки", "Глава 1", "Глава 2"]), "Russian chapters split at Глава headings");
}
check(splitChapters("").chapters[0].paragraphs.length === 0, "empty text gives no paragraphs");
check(txtBookStyles("zh-Hans").includes("text-indent: 2em") && txtBookStyles("ja").includes("text-indent") && txtBookStyles("en") === "", "first-line indent only for Chinese, Japanese and Korean books");

// --- EPUB output ------------------------------------------------------------------

/** Every XHTML/OPF file must parse as XML; TOC links must point at files and ids that exist. */
async function epubProblems(data) {
  const zip = await JSZip.loadAsync(data);
  const problems = [];
  const docs = {};
  const { DOMParser } = new JSDOM("").window;
  for (const name of Object.keys(zip.files)) {
    if (!/\.(xhtml|opf|xml|ncx)$/.test(name)) continue;
    const xml = await zip.files[name].async("string");
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    if (doc.getElementsByTagName("parsererror").length) problems.push(`${name}: not well-formed`);
    docs[name] = { xml, doc };
  }
  const nav = docs["OEBPS/nav.xhtml"];
  for (const a of nav ? nav.doc.querySelectorAll("nav[epub\\:type='toc'] a, a") : []) {
    const [file, id] = a.getAttribute("href").split("#");
    const target = docs["OEBPS/" + file];
    if (!target) problems.push(`TOC link to missing file ${file}`);
    else if (id && !target.xml.includes(`id="${id}"`)) problems.push(`TOC link to missing id ${file}#${id}`);
  }
  return { problems, zip, docs };
}

{
  const text = decodeTxt(fixture("zh-hans-gbk-crlf.txt")).text;
  const info = findBookInfo(text);
  const r = splitChapters(text, { fallbackTitle: info.title });
  const { data } = await buildEpub({
    title: info.title,
    author: info.author,
    language: "zh-Hans",
    chapters: toEpubChapters(r.chapters),
    generateCover: true,
    extraStyles: txtBookStyles("zh-Hans"),
    tocTitle: "目录",
    JSZip,
  });
  const { problems, docs } = await epubProblems(data);
  check(problems.length === 0, `Chinese EPUB is well-formed and its links resolve${problems.length ? ": " + problems.join("; ") : ""}`);
  check(docs["OEBPS/nav.xhtml"].xml.includes("<h1>目录</h1>"), "Chinese table of contents is titled 目录");
  check(docs["OEBPS/chapter-002.xhtml"].xml.includes('<h1 id="chapter-title">第一章 出发</h1>'), "chapter heading becomes the H1");
  check(docs["OEBPS/content.opf"].xml.includes("<dc:creator>林远</dc:creator>"), "author written to the book metadata");
}
{
  const nasty = "Chapter 1: Fish & Chips <b>\n\nTom & Jerry said 1 < 2 and 3 > 2. \u0001Bell\u0007 here.\n\nChapter 2: \"Quotes\" & 'apostrophes'\n\nThe end & more.\n";
  const r = splitChapters(nasty, { fallbackTitle: "Fish & Chips <Book>" });
  const { data } = await buildEpub({
    title: "Fish & Chips <Book>\u0002",
    author: "A & B <c>",
    language: "en",
    chapters: toEpubChapters(r.chapters),
    JSZip,
  });
  const { problems, docs } = await epubProblems(data);
  check(problems.length === 0, `special characters in text, titles and author are escaped${problems.length ? ": " + problems.join("; ") : ""}`);
  const ch1 = docs["OEBPS/chapter-001.xhtml"].xml;
  check(ch1.includes("Tom &amp; Jerry said 1 &lt; 2") && !ch1.includes("\u0001"), "text escaped and control characters dropped");
  check(docs["OEBPS/content.opf"].xml.includes("A &amp; B &lt;c&gt;"), "author escaped in the metadata");
}
{
  // A whole book with no headings continues across files with one TOC entry.
  const para = "这是一段没有章节标题的长文本，用来测试很长的文件会不会被拆成多个文件。";
  const text = Array.from({ length: 12000 }, (_, i) => `${para}${i}`).join("\n");
  const r = splitChapters(text, { fallbackTitle: "长文" });
  const parts = toEpubChapters(r.chapters);
  check(r.chapters.length === 1 && parts.length > 3, `long text with no headings is split into ${parts.length} files`);
  check(parts.every((p) => p.bodyXhtml.length < MAX_CHAPTER_CHARS * 1.5) && parts.slice(1).every((p) => p.toc === false), "continuation files have no TOC entries");
  const total = parts.reduce((n, p) => n + (p.bodyXhtml.match(/<p>/g) || []).length, 0);
  check(total === 12000, "no paragraph lost when a long chapter is split");
  const { data } = await buildEpub({ title: "长文", language: "zh-Hans", chapters: parts, JSZip });
  const { problems, docs } = await epubProblems(data);
  const tocLinks = docs["OEBPS/nav.xhtml"].doc.querySelectorAll("nav#toc a").length;
  check(problems.length === 0 && tocLinks === 1, `split book is well-formed with one TOC entry (${tocLinks})`);
}
{
  // Many chapters: unique file names and manifest ids past 999.
  const text = Array.from({ length: 1205 }, (_, i) => `第${i + 1}章 标题${i + 1}\n正文第${i + 1}段。`).join("\n");
  const r = splitChapters(text, { fallbackTitle: "多章" });
  check(r.chapters.length === 1205, "1,205 numbered chapters found");
  const { data } = await buildEpub({ title: "多章", language: "zh-Hans", chapters: toEpubChapters(r.chapters), JSZip });
  const { problems, zip, docs } = await epubProblems(data);
  const files = Object.keys(zip.files).filter((n) => /chapter-\d+\.xhtml$/.test(n));
  const ids = [...docs["OEBPS/content.opf"].xml.matchAll(/<item id="([^"]+)"/g)].map((m) => m[1]);
  check(files.length === 1205 && files.includes("OEBPS/chapter-1205.xhtml"), "1,205 chapter files with unique names");
  check(new Set(ids).size === ids.length && problems.length === 0, "manifest ids unique and links resolve");
}
{
  // Speed on a large novel: about 20 MB of UTF-8 text with 1,600 chapters.
  const line = "　　夜色渐深，海面上只剩下灯塔的光，一圈一圈地扫过黑色的水面，像是在寻找什么。\n";
  const chapterText = line.repeat(110);
  const parts = [];
  for (let i = 1; i <= 1600; i++) parts.push(`第${i}章 夜航${i}\n${chapterText}`);
  const bytes = new TextEncoder().encode(parts.join(""));
  const start = performance.now();
  const decoded = decodeTxt(bytes);
  const r = splitChapters(decoded.text, { fallbackTitle: "长篇" });
  const epubChapters = toEpubChapters(r.chapters);
  const ms = performance.now() - start;
  check(r.chapters.length === 1600 && epubChapters.length === 1600, `${(bytes.length / 1e6).toFixed(1)} MB novel: 1,600 chapters`);
  check(ms < 8000, `decoded and split in ${Math.round(ms)} ms`);
}

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("\nAll TXT checks passed");
