/**
 * Plain text (.txt) to EPUB chapters: decoding, chapter detection and
 * paragraphs. Pure functions with no DOM, shared by the TXT page and the
 * Node tests.
 */
import { escapeXmlText } from "./xhtml.js";
import { fallbackEncodingForLanguage } from "./extract.js";

/** Choices for the "Text encoding" menu; each value is a TextDecoder label. */
export const TXT_ENCODINGS = [
  "auto",
  "utf-8",
  "gb18030",
  "big5",
  "shift_jis",
  "euc-kr",
  "euc-jp",
  "utf-16le",
  "utf-16be",
  "windows-1252",
  "windows-1251",
];

const DOUBLE_BYTE = new Set(["gb18030", "gbk", "big5", "shift_jis", "euc-kr", "euc-jp"]);

/**
 * Byte statistics for telling legacy double-byte encodings apart. Bytes of
 * 0x81 and above are read as (lead, trail) pairs; each figure is a share of
 * the pairs. Measured on about 400 KB of real text in each encoding:
 *
 *                     run  trailLow lowLead sjisLead hiLead eucKana
 *   GBK (Simplified)  .92    .00      .00     .00     .39     .00
 *   GBK (Traditional) .92    .19      .13     .18     .39     .00
 *   Big5              .92    .44      .00     .00     .00     .18
 *   Shift_JIS         .93    .47     1.00    1.00     .00     .00
 *   EUC-JP            .93    .00      .00     .00     .05     .68
 *   EUC-KR            .66    .00      .00     .00     .00     .00
 *
 *  - run: pair followed directly by another pair. CJK prose is nearly all
 *    double-byte characters in a row; Latin-1 accents stand alone.
 *  - trailLow: trail byte below 0xA1. Big5 and Shift_JIS use 0x40-0xA0;
 *    GB2312, EUC-KR and EUC-JP never do.
 *  - lowLead: lead 0xA0 or below: GBK's extension area, which holds most
 *    Traditional characters (and every Shift_JIS lead up to 0x9F).
 *  - sjisLead: lead in 0x81-0x9F or 0xE0-0xEF (every Shift_JIS character).
 *  - hiLead: lead 0xC9-0xFE. GB2312 hanzi run to 0xF7; EUC-KR Hangul stop at 0xC8.
 *  - eucKana: lead 0xA4 or 0xA5 (hiragana and katakana rows in EUC-JP).
 *  - badTrail: "trail" below 0x40 (a space, a comma), which no double-byte
 *    encoding allows: single-byte text such as Cyrillic in Windows-1251.
 */
export function doubleByteStats(bytes, limit = 1 << 20) {
  const n = Math.min(bytes.length, limit);
  let pairs = 0;
  let run = 0;
  let trailLow = 0;
  let lowLead = 0;
  let sjisLead = 0;
  let hiLead = 0;
  let eucKana = 0;
  let badTrail = 0;
  for (let i = 0; i < n; ) {
    const lead = bytes[i];
    if (lead >= 0x81 && i + 1 < n) {
      const trail = bytes[i + 1];
      pairs += 1;
      if (trail < 0xa1) trailLow += 1;
      if (trail < 0x40) badTrail += 1;
      if (lead <= 0xa0) lowLead += 1;
      if (lead <= 0x9f || (lead >= 0xe0 && lead <= 0xef)) sjisLead += 1;
      if (lead >= 0xc9 && lead <= 0xfe) hiLead += 1;
      if (lead === 0xa4 || lead === 0xa5) eucKana += 1;
      if (i + 2 < n && bytes[i + 2] >= 0x81) run += 1;
      i += 2;
    } else {
      i += 1;
    }
  }
  const share = (x) => (pairs ? x / pairs : 0);
  return {
    pairs,
    run: share(run),
    trailLow: share(trailLow),
    lowLead: share(lowLead),
    sjisLead: share(sjisLead),
    hiLead: share(hiLead),
    eucKana: share(eucKana),
    badTrail: share(badTrail),
  };
}

