/**
 * Build a valid EPUB 3 file with JSZip.
 * The same module is used in the browser UI and in the Node validation test.
 */
import { escapeXml, escapeXmlText, utcTimestamp, makeUuid } from "./xhtml.js";

export const BOOK_STYLES = `@page { margin: 5%; }
body {
  font-family: Georgia, "Palatino Linotype", Palatino, "Times New Roman", serif;
  font-size: 1em;
  line-height: 1.55;
  margin: 0;
  padding: 0;
}
h1, h2, h3, h4, h5, h6 {
  font-family: Georgia, serif;
  line-height: 1.25;
  page-break-after: avoid;
  margin: 1.4em 0 0.55em;
}
h1 { font-size: 1.6em; }
h2 { font-size: 1.35em; }
h3 { font-size: 1.18em; }
p { margin: 0 0 0.8em; }
img { max-width: 100%; height: auto; page-break-inside: avoid; }
figure { margin: 1em 0; text-align: center; }
figcaption { font-size: 0.9em; font-style: italic; }
blockquote {
  margin: 1em 1.5em;
  padding-left: 1em;
  border-left: 3px solid #ccc;
}
pre, code, kbd, samp { font-family: "Courier New", Courier, monospace; }
pre { white-space: pre-wrap; word-wrap: break-word; font-size: 0.92em; }
table { border-collapse: collapse; width: 100%; margin: 1em 0; }
th, td { border: 1px solid #ccc; padding: 0.3em 0.5em; vertical-align: top; }
a { text-decoration: underline; }
`;

export function buildTocTree(items) {
  const root = [];
  const stack = [{ level: 0, children: root }];
  for (const item of items) {
    while (stack.length > 1 && stack[stack.length - 1].level >= item.level) {
      stack.pop();
    }
    const node = { text: item.text, href: item.href, level: item.level, children: [] };
    stack[stack.length - 1].children.push(node);
    stack.push(node);
  }
  return root;
}

function tocToOl(nodes) {
  if (!nodes.length) return "";
  let xml = "<ol>\n";
  for (const node of nodes) {
    xml += `<li><a href="${escapeXml(node.href)}">${escapeXmlText(node.text)}</a>`;
    xml += tocToOl(node.children);
    xml += "</li>\n";
  }
  xml += "</ol>\n";
  return xml;
}

export function makeSvgCover({ title, author, width = 1600, height = 2400 }) {
  const lines = wrapText(title || "Untitled", 22).slice(0, 6);
  const startY = 1080 - (lines.length - 1) * 70;
  const titleTspans = lines
    .map((line, i) => {
      const y = startY + i * 140;
      return `<text x="${width / 2}" y="${y}" text-anchor="middle" fill="#f6f1e8" font-family="Georgia, Palatino, serif" font-size="92">${escapeXmlText(line)}</text>`;
    })
    .join("\n  ");
  const authorLine = author
    ? `<text x="${width / 2}" y="${Math.min(startY + lines.length * 140 + 40, 2000)}" text-anchor="middle" fill="#cbbda8" font-family="Georgia, Palatino, serif" font-size="48">${escapeXmlText(author)}</text>`
    : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <rect width="${width}" height="${height}" fill="#1e3d32"/>
  <rect x="72" y="72" width="${width - 144}" height="${height - 144}" fill="none" stroke="#e8dcc8" stroke-width="4"/>
  <line x1="280" y1="${startY - 180}" x2="${width - 280}" y2="${startY - 180}" stroke="#e7c37a" stroke-width="3"/>
  ${titleTspans}
  ${authorLine}
  <text x="${width / 2}" y="${height - 160}" text-anchor="middle" fill="#8fa396" font-family="Georgia, Palatino, serif" font-size="28">EPUB</text>
</svg>
`;
}

// Full-width characters (CJK, Hangul, full-width forms) take about two
// columns and can break between any two of them.
const WIDE_CHAR = /[\u1100-\u115F\u2E80-\u303E\u3041-\u33FF\u3400-\u4DBF\u4E00-\u9FFF\uA960-\uA97F\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6\u{20000}-\u{3FFFD}]/u;

function textWidth(text) {
  let width = 0;
  for (const ch of text) width += WIDE_CHAR.test(ch) ? 2 : 1;
  return width;
}

/** Split a word into pieces that may start a new line: each wide character alone. */
function breakPieces(word) {
  const pieces = [];
  let run = "";
  for (const ch of word) {
    if (WIDE_CHAR.test(ch)) {
      if (run) pieces.push(run);
      run = "";
      pieces.push(ch);
    } else {
      run += ch;
    }
  }
  if (run) pieces.push(run);
  return pieces;
}

function wrapText(text, width) {
  const words = String(text || "Untitled").split(/\s+/).filter(Boolean);
  if (!words.length) return ["Untitled"];
  const lines = [];
  let current = "";
  let currentWidth = 0;
  for (const word of words) {
    breakPieces(word).forEach((piece, i) => {
      // A space only between words, never inside one.
      const gap = current && i === 0 ? 1 : 0;
      const pieceWidth = textWidth(piece);
      if (!current) {
        current = piece;
        currentWidth = pieceWidth;
      } else if (currentWidth + gap + pieceWidth <= width) {
        current += (gap ? " " : "") + piece;
        currentWidth += gap + pieceWidth;
      } else {
        lines.push(current);
        current = piece;
        currentWidth = pieceWidth;
      }
    });
  }
  if (current) lines.push(current);
  return lines;
}

/**
 * Download filename for a book title. Letters and digits in any script are
 * kept; punctuation and characters that are unsafe in filenames are dropped.
 */
export function bookFilename(title) {
  const name = Array.from(
    String(title || "")
      .normalize("NFC")
      .replace(/[^\p{L}\p{M}\p{N}\s_-]+/gu, "")
      .trim()
      .replace(/\s+/g, "-"),
  )
    .slice(0, 60)
    .join("")
    .replace(/-+$/, "");
  return `${name || "book"}.epub`;
}

function containerXml() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>
`;
}

