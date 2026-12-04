#!/usr/bin/env node
/**
 * Live Part B checks against https://htmltoepubconverter.com/
 * Homepage sample, 3-chapter merge (TOC first-H2 fix), docx fixture, EPUBCheck.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(root, "tests", "output-live-partb");
const epubcheckJar = path.join(root, "tools", "epubcheck-5.4.0", "epubcheck.jar");
const BASE = process.env.LIVE_URL || "https://htmltoepubconverter.com";
const CHROME = process.env.CHROME_PATH || "/usr/bin/google-chrome";
const sampleDir = path.join(root, "samples", "merge-html");
const docxDir = path.join(root, "tests", "fixtures", "docx");

let failed = 0;
function ok(msg) { console.log("OK:", msg); }
function fail(msg) { console.error("FAIL:", msg); failed += 1; }

async function loadPuppeteer() {
  const mod = await import("puppeteer-core");
  return mod.default || mod;
}

function epubcheck(file) {
  const result = spawnSync("java", ["-jar", epubcheckJar, file], { encoding: "utf8" });
  const output = `${result.stdout || ""}${result.stderr || ""}`.trim();
  const passed = result.status === 0 && /No errors or warnings detected/i.test(output);
  return { ok: passed, output, status: result.status };
}

async function inspectToc(file) {
  const bytes = readFileSync(file);
  const zip = await JSZip.loadAsync(bytes);
  const navFile = zip.file("OEBPS/nav.xhtml");
  const nav = navFile ? await navFile.async("string") : "";
  const tocNav = (nav.match(/epub:type="toc"[\s\S]*?<\/nav>/) || [nav])[0];
  const anchors = [...tocNav.matchAll(/<a[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g)].map((m) => ({
    href: m[1],
    text: m[2].replace(/<[^>]+>/g, "").trim(),
  }));
  return { tocNav, anchors };
}

async function bindDownload(page) {
  const client = await page.createCDPSession();
  await client.send("Page.setDownloadBehavior", { behavior: "allow", downloadPath: outDir });
  await page.evaluate(() => {
    window.__lastEpubBlob = null;
    const orig = URL.createObjectURL;
    URL.createObjectURL = function (obj) {
      if (obj instanceof Blob) window.__lastEpubBlob = obj;
      return orig.call(URL, obj);
    };
  });
}

async function saveBlob(page, destPath) {
  const b64 = await page.evaluate(async () => {
    const blob = window.__lastEpubBlob;
    if (!blob) return null;
    const buf = await blob.arrayBuffer();
    const bytes = new Uint8Array(buf);
    const chunk = 0x4000;
    let binary = "";
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  });
  if (!b64) return null;
  writeFileSync(destPath, Buffer.from(b64, "base64"));
  return destPath;
}

async function waitForDownload(before, timeoutMs, expectedName) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const now = readdirSync(outDir).filter((f) => f.endsWith(".epub"));
    if (expectedName && now.includes(expectedName) && !before.has(expectedName)) {
      return path.join(outDir, expectedName);
    }
    const added = now.filter((f) => !before.has(f));
    if (added.length) {
      added.sort((a, b) => statSync(path.join(outDir, b)).mtimeMs - statSync(path.join(outDir, a)).mtimeMs);
      return path.join(outDir, added[0]);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return null;
}

async function afterConvert(page, before, fallbackName) {
  await page.waitForFunction(() => {
    const el = document.getElementById("status");
    if (!el || el.hidden) return false;
    return el.dataset.kind === "error" || /Downloaded/.test(el.textContent || "");
  }, { timeout: 180000 });
  const status = await page.$eval("#status", (el) => ({ text: el.textContent, kind: el.dataset.kind || "" }));
  if (status.kind === "error" || !/Downloaded/.test(status.text || "")) {
    return { status, epub: null };
  }
  const m = (status.text || "").match(/Downloaded\s+(\S+\.epub)/);
  const expected = m ? m[1] : fallbackName;
  let epub = await waitForDownload(before, 8000, expected);
  if (!epub) epub = await saveBlob(page, path.join(outDir, expected || fallbackName));
  return { status, epub };
}

async function main() {
  mkdirSync(outDir, { recursive: true });
  const puppeteer = await loadPuppeteer();
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: "new",
    args: ["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage"],
  });

  // 1) Homepage: Load a sample + convert
  {
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (err) => errors.push(String(err)));
    await page.setViewport({ width: 1280, height: 900 });
    await page.goto(BASE + "/", { waitUntil: "networkidle0", timeout: 45000 });
    const hasUrlTab = await page.evaluate(() => !!document.querySelector('[data-mode-tab="url"], #fetch-btn'));
    if (hasUrlTab) fail("live homepage still has a URL tab");
    else ok("live homepage has no URL tab");
    await bindDownload(page);
    const before = new Set(readdirSync(outDir).filter((f) => f.endsWith(".epub")));
    await page.click("#sample-btn");
    await page.waitForFunction(() => {
      const el = document.getElementById("status");
      return el && !el.hidden && /Loaded/i.test(el.textContent || "");
    }, { timeout: 20000 });
    ok("homepage Load a sample succeeded");
    await page.click("#convert-btn");
    const { status, epub } = await afterConvert(page, before, "homepage-sample.epub");
    if (!epub) fail("homepage sample conversion failed: " + JSON.stringify(status));
    else {
      ok(`homepage sample downloaded (${path.basename(epub)}, ${statSync(epub).size} bytes) — ${status.text}`);
      const check = epubcheck(epub);
      if (check.ok) ok("homepage sample EPUBCheck: 0 errors, 0 warnings");
      else fail("homepage sample EPUBCheck failed:\n" + check.output);
    }
    if (errors.length) fail("homepage pageerror: " + errors.join(" | "));
    await page.close();
  }

  // 2) Three-chapter merge on the live converter, including first-H2 TOC fix
  {
    const files = [
      path.join(sampleDir, "01-the-blank-page.html"),
      path.join(sampleDir, "02-pictures-on-the-wall.html"),
      path.join(sampleDir, "03-the-table-of-contents.html"),
      path.join(sampleDir, "letter-ornament.png"),
    ];
    for (const f of files) if (!existsSync(f)) throw new Error("missing " + f);
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (err) => errors.push(String(err)));
    await page.setViewport({ width: 1280, height: 900 });
    await page.goto(BASE + "/", { waitUntil: "networkidle0", timeout: 45000 });
    await bindDownload(page);
    await page.$eval("#title", (el, v) => { el.value = v; }, "Three Notes on Making an Ebook");
    await page.$eval("#author", (el, v) => { el.value = v; }, "Demo Author");
    const before = new Set(readdirSync(outDir).filter((f) => f.endsWith(".epub")));
    const input = await page.$("#files");
    await input.uploadFile(...files);
    await page.waitForFunction(() => {
      const list = document.getElementById("file-list");
      return list && !list.hidden && list.querySelectorAll("li").length >= 3;
    }, { timeout: 20000 });
    await page.click("#convert-btn");
    const { status, epub } = await afterConvert(page, before, "three-notes-live.epub");
    if (!epub) fail("3-chapter conversion failed: " + JSON.stringify(status));
    else {
      ok(`3-chapter EPUB downloaded (${path.basename(epub)}, ${statSync(epub).size} bytes) — ${status.text}`);
      const { tocNav, anchors } = await inspectToc(epub);
      const texts = anchors.map((a) => a.text);
      const expect = [
        "The Blank Page",
        "Pictures on the Wall",
        "The Table of Contents",
        "Chapter titles versus file names",
        "Checking the result",
      ];
      const missing = expect.filter((t) => !texts.includes(t));
      if (missing.length) fail("3-chapter TOC missing: " + missing.join(", ") + " (got " + texts.join(" | ") + ")");
      else ok("3-chapter TOC has all chapter and nested headings: " + expect.join(" → "));
      const ch3 = anchors.find((a) => a.text === "The Table of Contents");
      if (ch3 && /#chapter-title/.test(ch3.href)) ok("chapter 3 TOC entry points at #chapter-title, not the first H2");
      else fail("chapter 3 TOC href is " + (ch3 && ch3.href));
      const firstH2 = anchors.find((a) => a.text === "Chapter titles versus file names");
      if (firstH2) ok("first H2 is listed in the TOC (the regression fix)");
      else fail("first H2 still missing from TOC");
      const check = epubcheck(epub);
      if (check.ok) ok("3-chapter EPUBCheck: 0 errors, 0 warnings");
      else fail("3-chapter EPUBCheck failed:\n" + check.output);
    }
    if (errors.length) fail("3-chapter pageerror: " + errors.join(" | "));
    await page.close();
  }

  // 3) DOCX fixture on the live Word page
  {
    const docx = path.join(docxDir, "chapter-one-illuminated-letters.docx");
    if (!existsSync(docx)) throw new Error("missing docx fixture");
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (err) => errors.push(String(err)));
    await page.setViewport({ width: 1280, height: 900 });
    await page.goto(BASE + "/docx-to-epub/", { waitUntil: "networkidle0", timeout: 45000 });
    await bindDownload(page);
    const before = new Set(readdirSync(outDir).filter((f) => f.endsWith(".epub")));
    const input = await page.$("#files");
    await input.uploadFile(docx);
    await page.waitForFunction(() => {
      const status = document.getElementById("status");
      const list = document.getElementById("file-list");
      const err = status && !status.hidden && status.dataset.kind === "error";
      const ready = list && !list.hidden && list.querySelectorAll("li").length > 0;
      return err || ready;
    }, { timeout: 30000 });
    const early = await page.$eval("#status", (el) => ({ text: el.textContent, kind: el.dataset.kind || "", hidden: el.hidden }));
    if (early.kind === "error") fail("docx upload rejected: " + early.text);
    else {
      await page.click("#convert-btn");
      const { status, epub } = await afterConvert(page, before, "docx-live.epub");
      if (!epub) fail("docx conversion failed: " + JSON.stringify(status));
      else {
        ok(`docx EPUB downloaded (${path.basename(epub)}, ${statSync(epub).size} bytes) — ${status.text}`);
        const { anchors } = await inspectToc(epub);
        ok("docx TOC: " + anchors.map((a) => a.text).join(" | "));
        const check = epubcheck(epub);
        if (check.ok) ok("docx EPUBCheck: 0 errors, 0 warnings");
        else fail("docx EPUBCheck failed:\n" + check.output);
      }
    }
    if (errors.length) fail("docx pageerror: " + errors.join(" | "));
    await page.close();
  }

  await browser.close();
  if (failed) {
    console.error(`\n${failed} live check(s) failed`);
    process.exit(1);
  }
  console.log("\nAll live Part B conversion checks passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
