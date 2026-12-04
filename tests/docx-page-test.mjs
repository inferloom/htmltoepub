#!/usr/bin/env node
/**
 * Local Word/DOCX page tests against http://127.0.0.1:8877/docx-to-epub/
 * plus a homepage smoke test. Does not hit production.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync, copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { formatBytes } from "../js/limits.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixtures = path.join(root, "tests", "fixtures", "docx");
const outDir = path.join(root, "tests", "output-docx");
const shotDir = "/workspace/epub-tests/docx";
const epubcheckJar = path.join(root, "tools", "epubcheck-5.4.0", "epubcheck.jar");
const BASE = process.env.DEMO_URL || "http://127.0.0.1:8877";
const CHROME = process.env.CHROME_PATH || "/usr/bin/google-chrome";

let failed = 0;
const results = [];
function ok(msg) { console.log("OK:", msg); results.push({ ok: true, msg }); }
function fail(msg) { console.error("FAIL:", msg); failed += 1; results.push({ ok: false, msg }); }

async function loadPuppeteer() {
  const candidates = [
    "puppeteer-core",
    path.join(root, "node_modules/puppeteer-core/lib/esm/puppeteer/puppeteer-core.js"),
  ];
  for (const spec of candidates) {
    try {
      const mod = await import(spec);
      return mod.default || mod;
    } catch { /* next */ }
  }
  throw new Error("puppeteer-core is not installed");
}

function epubcheck(file) {
  const result = spawnSync("java", ["-jar", epubcheckJar, file], { encoding: "utf8" });
  const output = `${result.stdout || ""}${result.stderr || ""}`.trim();
  const sum = output.match(/Messages:\s+(\d+)\s+fatals?\s+\/\s+(\d+)\s+errors?\s+\/\s+(\d+)\s+warnings?/i);
  const errors = sum ? Number(sum[1]) + Number(sum[2]) : -1;
  const warnings = sum ? Number(sum[3]) : -1;
  const passed = result.status === 0 && /No errors or warnings detected/i.test(output);
  return { ok: passed, output, errors, warnings };
}