function navXhtml({ language, tocItems, hasCover, firstChapterHref, tocTitle }) {
  const lang = escapeXml(language || "en");
  const tree = buildTocTree(tocItems);
  const tocOl = tree.length
    ? tocToOl(tree)
    : `<ol>\n<li><a href="${escapeXml(firstChapterHref)}">Start</a></li>\n</ol>\n`;
  const coverLandmark = hasCover
    ? `<li><a epub:type="cover" href="cover.xhtml">Cover</a></li>\n        `
    : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${lang}" lang="${lang}">
<head>
  <title>${escapeXmlText(tocTitle)}</title>
  <meta charset="utf-8"/>
  <link rel="stylesheet" type="text/css" href="styles.css"/>
</head>
<body>
  <nav epub:type="toc" id="toc">
    <h1>${escapeXmlText(tocTitle)}</h1>
    ${tocOl}
  </nav>
  <nav epub:type="landmarks" id="landmarks" hidden="hidden">
    <h2>Landmarks</h2>
    <ol>
      ${coverLandmark}<li><a epub:type="toc" href="nav.xhtml">Table of Contents</a></li>
      <li><a epub:type="bodymatter" href="${escapeXml(firstChapterHref)}">Start</a></li>
    </ol>
  </nav>
</body>
</html>
`;
}

function coverXhtml(imageHref, language) {
  const lang = escapeXml(language || "en");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="${lang}" lang="${lang}">
<head>
  <title>Cover</title>
  <meta charset="utf-8"/>
  <style type="text/css">
    body { margin: 0; padding: 0; text-align: center; }
    img { max-width: 100%; max-height: 100%; height: auto; }
  </style>
</head>
<body>
  <img src="${escapeXml(imageHref)}" alt="Cover"/>
</body>
</html>
`;
}