/** The likeliest legacy double-byte encoding for bytes, or "" for single-byte text. */
export function guessDoubleByte(bytes) {
  const s = doubleByteStats(bytes);
  if (s.pairs < 8 || s.run < 0.5 || s.badTrail > 0.03) return "";
  if (s.sjisLead >= 0.5) return "shift_jis";
  if (s.trailLow < 0.1 && s.lowLead < 0.05) {
    // Both bytes 0xA1 and above: GB2312, EUC-KR or EUC-JP.
    if (s.eucKana >= 0.2) return "euc-jp";
    return s.hiLead < 0.08 ? "euc-kr" : "gb18030";
  }
  if (s.trailLow >= 0.3 && s.lowLead < 0.05) return "big5";
  return "gb18030";
}

function strictDecode(bytes, encoding) {
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** UTF-16 without a byte order mark, from the zero bytes of ASCII-heavy text. */
function utf16WithoutBom(bytes) {
  const n = Math.min(bytes.length - (bytes.length % 2), 4096);
  if (n < 16) return "";
  let evenZero = 0;
  let oddZero = 0;
  for (let i = 0; i < n; i += 2) {
    if (bytes[i] === 0) evenZero += 1;
    if (bytes[i + 1] === 0) oddZero += 1;
  }
  const half = n / 2;
  if (oddZero > half * 0.4 && evenZero < half * 0.05) return "utf-16le";
  if (evenZero > half * 0.4 && oddZero < half * 0.05) return "utf-16be";
  return "";
}

/**
 * Decode a .txt file. With encoding "auto": byte order mark, UTF-16 without
 * a mark, valid (or nearly valid) UTF-8, then a legacy guess. A clean strict
 * decode does not prove the encoding (GBK text also decodes as Big5 and
 * EUC-KR; Big5 and Shift_JIS text also decode as GB18030), so the legacy
 * guess comes from byte statistics (guessDoubleByte), then a strict decode
 * to confirm. The browser language only picks the single-byte code page.
 *
 * @param {Uint8Array|ArrayBuffer} input
 * @param {{encoding?: string, languageHint?: string}} [options]
 * @returns {{text: string, encoding: string}}
 */
export function decodeTxt(input, options = {}) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const choice = String(options.encoding || "auto").toLowerCase();
  const decodeWith = (label) => {
    const decoder = new TextDecoder(label);
    return { text: decoder.decode(bytes), encoding: decoder.encoding };
  };
  if (choice !== "auto") return decodeWith(choice);

  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return decodeWith("utf-8");
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return decodeWith("utf-16le");
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return decodeWith("utf-16be");
  const utf16 = utf16WithoutBom(bytes);
  if (utf16) return decodeWith(utf16);

  const utf8 = strictDecode(bytes, "utf-8");
  if (utf8 !== null) return { text: utf8, encoding: "utf-8" };
  // Nearly valid UTF-8 (a file cut in the middle of a character): keep UTF-8.
  const lossy = new TextDecoder("utf-8").decode(bytes);
  let bad = 0;
  let good = 0;
  for (const ch of lossy) {
    if (ch === "\uFFFD") bad += 1;
    else if (ch.codePointAt(0) > 0x7f) good += 1;
  }
  if (good > 0 && good >= bad * 10) return { text: lossy, encoding: "utf-8" };

  const first = guessDoubleByte(bytes);
  if (first) {
    for (const label of new Set([first, "gb18030", "big5", "shift_jis", "euc-kr", "euc-jp"])) {
      const text = strictDecode(bytes, label);
      if (text !== null) return { text, encoding: new TextDecoder(label).encoding };
    }
    // A few damaged bytes: keep the best guess and let the reader see the result.
    return decodeWith(first);
  }
  // Single-byte text: a code page for the reader's language (Greek, Turkish…),
  // else Windows-1251 when nearly all letters are above 0xC0 (Cyrillic), else
  // Windows-1252 (Western European).
  const hinted = fallbackEncodingForLanguage(options.languageHint);
  if (!DOUBLE_BYTE.has(hinted) && hinted !== "windows-1252") return decodeWith(hinted);
  return decodeWith(mostlyHighLetters(bytes) ? "windows-1251" : "windows-1252");
}

