#!/usr/bin/env node
/**
 * Build a sample EPUB through the same extract + build modules the browser uses,
 * then validate structure and (if available) run EPUBCheck.
 */
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import JSZip from "jszip";
import { htmlToChapter } from "../js/extract.js";
import { buildEpub } from "../js/epub-builder.js";
import { canvasAvailable, compressImage } from "../js/compress.js";
import {
  MAX_INPUT_BYTES,
  PROXY_MAX_BYTES,
  PROXY_TIMEOUT_SECONDS,
  formatBytes,
  utf8Bytes,
  inputTooLargeMessage,
} from "../js/limits.js";

const require = createRequire(import.meta.url);
const Readability = require("../vendor/Readability.cjs");
if (typeof Readability !== "function") {
  throw new Error("Readability did not load as a constructor");
}


const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const samplePath = path.join(root, "samples", "article.html");
const outDir = path.join(root, "tests", "output");
const outFile = path.join(outDir, "sample.epub");
const epubcheckJar = path.join(root, "tools", "epubcheck-5.4.0", "epubcheck.jar");

function parseHTML(html, url = "https://example.invalid/article.html") {
  const dom = new JSDOM(html, { url });
  return dom.window.document;
}

function fail(message) {
  console.error("FAIL:", message);
  process.exitCode = 1;
}

function ok(message) {
  console.log("OK:", message);
}


async function tocNestingCheck() {
  const result = await buildEpub({
    title: "Three Notes on Making an Ebook",
    author: "Demo Author",
    language: "en",
    chapters: [
      {
        title: "The Table of Contents",
        bodyXhtml: `<p>Intro.</p><h2 id="h-a">Chapter titles versus file names</h2><p>A.</p><h2 id="h-b">Checking the result</h2><p>B.</p>`,
        headings: [
          { level: 2, text: "Chapter titles versus file names", id: "h-a" },
          { level: 2, text: "Checking the result", id: "h-b" },
        ],
      },
    ],
    images: [],
    generateCover: true,
    JSZip,
    outputType: "nodebuffer",
  });
  const zip = await JSZip.loadAsync(result.data);
  const nav = await zip.file("OEBPS/nav.xhtml").async("string");
  const tocNav = (nav.match(/epub:type="toc"[\s\S]*?<\/nav>/) || [nav])[0];
  if (!/href="chapter-001\.xhtml#chapter-title">The Table of Contents</.test(tocNav)) {
    fail("chapter title should point at the prepended #chapter-title, not the first H2");
  } else {
    ok("prepended chapter title is the TOC parent and links to #chapter-title");
  }
  if (!tocNav.includes("Chapter titles versus file names") || !tocNav.includes("Checking the result")) {
    fail("both H2s should appear as nested TOC entries");
  } else {
    ok("nested H2s are listed under the chapter title");
  }
}

async function structuralChecks(bytes) {
  const zip = await JSZip.loadAsync(bytes);
  const names = Object.keys(zip.files);
  // JSZip does not expose central-directory order easily via Object.keys
  // (it preserves insertion order for files we just built, and for load
  // it typically follows the zip). Check mimetype file + compression.
  const mimeFile = zip.file("mimetype");
  if (!mimeFile) {
    fail("mimetype entry missing");
    return;
  }
  const mime = await mimeFile.async("string");
  if (mime !== "application/epub+zip") {
    fail(`mimetype content is ${JSON.stringify(mime)}`);
  } else {
    ok("mimetype content is application/epub+zip");
  }
  if (mimeFile._data && mimeFile._data.compressed !== false && mimeFile._data.compression) {
    const method = mimeFile._data.compression.magic || mimeFile._data.compression;
    // STORE should be uncompressed. JSZip uses CompressionMethod.
  }
  // Inspect the raw zip: first 30+ bytes of local file header
  const view = Buffer.from(bytes);
  if (view[0] !== 0x50 || view[1] !== 0x4b || view[2] !== 0x03 || view[3] !== 0x04) {
    fail("not a zip local file header at byte 0");
  } else {
    const method = view.readUInt16LE(8);
    const nameLen = view.readUInt16LE(26);
    const extraLen = view.readUInt16LE(28);
    const name = view.subarray(30, 30 + nameLen).toString("utf8");
    if (name !== "mimetype") {
      fail(`first zip entry is "${name}", expected mimetype`);
    } else {
      ok("first zip entry is mimetype");
    }
    if (method !== 0) {
      fail(`mimetype compression method is ${method}, expected 0 (STORE / uncompressed)`);
    } else {
      ok("mimetype is uncompressed (STORE)");
    }
    const dataStart = 30 + nameLen + extraLen;
    const data = view.subarray(dataStart, dataStart + 20).toString("utf8");
    if (data !== "application/epub+zip") {
      fail(`uncompressed mimetype bytes are ${JSON.stringify(data)}`);
    }
  }

  const container = zip.file("META-INF/container.xml");
  if (!container) {
    fail("META-INF/container.xml missing");
    return;
  }
  const containerXml = await container.async("string");
  if (!containerXml.includes("OEBPS/content.opf") || !containerXml.includes("application/oebps-package+xml")) {
    fail("container.xml does not point at OEBPS/content.opf");
  } else {
    ok("container.xml points at OEBPS/content.opf");
  }

  const opfFile = zip.file("OEBPS/content.opf");
  if (!opfFile) {
    fail("OEBPS/content.opf missing");
    return;
  }
  const opf = await opfFile.async("string");
  for (const needle of [
    'version="3.0"',
    "dc:title",
    "dc:language",
    "dcterms:modified",
    'properties="nav"',
    "nav.xhtml",
    "chapter-001.xhtml",
  ]) {
    if (!opf.includes(needle)) fail(`OPF missing ${needle}`);
  }
  if (process.exitCode !== 1) ok("OPF looks like EPUB 3 with a nav document");

  const nav = zip.file("OEBPS/nav.xhtml");
  if (!nav) fail("OEBPS/nav.xhtml missing");
  else {
    const navXml = await nav.async("string");
    if (!navXml.includes('epub:type="toc"')) fail("nav.xhtml missing epub:type=toc");
    else ok("nav.xhtml has a toc nav");
  }

  if (!zip.file("OEBPS/chapter-001.xhtml")) fail("chapter-001.xhtml missing");
  else ok("chapter-001.xhtml present");

  if (!names.some((n) => n.startsWith("OEBPS/images/"))) fail("no images in the EPUB");
  else ok("images folder is present");

  console.log("Zip entries:", names.filter((n) => !zip.files[n].dir).join(", "));
}