function contentOpf(opts) {
  const {
    title, author, language, uuid, modified, chapters, images, cover,
  } = opts;
  const lang = escapeXml(language || "en");
  const creator = author
    ? `    <dc:creator>${escapeXmlText(author)}</dc:creator>\n`
    : "";

  const manifestItems = [];
  manifestItems.push(`    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>`);
  manifestItems.push(`    <item id="css" href="styles.css" media-type="text/css"/>`);

  if (cover) {
    const props = ' properties="cover-image"';
    manifestItems.push(`    <item id="cover-image" href="images/${escapeXml(cover.filename)}" media-type="${escapeXml(cover.mediaType)}"${props}/>`);
    manifestItems.push(`    <item id="cover" href="cover.xhtml" media-type="application/xhtml+xml"/>`);
  }

  chapters.forEach((ch, i) => {
    const id = `ch-${String(i + 1).padStart(3, "0")}`;
    manifestItems.push(`    <item id="${id}" href="${escapeXml(ch.filename)}" media-type="application/xhtml+xml"/>`);
  });

  images.forEach((img, i) => {
    const id = `img-${String(i + 1).padStart(3, "0")}`;
    manifestItems.push(`    <item id="${id}" href="images/${escapeXml(img.filename)}" media-type="${escapeXml(img.mediaType)}"/>`);
  });

  const spine = [];
  if (cover) spine.push(`    <itemref idref="cover"/>`);
  spine.push(`    <itemref idref="nav"/>`);
  chapters.forEach((_, i) => {
    const id = `ch-${String(i + 1).padStart(3, "0")}`;
    spine.push(`    <itemref idref="${id}"/>`);
  });

  return `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book-id" xml:lang="${lang}">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="book-id">urn:uuid:${escapeXml(uuid)}</dc:identifier>
    <dc:title>${escapeXmlText(title || "Untitled")}</dc:title>
    <dc:language>${lang}</dc:language>
${creator}    <meta property="dcterms:modified">${escapeXml(modified)}</meta>
  </metadata>
  <manifest>
${manifestItems.join("\n")}
  </manifest>
  <spine>
${spine.join("\n")}
  </spine>
</package>
`;
}

/**
 * UTF-8 bytes for a text file in the zip. JSZip encodes strings in 16K
 * character blocks in the browser, and a block edge that falls inside an
 * emoji (a surrogate pair) writes two invalid halves, so the XHTML stops
 * being well-formed. Encoding the whole string first avoids that.
 */
const utf8 = (text) => new TextEncoder().encode(text);

function chapterFilename(index) {
  return `chapter-${String(index + 1).padStart(3, "0")}.xhtml`;
}

/**
 * @param {object} options
 * @param {string} options.title
 * @param {string} [options.author]
 * @param {string} [options.language]
 * @param {Array<{title:string, bodyXhtml:string, headings?:Array<{level:number,text:string,id:string}>}>} options.chapters
 * @param {Array<{filename:string, mediaType:string, data:any}>} [options.images]
 * @param {{filename?:string, mediaType:string, data:any}|null} [options.cover]
 * @param {boolean} [options.generateCover=true]
 * @param {*} options.JSZip
 * @param {"blob"|"uint8array"|"nodebuffer"|"arraybuffer"} [options.outputType]
 * @param {string} [options.extraStyles] CSS appended to the book stylesheet (none by default)
 * @param {string} [options.tocTitle] Heading of the table of contents page (default "Table of Contents")
 *
 * A chapter may also carry tocLevel (1 by default; 2 nests it under the chapter
 * before it) and toc: false (no table of contents entry, for a file that
 * continues the previous chapter).
 * @param {(percent: number) => void} [options.onProgress] Called while the zip is compressed
 * @returns {Promise<{data: any, filename: string, uuid: string}>}
 */