function mostlyHighLetters(bytes) {
  let ascii = 0;
  let high = 0;
  for (let i = 0, n = Math.min(bytes.length, 1 << 16); i < n; i++) {
    const b = bytes[i];
    if (b >= 0xc0) high += 1;
    else if ((b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a)) ascii += 1;
  }
  return high >= 20 && high > (high + ascii) * 0.6;
}

/** Line breaks to \n, without a leading byte order mark character. */
export function normalizeText(text) {
  return String(text || "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

// Characters that differ between Simplified and Traditional Chinese.
const SIMPLIFIED_ONLY = /[这们个说会来时为与国过还开关门长东车马见话认让体点书没发经现动对]/gu;
const TRADITIONAL_ONLY = /[這們個說會來時為與國過還開關門長東車馬見話認讓體點書沒發經現動對]/gu;

/** A language tag for the book from the script of its text, or "" if unclear. */
export function guessLanguage(text) {
  const sample = String(text || "").slice(0, 20000);
  const count = (re) => (sample.match(re) || []).length;
  const han = count(/\p{Script=Han}/gu);
  const kana = count(/[\p{Script=Hiragana}\p{Script=Katakana}]/gu);
  const hangul = count(/\p{Script=Hangul}/gu);
  const latin = count(/\p{Script=Latin}/gu);
  const cyrillic = count(/\p{Script=Cyrillic}/gu);
  const total = han + kana + hangul + latin + cyrillic;
  if (!total) return "";
  if (kana >= Math.max(5, total * 0.05)) return "ja";
  if (hangul >= total * 0.3) return "ko";
  if (han >= total * 0.3) return count(TRADITIONAL_ONLY) > count(SIMPLIFIED_ONLY) ? "zh-Hant" : "zh-Hans";
  if (cyrillic >= total * 0.5) return "ru";
  if (latin < total * 0.5) return "";
  // Latin text: the language whose common short words appear most; English if unclear.
  const counts = {};
  for (const word of sample.toLowerCase().match(/\p{L}+/gu) || []) {
    const lang = COMMON_WORDS.get(word);
    if (lang) counts[lang] = (counts[lang] || 0) + 1;
  }
  const [best, n] = Object.entries(counts).sort((x, y) => y[1] - x[1])[0] || ["en", 0];
  return n >= 3 && n >= (counts.en || 0) * 1.5 ? best : "en";
}

// Short words that are frequent in one language and rare in the others.
const COMMON_WORDS = new Map(
  Object.entries({
    en: "the and of to was he she it that with his her you not but",
    fr: "le les et des une est elle dans pas sur avec du au qui",
    de: "der die das und ist nicht ein eine ich zu mit sich auf den dem",
    es: "el los las y del pero muy está",
    it: "che di per gli della sono anche questo",
    pt: "os uma não com mais pelo também",
  }).flatMap(([lang, list]) => list.split(" ").map((word) => [word, lang])),
);

/** "THE LIGHTHOUSE KEEPER'S NOTEBOOK" → "The Lighthouse Keeper's Notebook"; other text unchanged. */
function titleCase(s) {
  if (/\p{Ll}/u.test(s) || !/\p{Lu}/u.test(s)) return s;
  return s.toLowerCase().replace(/(^|[\s\-—(“"])(\p{Ll})/gu, (m, before, ch) => before + ch.toUpperCase());
}

/**
 * Title in 《》 on the first line, or a first line followed by "by Name"; an "Author:" / "作者：" line near the top,
 * or "by Name" within the first few lines.
 */
export function findBookInfo(text) {
  const lines = normalizeText(String(text || "").slice(0, 20000))
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 40);
  let title = "";
  let author = "";
  const t = (lines[0] || "").match(/^《([^》]{1,60})》/);
  if (t) title = t[1].trim();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = line.match(/^(?:作\s*者|著\s*者|author|written by)\s*[:：]\s*(\S.{0,59})$/i)
      || (i < 5 ? line.match(/^by\s+(\p{Lu}[\p{L}\p{M}.'’\- ]{0,57})$/u) : null);
    if (m) {
      author = m[1].trim();
      // "TITLE" then "by Name" on the next line: the first line is the title.
      if (!title && i === 1 && /^by\s/i.test(line) && lines[0].length <= 80) title = titleCase(lines[0]);
      break;
    }
  }
  return { title, author };
}

// --- Headings ----------------------------------------------------------------

const CN_NUM = "0-9０-９零〇一二两三四五六七八九十百千万壹贰叁肆伍陆柒捌玖拾佰仟兩萬";
// After 第…章 comes the end, a space, punctuation or the title, which may
// follow directly ("第五章中毒"). 的, 是 or 了 right after it means a sentence
// about the chapter ("第一章的故事…").
const CN_AFTER = "(?=$|[^的是了])";
const CN_CHAPTER = new RegExp(`^第\\s*[${CN_NUM}]{1,9}\\s*[章节節回话話幕]${CN_AFTER}`);
const CN_PART = new RegExp(`^第\\s*[${CN_NUM}]{1,9}\\s*[卷集部篇]${CN_AFTER}`);
const KO_CHAPTER = /^제\s*[0-9０-９]{1,4}\s*[장화](?=$|[\s:.\-—(])/;
const KO_PART = /^제\s*[0-9０-９]{1,4}\s*[권부](?=$|[\s:.\-—(])/;
const CN_SPECIAL = /^(?:序章|序幕|序言|序|楔子|引子|引言|前言|后记|後記|尾声|尾聲|终章|終章|番外|外传|外傳|プロローグ|エピローグ)(?=$|[\s:：、.．·_—\-（(【[])/;
const NUMBER_WORDS =
  "one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|last";
// A real Roman numeral (I to MMMCMXCIX), so "Part did…" or "Book mild…" is not one.
const ROMAN = "(?=[ivxlcdm])m{0,3}(?:cm|cd|d?c{0,3})(?:xc|xl|l?x{0,3})(?:ix|iv|v?i{0,3})";
const EN_NUMBER = `(?:\\d{1,4}|${ROMAN}|(?:${NUMBER_WORDS})(?:[-\\s](?:${NUMBER_WORDS}))?)`;
const EN_CHAPTER = new RegExp(`^(?:chapter|chap\\.)\\s+${EN_NUMBER}(?![a-z])`, "i");
const EN_PART = new RegExp(`^(?:part|book|volume|vol\\.)\\s+${EN_NUMBER}(?![a-z])`, "i");
// After the number: the end, or punctuation or a capital letter that starts a
// title ("Chapter 3 The Storm", "Chapter 3: the storm", "CHAPTER III. THE
// STORM"). A lowercase word right after it means a sentence ("Chapter 3 was
// the hardest."). Checked without the case-insensitive flag.
const titleAfter = (re, s) => {
  const m = s.match(re);
  return Boolean(m) && /^\s*(?:$|[^\s\p{Ll}])/u.test(s.slice(m[0].length));
};
// Russian: "Глава 1", "Глава IV", "Часть 2".
const RU_CHAPTER = new RegExp(`^глава\\s+(?:\\d{1,4}|${ROMAN})(?![\\p{L}\\d])`, "iu");
const RU_PART = new RegExp(`^часть\\s+(?:\\d{1,4}|${ROMAN})(?![\\p{L}\\d])`, "iu");
const EN_SPECIAL = /^(?:prologue|epilogue|preface|foreword|introduction|afterword|interlude|appendix)(?![a-z])/i;
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

const SENTENCE_END = /[.!?。！？…"'”’」』)）]$/;
const words = (s) => s.split(/\s+/).filter(Boolean).length;

/**
 * Whether one trimmed line is a chapter heading: "chapter" (第一章, 제1장, Chapter 1, Глава 1),
 * "part" (第一卷, Part One, Book II) or "special" (序章, Prologue), else null.
 * Long lines and lines that read like a sentence are prose, not headings.
 * Lengths count UTF-16 code units, which is close enough and fast.
 */
export function classifyHeading(line) {
  const s = String(line || "").trim();
  if (!s || s.length > 80) return null;
  const first = s.charCodeAt(0);
  // Every heading starts with 第, 제, a kana prologue word, or a Latin or Cyrillic letter.
  if (first < 0x41 || (first > 0x7a && first < 0x400) || (first > 0x4ff && first < 0x3000)) return null;
  if (CJK.test(s)) {
    if (s.length > 40 || /[。，；,;]$/.test(s)) return null;
    if (CN_PART.test(s) || KO_PART.test(s)) return "part";
    if (CN_CHAPTER.test(s) || KO_CHAPTER.test(s)) return "chapter";
    if (CN_SPECIAL.test(s)) return "special";
    // English heading words with a CJK title ("Chapter 1 出发") fall through.
  }
  if (/[,;]$/.test(s)) return null;
  if ((titleAfter(EN_PART, s) || titleAfter(RU_PART, s)) && words(s) <= 12) return "part";
  if ((titleAfter(EN_CHAPTER, s) || titleAfter(RU_CHAPTER, s)) && words(s) <= 12) return "chapter";
  if (EN_SPECIAL.test(s) && words(s) <= 6 && !(/[.!?]$/.test(s) && words(s) > 2)) return "special";
  return null;
}

// --- Paragraphs and chapters --------------------------------------------------------

/**
 * "wrapped" for hard-wrapped text (lines broken at a fixed width, blank lines
 * between paragraphs, like Project Gutenberg files), else "line" (each line
 * is a paragraph, like most Chinese web novels).
 */
export function detectLayout(lines) {
  let nonEmpty = 0;
  let blank = 0;
  let inBlock = 0;
  let inBlockEndsSentence = 0;
  for (let i = 0; i < lines.length; i++) {
    const s = lines[i].trim();
    if (!s) {
      blank += 1;
      continue;
    }
    // Headings never end a sentence and are not paragraphs; leave them out.
    if (classifyHeading(s)) continue;
    nonEmpty += 1;
    if (i + 1 < lines.length && lines[i + 1].trim()) {
      inBlock += 1;
      if (SENTENCE_END.test(s)) inBlockEndsSentence += 1;
    }
  }
  // Wrapped text: blank lines between paragraphs, most lines continue on the
  // next line, and those lines break mid-sentence. When each line is a
  // paragraph, nearly every line ends a sentence.
  if (nonEmpty < 4 || blank < nonEmpty * 0.05 || inBlock < nonEmpty * 0.4) return "line";
  return inBlockEndsSentence < inBlock * 0.4 ? "wrapped" : "line";
}

function joinWrapped(lines) {
  let out = "";
  for (const line of lines) {
    if (!out) out = line;
    else out += (CJK.test(out.slice(-1)) && CJK.test(line[0]) ? "" : " ") + line;
  }
  return out;
}

/**
 * Split text into chapters at headings.
 *
 * @param {string} text
 * @param {{split?: boolean, fallbackTitle?: string, layout?: "auto"|"line"|"wrapped"}} [options]
 * @returns {{layout: string, headings: number, chapters: Array<{title: string, kind: string, paragraphs: string[]}>}}
 */
export function splitChapters(text, options = {}) {
  const fallbackTitle = options.fallbackTitle || "Untitled";
  const lines = normalizeText(text).split("\n");
  const layout = options.layout === "line" || options.layout === "wrapped" ? options.layout : detectLayout(lines);

  // Units: one line each, or one block of consecutive lines for wrapped text.
  const units = [];
  if (layout === "wrapped") {
    let block = [];
    for (const raw of lines) {
      const s = raw.trim();
      if (s) block.push(s);
      else if (block.length) {
        units.push(block);
        block = [];
      }
    }
    if (block.length) units.push(block);
  } else {
    for (const raw of lines) {
      const s = raw.trim();
      if (s) units.push([s]);
    }
  }

  let wrapWidth = 0;
  if (layout === "wrapped") {
    const widths = units.flat().map((line) => line.length).sort((x, y) => x - y);
    wrapWidth = widths.length ? widths[Math.floor(widths.length * 0.8)] : 0;
  }
  const paragraphsOf = (unit) => {
    if (layout !== "wrapped" || unit.length === 1) return unit;
    // A block of short lines (a list, a verse, a contents page) keeps its lines.
    const wrapped = unit.slice(0, -1).every((line) => line.length >= wrapWidth * 0.6);
    return wrapped ? [joinWrapped(unit)] : unit;
  };

  // Items: headings and text, in order.
  const items = [];
  for (const unit of units) {
    const kind = classifyHeading(unit[0]);
    const isHeading = kind
      && (unit.length === 1
        || (layout === "wrapped" && unit.length === 2 && !classifyHeading(unit[1]) && unit[1].length <= 80));
    if (isHeading) items.push({ heading: true, kind, title: unit.join(" ").replace(/\s+/g, " ") });
    else items.push({ heading: false, paragraphs: paragraphsOf(unit) });
  }

  // A heading followed directly by another heading (a contents list) or by
  // nothing is text, except a part title ("第一卷") that opens its chapters.
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item.heading) continue;
    const next = items[i + 1];
    const opensChapters = item.kind === "part" && next && next.heading && next.kind !== "part";
    if ((!next || next.heading) && !opensChapters) {
      items[i] = { heading: false, paragraphs: [item.title] };
    }
  }

  const headingCount = items.filter((item) => item.heading).length;
  if (options.split === false || headingCount === 0) {
    const paragraphs = [];
    for (const item of items) {
      if (item.heading) paragraphs.push(item.title);
      else for (const para of item.paragraphs) paragraphs.push(para);
    }
    return { layout, headings: headingCount, chapters: [{ title: fallbackTitle, kind: "chapter", paragraphs }] };
  }

  const chapters = [];
  let current = null;
  for (const item of items) {
    if (item.heading) {
      current = { title: item.title, kind: item.kind, paragraphs: [] };
      chapters.push(current);
    } else {
      if (!current) {
        // Text before the first heading (a blurb, an author line) opens the book.
        current = { title: fallbackTitle, kind: "front", paragraphs: [] };
        chapters.push(current);
      }
      for (const para of item.paragraphs) current.paragraphs.push(para);
    }
  }
  return { layout, headings: headingCount, chapters };
}

/** Longest chapter file, in characters, before it continues in the next file. */
export const MAX_CHAPTER_CHARS = 100000;

/**
 * Chapters of one text file for buildEpub. Each heading becomes the chapter's
 * H1; chapters after a part title ("第一卷", "Part One") sit under it in the
 * table of contents. A
 * very long chapter (a whole book with no headings) continues in further files
 * without their own table of contents entries, because many readers slow down
 * or fail on one huge XHTML file.
 */
export function toEpubChapters(chapters, maxChars = MAX_CHAPTER_CHARS) {
  const out = [];
  let inPart = false;
  chapters.forEach((ch, i) => {
    if (ch.kind === "part") inPart = true;
    // Chapters nest under the part before them. A prologue inside a part nests
    // too, but an afterword or extra at the very end ("后记", "番外") does not.
    const next = chapters[i + 1];
    const nested = ch.kind === "chapter" || (ch.kind === "special" && next && next.kind === "chapter");
    const tocLevel = inPart && nested ? 2 : 1;
    if (!ch.paragraphs.length) {
      out.push({ title: ch.title, bodyXhtml: `<p class="part-page"></p>`, headings: [], tocLevel });
      return;
    }
    let body = [];
    let size = 0;
    let first = true;
    const flush = () => {
      out.push(first
        ? { title: ch.title, bodyXhtml: body.join("\n"), headings: [], tocLevel }
        : { title: "", bodyXhtml: body.join("\n"), headings: [], toc: false });
      first = false;
      body = [];
      size = 0;
    };
    for (const para of ch.paragraphs) {
      if (size && size + para.length > maxChars) flush();
      body.push(`<p>${escapeXmlText(para)}</p>`);
      size += para.length;
    }
    flush();
  });
  return out;
}

/** Extra book CSS: first-line indents and tight spacing for CJK text. */
export function txtBookStyles(language) {
  return /^(zh|ja|ko)\b/i.test(String(language || ""))
    ? "p { text-indent: 2em; margin: 0 0 0.35em; }\np.part-page { text-indent: 0; }\n"
    : "";
}