async function main() {
  if (MAX_INPUT_BYTES !== 50 * 1024 * 1024) fail("MAX_INPUT_BYTES should be 50 MB");
  else ok("MAX_INPUT_BYTES is 50 MB");
  if (PROXY_MAX_BYTES !== 20 * 1024 * 1024) fail("PROXY_MAX_BYTES should be 20 MB");
  else ok("PROXY_MAX_BYTES is 20 MB");
  if (PROXY_TIMEOUT_SECONDS !== 15) fail("PROXY_TIMEOUT_SECONDS should be 15");
  else ok("proxy timeout is 15s");
  if (formatBytes(50 * 1024 * 1024) !== "50.0 MB") fail(`formatBytes: ${formatBytes(50 * 1024 * 1024)}`);
  else ok("formatBytes(50 MB) looks right");
  if (utf8Bytes("é") !== 2) fail("utf8Bytes should count UTF-8 bytes, not JS units");
  else ok("utf8Bytes uses UTF-8");
  const msg = inputTooLargeMessage(60 * 1024 * 1024);
  if (!/60\.0 MB/.test(msg) || !/50\.0 MB/.test(msg)) fail(`size error message: ${msg}`);
  else ok("over-limit message names both sizes");
  if (canvasAvailable()) fail("npm test should not see a browser canvas");
  else {
    const passthrough = await compressImage({
      data: new Uint8Array([1, 2, 3, 4, 5]),
      mediaType: "image/png",
      filename: "tiny.png",
    });
    if (passthrough.changed) fail("compressImage should no-op without canvas");
    else ok("compressImage is a no-op in Node");
  }

  const html = await readFile(samplePath, "utf8");
  const chapter = await htmlToChapter(html, {
    parseHTML,
    extractReadable: true,
    Readability,
    sourceUrl: "https://example.invalid/article.html",
    titleHint: "",
    resolveImage: async (src) => {
      if (src.startsWith("data:")) {
        const { decodeDataUrl } = await import("../js/extract.js");
        const decoded = decodeDataUrl(src);
        return decoded;
      }
      return null;
    },
  });

  if (!chapter.bodyXhtml.includes("EPUB")) {
    fail("extracted chapter is missing expected article text");
  } else {
    ok(`extracted chapter “${chapter.title}” (${chapter.bodyXhtml.length} chars, ${chapter.headings.length} headings, ${chapter.images.length} images)`);
  }
  if (chapter.bodyXhtml.includes("This header should be dropped")) {
    fail("Readability left the page header in the chapter");
  } else {
    ok("Readability stripped the page header");
  }
  if (!chapter.images.length) fail("expected the data-URL banner image to be inlined");

  const result = await buildEpub({
    title: chapter.title,
    author: chapter.author || "Demo Author",
    language: "en",
    chapters: [
      {
        title: chapter.title,
        bodyXhtml: chapter.bodyXhtml,
        headings: chapter.headings,
      },
    ],
    images: chapter.images,
    cover: null,
    generateCover: true,
    JSZip,
    outputType: "nodebuffer",
  });

  await mkdir(outDir, { recursive: true });
  await writeFile(outFile, result.data);
  console.log("Wrote", outFile, `(${result.data.length} bytes)`);

  await structuralChecks(result.data);
  await tocNestingCheck();

  if (!existsSync(epubcheckJar)) {
    console.warn("SKIP: epubcheck.jar not found at", epubcheckJar);
    return;
  }

  const java = spawnSync("java", ["-jar", epubcheckJar, outFile], {
    encoding: "utf8",
  });
  const output = `${java.stdout || ""}${java.stderr || ""}`;
  console.log("\n----- EPUBCheck v5.4.0 -----\n" + output.trim() + "\n----------------------------\n");
  if (java.status !== 0) {
    fail(`epubcheck exited with ${java.status}`);
  } else if (/ERROR/i.test(output) && !/No errors or warnings/i.test(output)) {
    fail("epubcheck reported errors");
  } else {
    ok("epubcheck reported no errors");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