export async function buildEpub(options) {
  const JSZipLib = options.JSZip;
  if (!JSZipLib) throw new Error("JSZip is required");

  const title = (options.title || "Untitled").trim() || "Untitled";
  const author = (options.author || "").trim();
  const language = (options.language || "en").trim() || "en";
  const uuid = options.uuid || makeUuid();
  const modified = options.modified || utcTimestamp();
  const inputChapters = options.chapters || [];
  if (!inputChapters.length) throw new Error("At least one chapter is required");

  const chapters = inputChapters.map((ch, i) => {
    const filename = chapterFilename(i);
    let body = (ch.bodyXhtml || "").trim();
    if (!body) body = `<p>${escapeXmlText("This chapter is empty.")}</p>`;
    // If the chapter does not start with a heading, prepend the chapter title.
    if (ch.title && !/<h1\b/i.test(body)) {
      body = `<h1 id="chapter-title">${escapeXmlText(ch.title)}</h1>\n` + body;
    }
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="${escapeXml(language)}" lang="${escapeXml(language)}">
<head>
  <title>${escapeXmlText(ch.title || title)}</title>
  <meta charset="utf-8"/>
  <link rel="stylesheet" type="text/css" href="styles.css"/>
</head>
<body>
${body}
</body>
</html>
`;
    return { ...ch, filename, xml };
  });

  // Deduplicate images by filename; skip the cover file if it shares the images/ folder name
  const images = [];
  const usedNames = new Set();
  for (const img of options.images || []) {
    if (!img || !img.filename || !img.data) continue;
    if (usedNames.has(img.filename)) continue;
    usedNames.add(img.filename);
    images.push(img);
  }

  let cover = options.cover || null;
  if (!cover && options.generateCover !== false) {
    const svg = makeSvgCover({ title, author });
    cover = {
      filename: "cover.svg",
      mediaType: "image/svg+xml",
      data: svg,
    };
  }
  if (cover && !cover.filename) {
    const ext = (cover.mediaType || "").includes("jpeg") || (cover.mediaType || "").includes("jpg")
      ? "jpg"
      : (cover.mediaType || "").includes("png")
        ? "png"
        : (cover.mediaType || "").includes("svg")
          ? "svg"
          : "img";
    cover.filename = `cover.${ext}`;
  }

  const tocItems = [];
  chapters.forEach((ch) => {
    if (ch.toc === false) return;
    const base = Math.min(Math.max(ch.tocLevel || 1, 1), 5);
    const body = (ch.bodyXhtml || "").trim();
    const prependedTitle = Boolean(ch.title && !/<h1\b/i.test(body));
    const headings = ch.headings || [];
    // Only treat a real H1 that matches the chapter title as the chapter
    // entry. Do not fall back to headings[0]: if Readability dropped the
    // original H1 and we prepended one, headings[0] is often the first H2,
    // which would steal the chapter label and hide that section from the TOC.
    const titleHeading = headings.find((h) => h.level === 1 && h.text === (ch.title || title));
    let href = ch.filename;
    if (titleHeading) href = `${ch.filename}#${titleHeading.id}`;
    else if (prependedTitle) href = `${ch.filename}#chapter-title`;
    tocItems.push({
      level: base,
      text: ch.title || title,
      href,
    });
    for (const h of headings) {
      if (titleHeading && h.id === titleHeading.id) continue;
      tocItems.push({
        level: Math.min(Math.max(h.level, 1) + base, 6),
        text: h.text,
        href: `${ch.filename}#${h.id}`,
      });
    }
  });

  const opf = contentOpf({
    title,
    author,
    language,
    uuid,
    modified,
    chapters,
    images,
    cover,
  });

  const zip = new JSZipLib();
  zip.file("mimetype", "application/epub+zip", {
    compression: "STORE",
  });
  zip.file("META-INF/container.xml", utf8(containerXml()));
  zip.file("OEBPS/content.opf", utf8(opf));
  zip.file("OEBPS/nav.xhtml", utf8(navXhtml({
    language,
    tocItems,
    hasCover: Boolean(cover),
    firstChapterHref: chapters[0].filename,
    tocTitle: options.tocTitle || "Table of Contents",
  })));
  zip.file("OEBPS/styles.css", utf8(BOOK_STYLES + (options.extraStyles || "")));
  if (cover) {
    zip.file("OEBPS/cover.xhtml", utf8(coverXhtml("images/" + cover.filename, language)));
    zip.file("OEBPS/images/" + cover.filename, typeof cover.data === "string" ? utf8(cover.data) : cover.data);
  }
  for (const ch of chapters) {
    zip.file("OEBPS/" + ch.filename, utf8(ch.xml));
  }
  for (const img of images) {
    zip.file("OEBPS/images/" + img.filename, typeof img.data === "string" ? utf8(img.data) : img.data);
  }

  const outputType = options.outputType || (typeof window !== "undefined" ? "blob" : "nodebuffer");
  const data = await zip.generateAsync({
    type: outputType,
    mimeType: "application/epub+zip",
    compression: "DEFLATE",
    compressionOptions: { level: 9 },
  }, options.onProgress ? (meta) => options.onProgress(meta.percent) : undefined);

  return { data, filename: bookFilename(title), uuid };
}