function inspectEpub(file) {
  const py = `
import zipfile, re, sys, json
from pathlib import Path
p = Path(sys.argv[1])
z = zipfile.ZipFile(p)
names = z.namelist()
images = [n for n in names if "/images/" in n]
nav = next((n for n in names if n.endswith("nav.xhtml")), None)
toc = []
if nav:
    xml = z.read(nav).decode("utf-8", "replace")
    m = re.search(r'<nav[^>]*epub:type="toc"[^>]*>(.*)</nav>', xml, re.S|re.I)
    block = m.group(1) if m else xml
    toc = re.findall(r'<a[^>]*>(.*?)</a>', block, re.S|re.I)
    toc = [re.sub(r'<[^>]+>','', t).strip() for t in toc if t.strip()]
chapters = [n for n in names if "chapter-" in n and n.endswith(".xhtml")]
tables = 0
has_img = 0
texts = []
for n in chapters:
    xml = z.read(n).decode("utf-8", "replace")
    tables += len(re.findall(r"<table\\b", xml, re.I))
    has_img += len(re.findall(r"<img\\b", xml, re.I))
    texts.append(re.sub(r"<[^>]+>", " ", xml))
print(json.dumps({"bytes": p.stat().st_size, "images": images, "image_count": len(images),
                  "toc": toc, "tables": tables, "chapter_imgs": has_img, "chapters": chapters,
                  "text": " ".join(texts)}))
`;
  const result = spawnSync("python3", ["-c", py, file], { encoding: "utf8" });
  if (result.status !== 0) return { error: (result.stderr || result.stdout || "").trim() };
  return JSON.parse(result.stdout);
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
    const added = now.filter((f) => !before.has(f));
    const named = expectedName && now.includes(expectedName) && !before.has(expectedName);
    if (named) return path.join(outDir, expectedName);
    if (added.length) {
      added.sort((a, b) => statSync(path.join(outDir, b)).mtimeMs - statSync(path.join(outDir, a)).mtimeMs);
      return path.join(outDir, added[0]);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return null;
}

async function statusOf(page) {
  return page.$eval("#status", (el) => ({ text: el.textContent, kind: el.dataset.kind || "", hidden: el.hidden }));
}

async function convertUpload(page, files, { title, author, timeout = 180000 } = {}) {
  await page.goto(BASE + "/docx-to-epub/", { waitUntil: "networkidle0", timeout: 30000 });
  await bindDownload(page);
  if (title) await page.$eval("#title", (el, v) => { el.value = v; }, title);
  if (author) await page.$eval("#author", (el, v) => { el.value = v; }, author);
  const before = new Set(readdirSync(outDir).filter((f) => f.endsWith(".epub")));
  const started = Date.now();
  const input = await page.$("#files");
  await input.uploadFile(...files);
  await page.waitForFunction(() => {
    const status = document.getElementById("status");
    const list = document.getElementById("file-list");
    const err = status && !status.hidden && status.dataset.kind === "error";
    const ready = list && !list.hidden && list.querySelectorAll("li").length > 0;
    return err || ready;
  }, { timeout: 30000 });
  const early = await statusOf(page);
  const fileList = await page.$$eval("#file-list > li", (lis) => lis.map((li) => li.querySelector("span")?.textContent?.trim() || li.textContent.trim()));
  const titleVal = await page.$eval("#title", (el) => el.value || el.placeholder || "");
  const authorVal = await page.$eval("#author", (el) => el.value || el.placeholder || "");
  if (early.kind === "error") {
    return { rejected: true, status: early, fileList, titleVal, authorVal, ms: Date.now() - started, epub: null };
  }
  await page.click("#convert-btn");
  await page.waitForFunction(() => {
    const el = document.getElementById("status");
    if (!el || el.hidden) return false;
    return el.dataset.kind === "error" || /Downloaded/.test(el.textContent || "");
  }, { timeout });
  const status = await statusOf(page);
  const ms = Date.now() - started;
  let epub = null;
  if (/Downloaded/.test(status.text)) {
    const m = status.text.match(/Downloaded\s+(\S+\.epub)/);
    const expected = m ? m[1] : null;
    epub = await waitForDownload(before, 8000, expected);
    if (!epub) epub = await saveBlob(page, path.join(outDir, expected || `recovered-${Date.now()}.epub`));
  }
  return { rejected: false, status, fileList, titleVal, authorVal, ms, epub };
}

async function main() {
  mkdirSync(outDir, { recursive: true });
  mkdirSync(shotDir, { recursive: true });

  const ch1 = path.join(fixtures, "chapter-one-illuminated-letters.docx");
  const ch2 = path.join(fixtures, "chapter-two-reading.docx");
  const legacy = path.join(fixtures, "legacy-word97.doc");
  if (!existsSync(ch1) || !existsSync(ch2) || !existsSync(legacy)) {
    throw new Error("missing fixtures in " + fixtures);
  }

  const health = await fetch(BASE + "/");
  if (!health.ok) throw new Error("local server is not serving " + BASE);
  ok(`local server at ${BASE} returned ${health.status}`);

  const puppeteer = await loadPuppeteer();
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage", "--hide-scrollbars"],
  });

  const produced = {};
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 900 });

    // Homepage smoke
    console.log("\n== Homepage still works ==");
    await page.goto(BASE + "/", { waitUntil: "networkidle0", timeout: 30000 });
    const homeH1 = await page.$eval("h1", (el) => el.textContent.trim());
    const homeLink = await page.$eval('a[href="/docx-to-epub/"]', (el) => el.textContent.trim());
    if (homeH1.includes("HTML to EPUB Converter")) ok(`homepage H1: ${homeH1}`);
    else fail("homepage H1 unexpected: " + homeH1);
    if (homeLink) ok(`homepage links to Word page: ${homeLink}`);
    else fail("homepage missing Word to EPUB link");
    await bindDownload(page);
    const beforeHome = new Set(readdirSync(outDir).filter((f) => f.endsWith(".epub")));
    await page.click("#sample-btn");
    await page.waitForFunction(() => /Sample article loaded/i.test(document.getElementById("status")?.textContent || ""), { timeout: 20000 });
    await page.click("#convert-btn");
    await page.waitForFunction(() => /Downloaded/.test(document.getElementById("status")?.textContent || "") || document.getElementById("status")?.dataset.kind === "error", { timeout: 60000 });
    const homeStatus = await statusOf(page);
    let homeEpub = null;
    if (/Downloaded/.test(homeStatus.text)) {
      const m = homeStatus.text.match(/Downloaded\s+(\S+\.epub)/);
      homeEpub = await waitForDownload(beforeHome, 8000, m && m[1]);
      if (!homeEpub) homeEpub = await saveBlob(page, path.join(outDir, m ? m[1] : "home-sample.epub"));
    }
    if (homeEpub) {
      const check = epubcheck(homeEpub);
      if (check.ok) ok(`homepage sample EPUBCheck 0/0/0 (${formatBytes(statSync(homeEpub).size)})`);
      else fail("homepage sample EPUBCheck failed:\n" + check.output.slice(-1500));
    } else fail("homepage sample did not download: " + homeStatus.text);

    // Desktop screenshot of the new page
    console.log("\n== Docx page screenshots ==");
    await page.goto(BASE + "/docx-to-epub/", { waitUntil: "networkidle0", timeout: 30000 });
    const h1 = await page.$eval("h1", (el) => el.textContent.trim());
    if (h1.includes("Word (DOCX) to EPUB Converter") && /word to epub/i.test(h1) === false) {
      // H1 is "Word (DOCX) to EPUB Converter" which contains Word and EPUB; "word to epub" as phrase:
    }
    if (/Word \(DOCX\) to EPUB Converter/.test(h1)) ok(`docx page H1: ${h1}`);
    else fail("docx H1 unexpected: " + h1);
    const titleText = await page.title();
    if (/Word \(DOCX\) to EPUB Converter/.test(titleText) && /word to epub/i.test(titleText.replace(/[()]/g, " "))) {
      ok(`document title targets Word to EPUB: ${titleText}`);
    } else if (/Word/.test(titleText) && /EPUB/.test(titleText)) ok(`document title: ${titleText}`);
    else fail("title missing keyword: " + titleText);
    await page.screenshot({ path: path.join(shotDir, "page-desktop.png"), fullPage: true, type: "png" });
    ok("saved desktop page screenshot");

    const mobile = await browser.newPage();
    await mobile.emulate({
      viewport: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true, isLandscape: false },
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
    });
    await mobile.goto(BASE + "/docx-to-epub/", { waitUntil: "networkidle0", timeout: 30000 });
    const layout = await mobile.evaluate(() => ({
      innerWidth: window.innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      overflowX: document.documentElement.scrollWidth > window.innerWidth + 2,
      convertVisible: !!(document.getElementById("convert-btn")?.getBoundingClientRect().width),
      h1: document.querySelector("h1")?.textContent,
    }));
    await mobile.screenshot({ path: path.join(shotDir, "page-mobile.png"), type: "png" });
    await mobile.screenshot({ path: path.join(shotDir, "page-mobile-full.png"), fullPage: true, type: "png" });
    if (!layout.overflowX && layout.convertVisible) ok(`mobile layout usable (${layout.innerWidth}px, no overflow)`);
    else fail("mobile layout problem: " + JSON.stringify(layout));
    await mobile.close();

    // Legacy .doc rejection
    console.log("\n== Legacy .doc rejection ==");
    const over = await convertUpload(page, [legacy]);
    console.log("  status:", over.status?.text, "files:", over.fileList);
    if (over.rejected && /not supported/i.test(over.status.text) && /\.docx/i.test(over.status.text) && over.fileList.length === 0) {
      ok(`legacy .doc rejected: ${over.status.text}`);
    } else fail(`legacy .doc: rejected=${over.rejected} files=${over.fileList.length} ${over.status?.text}`);

    // Single realistic docx
    console.log("\n== Single realistic .docx ==");
    const one = await convertUpload(page, [ch1]);
    console.log("  prefill title:", one.titleVal);
    console.log("  prefill author:", one.authorVal);
    console.log("  status:", one.status?.text, "ms:", one.ms);
    if (!one.rejected && /Illuminated Letters/i.test(one.titleVal) && /Demo Author/i.test(one.authorVal)) {
      ok(`core properties prefilled title/author (${one.titleVal} / ${one.authorVal})`);
    } else fail(`core properties not prefilled: title=${one.titleVal} author=${one.authorVal}`);
    if (one.epub && /Downloaded/.test(one.status?.text || "")) {
      ok(`single docx converted in ${(one.ms / 1000).toFixed(2)}s to ${path.basename(one.epub)} (${formatBytes(statSync(one.epub).size)})`);
      produced.article = one.epub;
      const info = inspectEpub(one.epub);
      if (info.error) fail("inspect failed: " + info.error);
      else {
        console.log("  images", info.image_count, "tables", info.tables, "toc", info.toc);
        if (info.image_count >= 2 && info.chapter_imgs >= 1) ok(`EPUB has ${info.image_count} image files and ${info.chapter_imgs} <img> in chapters`);
        else fail(`images missing: files=${info.image_count} imgs=${info.chapter_imgs}`);
        if (info.tables >= 1) ok(`EPUB contains ${info.tables} table(s)`);
        else fail("table missing from EPUB");
        if (info.toc.some((t) => /Illuminated Letters/i.test(t)) && info.toc.some((t) => /Paints and gold leaf/i.test(t))) {
          ok(`TOC includes chapter and H2 headings (${info.toc.filter((t)=>!/Cover|Table of Contents|Start/.test(t)).join(" | ")})`);
        } else fail("TOC missing expected headings: " + JSON.stringify(info.toc));
        if (/Lapis lazuli/i.test(info.text) && /header should be dropped/i.test(info.text)) fail("document header leaked into the chapter");
        else if (/Lapis lazuli/i.test(info.text)) ok("table content (Lapis lazuli) is in the chapter; Word header was not");
        else fail("table text missing");
      }
      const check = epubcheck(one.epub);
      console.log("  EPUBCheck", check.ok, `errors=${check.errors} warnings=${check.warnings}`);
      if (check.ok) ok("EPUBCheck 0 errors / 0 warnings on single-docx EPUB");
      else fail("EPUBCheck failed:\n" + check.output.slice(-2000));
    } else fail("single docx did not download: " + (one.status?.text || "no status"));

    // Multi-file
    console.log("\n== Multi-file .docx chapters ==");
    const multi = await convertUpload(page, [ch1, ch2], { title: "Two Chapters on Illumination" });
    console.log("  files:", multi.fileList);
    console.log("  status:", multi.status?.text, "ms:", multi.ms);
    if (multi.epub && /Downloaded/.test(multi.status?.text || "")) {
      ok(`multi-file converted in ${(multi.ms / 1000).toFixed(2)}s to ${path.basename(multi.epub)} (${formatBytes(statSync(multi.epub).size)})`);
      produced.chapters = multi.epub;
      const info = inspectEpub(multi.epub);
      console.log("  TOC:", info.toc);
      const toc = (info.toc || []).join(" | ");
      const i1 = (info.toc || []).findIndex((t) => /Illuminated Letters/i.test(t) || /Chapter One/i.test(t));
      const i2 = (info.toc || []).findIndex((t) => /Reading the Finished Book/i.test(t) || /Chapter Two/i.test(t));
      if (i1 >= 0 && i2 >= 0 && i1 < i2) ok(`TOC chapter order 1→2 (indexes ${i1}, ${i2}): ${toc}`);
      else fail("multi-file TOC labels/order wrong: " + JSON.stringify(info.toc));
      const check = epubcheck(multi.epub);
      if (check.ok) ok("EPUBCheck 0 errors / 0 warnings on multi-docx EPUB");
      else fail("EPUBCheck failed:\n" + check.output.slice(-2000));
    } else fail("multi-file did not download: " + (multi.status?.text || "no status"));
  } finally {
    await browser.close();
  }

  // Calibre
  console.log("\n== Calibre render ==");
  const env = { ...process.env, PYTHONPATH: "/usr/lib/python3/dist-packages" };
  const target = produced.article;
  if (target && existsSync(target)) {
    const pdf = path.join(shotDir, "article.pdf");
    const conv = spawnSync("ebook-convert", [target, pdf, "--paper-size=a5", "--pdf-default-font-size=12", "--pdf-page-numbers"], { encoding: "utf8", timeout: 180000, env });
    if (conv.status !== 0 || !existsSync(pdf)) {
      fail("ebook-convert failed: " + (conv.stderr || conv.stdout || "").slice(-1500));
    } else {
      ok(`ebook-convert wrote article.pdf (${formatBytes(statSync(pdf).size)})`);
      spawnSync("pdftoppm", ["-png", "-r", "140", pdf, path.join(shotDir, "article-page")], { encoding: "utf8", timeout: 60000 });
      const pages = readdirSync(shotDir).filter((n) => n.startsWith("article-page") && n.endsWith(".png")).sort();
      console.log("  pages:", pages.join(", "));
      if (pages[0]) copyFileSync(path.join(shotDir, pages[0]), path.join(shotDir, "cover.png"));
      if (pages[1]) copyFileSync(path.join(shotDir, pages[1]), path.join(shotDir, "toc.png"));
      // pick a later, larger page as table+image
      let best = pages[Math.min(3, pages.length - 1)];
      let bestSize = 0;
      for (const n of pages.slice(2)) {
        const sz = statSync(path.join(shotDir, n)).size;
        if (sz > bestSize) { best = n; bestSize = sz; }
      }
      if (best) copyFileSync(path.join(shotDir, best), path.join(shotDir, "page-with-table-image.png"));
      ok(`saved cover.png, toc.png, page-with-table-image.png (${pages.length} PDF pages)`);
    }
  } else fail("no article EPUB to render");

  console.log("\n== Summary ==");
  for (const r of results) console.log((r.ok ? "  PASS " : "  FAIL ") + r.msg);
  if (failed) {
    console.error(`${failed} check(s) failed`);
    process.exitCode = 1;
  } else {
    console.log("All docx-page checks passed");
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
