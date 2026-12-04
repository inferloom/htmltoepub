#!/usr/bin/env node
/**
 * Live-site battery against https://htmltoepubconverter.pages.dev/
 * Realistic Wikipedia article, multi-chapter upload, iPhone viewport,
 * 40 MB convert, 62 MB reject, EPUBCheck, then Calibre page PNGs.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, copyFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { formatBytes } from "../js/limits.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixtures = path.join(root, "tests", "fixtures");
const outDir = path.join(root, "tests", "output-live2");
const shotDir = "/workspace/epub-tests";
const epubcheckJar = path.join(root, "tools", "epubcheck-5.4.0", "epubcheck.jar");
const BASE = process.env.DEMO_URL || "https://htmltoepubconverter.pages.dev";
const CHROME = process.env.CHROME_PATH || "/usr/bin/google-chrome";
const WIKI_DIR = "/tmp/epub-live-fixtures/illuminated";
const CHAP_DIR = "/tmp/epub-live-fixtures/chapters";

let failed = 0;
const results = [];
function ok(message) {
  console.log("OK:", message);
  results.push({ ok: true, message });
}
function fail(message) {
  console.error("FAIL:", message);
  failed += 1;
  results.push({ ok: false, message });
}

async function loadPuppeteer() {
  const candidates = [
    "puppeteer-core",
    path.join(root, "node_modules/puppeteer-core/lib/esm/puppeteer/puppeteer-core.js"),
    "/tmp/epub-shot/node_modules/puppeteer-core/lib/esm/puppeteer/puppeteer-core.js",
  ];
  for (const spec of candidates) {
    try {
      const mod = await import(spec);
      return mod.default || mod;
    } catch {
      /* try next */
    }
  }
  throw new Error("puppeteer-core is not installed");
}

function epubcheck(file) {
  if (!existsSync(epubcheckJar)) {
    return { ok: false, output: "missing jar", errors: -1, warnings: -1 };
  }
  const result = spawnSync("java", ["-jar", epubcheckJar, file], { encoding: "utf8" });
  const output = `${result.stdout || ""}${result.stderr || ""}`.trim();
  const errM = output.match(/(\d+)\s+fatal error/i);
  const err2 = output.match(/(\d+)\s+error/i);
  const warn = output.match(/(\d+)\s+warning/i);
  // EPUBCheck summary line looks like: "Messages: 0 fatals / 0 errors / 0 warnings / 0 infos"
  const sum = output.match(/Messages:\s+(\d+)\s+fatals?\s+\/\s+(\d+)\s+errors?\s+\/\s+(\d+)\s+warnings?/i);
  const errors = sum ? Number(sum[1]) + Number(sum[2]) : (errM ? Number(errM[1]) : 0) + (err2 ? Number(err2[1]) : 0);
  const warnings = sum ? Number(sum[3]) : warn ? Number(warn[1]) : 0;
  const passed = result.status === 0 && /No errors or warnings detected/i.test(output);
  return { ok: passed, output, errors, warnings, status: result.status };
}

function inspectEpub(file) {
  const py = `
import zipfile, re, sys, json
from pathlib import Path
p = Path(sys.argv[1])
z = zipfile.ZipFile(p)
names = z.namelist()
images = [n for n in names if re.search(r"/images/|\\\\images\\\\", n) or "/images/" in n]
# exclude maybe fonts
images = [n for n in names if "/images/" in n]
nav = next((n for n in names if n.endswith("nav.xhtml") or n.endswith("toc.xhtml") or n.endswith("nav.html")), None)
opf = next((n for n in names if n.endswith(".opf")), None)
toc = []
if nav:
    xml = z.read(nav).decode("utf-8", "replace")
    # top-level toc entries: first ol's direct li > a
    # get all a in toc nav
    block = xml
    m = re.search(r'<nav[^>]*epub:type="toc"[^>]*>(.*)</nav>', xml, re.S|re.I)
    if m: block = m.group(1)
    toc = re.findall(r'<a[^>]*>(.*?)</a>', block, re.S|re.I)
    toc = [re.sub(r'<[^>]+>','', t).strip() for t in toc]
    toc = [t for t in toc if t]
spine = []
if opf:
    xml = z.read(opf).decode("utf-8", "replace")
    ids = re.findall(r'<itemref[^>]*idref="([^"]+)"', xml)
    id_href = dict(re.findall(r'<item[^>]*id="([^"]+)"[^>]*href="([^"]+)"', xml))
    if not id_href:
        id_href = dict(re.findall(r'<item[^>]*href="([^"]+)"[^>]*id="([^"]+)"', xml))
        # swapped? try both orders already
    # retry more permissively
    for item in re.findall(r'<item\\b[^>]*>', xml):
        im = re.search(r'\\bid="([^"]+)"', item)
        hm = re.search(r'\\bhref="([^"]+)"', item)
        if im and hm: id_href[im.group(1)] = hm.group(1)
    spine = [id_href.get(i, i) for i in ids]
print(json.dumps({
  "file": str(p),
  "bytes": p.stat().st_size,
  "entries": len(names),
  "images": images,
  "image_count": len(images),
  "nav": nav,
  "toc": toc,
  "spine": spine,
}))
`;
  const result = spawnSync("python3", ["-c", py, file], { encoding: "utf8" });
  if (result.status !== 0) {
    return { error: (result.stderr || result.stdout || "inspect failed").trim() };
  }
  try {
    return JSON.parse(result.stdout);
  } catch (e) {
    return { error: "bad inspect json: " + result.stdout + result.stderr };
  }
}

async function waitForStatus(page, predicate, timeout) {
  await page.waitForFunction(predicate, { timeout });
  return page.$eval("#status", (el) => ({
    text: el.textContent,
    kind: el.dataset.kind || "",
    hidden: el.hidden,
  }));
}

async function waitForDownload(outDir, beforeFiles, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const now = readdirSync(outDir).filter((f) => f.endsWith(".epub"));
    const added = now.filter((f) => !beforeFiles.has(f));
    if (added.length) {
      added.sort((a, b) => statSync(path.join(outDir, b)).mtimeMs - statSync(path.join(outDir, a)).mtimeMs);
      return path.join(outDir, added[0]);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return null;
}

async function preparePage(page, { title, author, readable } = {}) {
  await page.goto(BASE + "/", { waitUntil: "networkidle0", timeout: 45_000 });
  if (title) {
    await page.$eval("#title", (el, value) => { el.value = value; }, title);
  }
  if (author) {
    await page.$eval("#author", (el, value) => { el.value = value; }, author);
  }
  if (readable === false) {
    await page.$eval("#readable", (el) => { el.checked = false; });
  }
}

async function bindDownload(page) {
  const client = await page.createCDPSession();
  await client.send("Page.setDownloadBehavior", { behavior: "allow", downloadPath: outDir });
  await page.evaluate(() => {
    if (window.__epubHookInstalled) return;
    window.__epubHookInstalled = true;
    window.__lastEpubBlob = null;
    const orig = URL.createObjectURL;
    URL.createObjectURL = function (obj) {
      if (obj instanceof Blob) window.__lastEpubBlob = obj;
      return orig.call(URL, obj);
    };
  });
  return client;
}

async function saveBlobFromPage(page, destPath) {
  const b64 = await page.evaluate(async () => {
    const blob = window.__lastEpubBlob;
    if (!blob) return null;
    const buf = await blob.arrayBuffer();
    const bytes = new Uint8Array(buf);
    const chunk = 0x4000;
    let binary = "";
    for (let i = 0; i < bytes.length; i += chunk) {
      const slice = bytes.subarray(i, i + chunk);
      binary += String.fromCharCode.apply(null, slice);
    }
    return btoa(binary);
  });
  if (!b64) return null;
  const { writeFileSync } = await import("node:fs");
  writeFileSync(destPath, Buffer.from(b64, "base64"));
  return destPath;
}

function latestDownloadFallback(beforeFiles) {
  const dirs = [outDir, path.join(os.homedir(), "Downloads")];
  let best = null;
  let bestMtime = 0;
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir).filter((f) => f.endsWith(".epub"))) {
      if (dir === outDir && beforeFiles.has(name)) continue;
      const full = path.join(dir, name);
      try {
        const st = statSync(full);
        if (st.mtimeMs > bestMtime) {
          best = full;
          bestMtime = st.mtimeMs;
        }
      } catch {}
    }
  }
  return best;
}

async function convertFiles(page, files, { timeout, title, author, readable } = {}) {
  await preparePage(page, { title, author, readable });
  await bindDownload(page);
  const input = await page.$("#files");
  const beforeFiles = new Set(readdirSync(outDir).filter((f) => f.endsWith(".epub")));
  const started = Date.now();
  await input.uploadFile(...files);
  await page.waitForFunction(() => {
    const status = document.getElementById("status");
    const list = document.getElementById("file-list");
    const over = status && !status.hidden && status.dataset.kind === "error" && /over the .* limit/.test(status.textContent || "");
    const ready = list && !list.hidden && list.querySelectorAll("li").length > 0;
    return over || ready;
  }, { timeout: 60_000 });

  const early = await page.$eval("#status", (el) => ({
    text: el.textContent,
    kind: el.dataset.kind || "",
    hidden: el.hidden,
  }));
  // Chapter rows only (images are listed in a nested row); drop the "1. " order number.
  const fileList = await page.$$eval("#file-list > li:not(.file-images)", (lis) =>
    lis.map((li) => (li.querySelector("span")?.textContent?.trim() || li.textContent.trim()).replace(/^\d+\.\s*/, ""))
  );
  if (early.kind === "error" && /over the .* limit/.test(early.text)) {
    return {
      rejected: true,
      status: early,
      fileList,
      fileCount: fileList.length,
      ms: Date.now() - started,
      epub: null,
      progressSeen: false,
    };
  }

  await page.click("#convert-btn");
  const status = await waitForStatus(
    page,
    () => {
      const el = document.getElementById("status");
      if (!el || el.hidden) return false;
      const text = el.textContent || "";
      return el.dataset.kind === "error" || /Downloaded/.test(text);
    },
    timeout,
  );
  const ms = Date.now() - started;
  const progressSeen = await page.$eval("#progress", (el) => {
    const bar = document.getElementById("progress-bar");
    const label = document.getElementById("progress-label");
    return !el.hidden || (bar && parseFloat(bar.style.width) > 0) || /Done|Download/i.test(label?.textContent || "");
  });
  let epub = null;
  if (/Downloaded/.test(status.text)) {
    epub = await waitForDownload(outDir, beforeFiles, 20_000);
    if (!epub) {
      const fallback = latestDownloadFallback(beforeFiles);
      if (fallback) {
        const dest = path.join(outDir, path.basename(fallback));
        if (fallback !== dest) copyFileSync(fallback, dest);
        epub = dest;
        console.log("  recovered download from", fallback);
      }
    }
    if (!epub) {
      const dest = path.join(outDir, "recovered-" + Date.now() + ".epub");
      epub = await saveBlobFromPage(page, dest);
      if (epub) console.log("  recovered EPUB from in-page blob");
    }
  }
  return {
    rejected: false,
    status,
    fileList,
    fileCount: fileList.length,
    ms,
    epub,
    progressSeen,
  };
}

async function checkLayout(page) {
  return page.evaluate(() => {
    const vw = window.innerWidth;
    const docW = document.documentElement.scrollWidth;
    const btn = document.getElementById("convert-btn");
    const title = document.getElementById("title");
    const converter = document.getElementById("converter");
    const tabs = document.querySelector(".tabs");
    const h1 = document.getElementById("page-title") || document.querySelector("h1");
    function box(el) {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), visible: r.width > 0 && r.height > 0 };
    }
    return {
      innerWidth: vw,
      innerHeight: window.innerHeight,
      scrollWidth: docW,
      overflowX: docW > vw + 2,
      overflowBy: docW - vw,
      convert: box(btn),
      title: box(title),
      converter: box(converter),
      tabs: box(tabs),
      h1: box(h1),
    };
  });
}

async function main() {
  await mkdir(outDir, { recursive: true });
  await mkdir(shotDir, { recursive: true });

  const wikiHtml = path.join(WIKI_DIR, "Illuminated-manuscript.html");
  const wikiImages = readdirSync(path.join(WIKI_DIR, "images")).map((n) => path.join(WIKI_DIR, "images", n));
  const chapFiles = [
    path.join(CHAP_DIR, "01-why-offline.html"),
    path.join(CHAP_DIR, "02-how-epub-is-built.html"),
    path.join(CHAP_DIR, "03-reading-the-book.html"),
    path.join(CHAP_DIR, "chapter-banner.png"),
  ];
  const forty = path.join(fixtures, "about-40mb.html");
  const sixty = path.join(fixtures, "over-60mb.html");

  if (!existsSync(wikiHtml)) throw new Error("missing wiki fixture " + wikiHtml);
  if (!existsSync(forty) || !existsSync(sixty)) throw new Error("missing large fixtures");
  console.log("Live URL:", BASE);
  console.log("Wiki HTML:", formatBytes(statSync(wikiHtml).size), "+", wikiImages.length, "images");
  console.log("40 MB fixture:", formatBytes(statSync(forty).size));
  console.log("62 MB fixture:", formatBytes(statSync(sixty).size));

  const puppeteer = await loadPuppeteer();
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    args: [
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--hide-scrollbars",
      "--js-flags=--max-old-space-size=4096",
    ],
  });

  const produced = {};

  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 900 });
    const client = await page.createCDPSession();
    await client.send("Page.setDownloadBehavior", { behavior: "allow", downloadPath: outDir });

    // ---------- 1. Realistic Wikipedia article ----------
    console.log("\n== 1. Realistic Wikipedia article (Illuminated manuscript) ==");
    const wikiFiles = [wikiHtml, ...wikiImages];
    let wiki = await convertFiles(page, wikiFiles, {
      timeout: 240_000,
      title: "Illuminated manuscript",
      author: "Wikipedia contributors",
    });
    console.log("  files listed:", wiki.fileCount, wiki.fileList);
    console.log("  status:", wiki.status?.text);
    console.log("  time:", wiki.ms, "ms");
    if (wiki.rejected) {
      fail("Wikipedia fixture was rejected: " + wiki.status.text);
    } else if (!/Downloaded/.test(wiki.status?.text || "") || !wiki.epub) {
      fail("Wikipedia convert did not download an EPUB: " + (wiki.status?.text || "no status") + (wiki.status?.kind === "error" ? " (error)" : ""));
      // retry with readable off if extraction failed
      if (/empty|no content|nothing to convert|could not/i.test(wiki.status?.text || "")) {
        console.log("  Retrying with 'Extract readable content' off…");
        wiki = await convertFiles(page, wikiFiles, {
          timeout: 240_000,
          title: "Illuminated manuscript",
          author: "Wikipedia contributors",
          readable: false,
        });
        console.log("  retry status:", wiki.status?.text);
      }
    }
    if (/Downloaded/.test(wiki.status?.text || "") && wiki.epub) {
      const size = statSync(wiki.epub).size;
      ok(`Wikipedia article converted in ${(wiki.ms / 1000).toFixed(1)}s to ${path.basename(wiki.epub)} (${formatBytes(size)}, ${size} bytes)`);
      produced.article = wiki.epub;
      const info = inspectEpub(wiki.epub);
      if (info.error) fail("Could not inspect Wikipedia EPUB: " + info.error);
      else {
        console.log("  images in EPUB:", info.image_count, info.images.slice(0, 8).map((n) => n.split("/").pop()).join(", "), info.image_count > 8 ? "…" : "");
        console.log("  TOC entries (" + info.toc.length + "):", info.toc.slice(0, 12).join(" | "));
        if (info.image_count >= 10) ok(`Wikipedia EPUB contains ${info.image_count} images (expected many of the 47 uploaded figures)`);
        else fail(`Wikipedia EPUB only has ${info.image_count} images; expected at least 10 of 47 uploaded`);
        if (info.toc.length >= 5) ok(`Wikipedia EPUB TOC has ${info.toc.length} entries, first: "${info.toc[0]}"`);
        else fail(`Wikipedia EPUB TOC too short (${info.toc.length}): ${JSON.stringify(info.toc)}`);
      }
      const check = epubcheck(wiki.epub);
      console.log("  EPUBCheck:", check.ok ? "pass" : "FAIL", `errors=${check.errors} warnings=${check.warnings}`);
      if (check.ok) ok("EPUBCheck 0 errors / 0 warnings on Wikipedia EPUB");
      else fail("EPUBCheck failed on Wikipedia EPUB:\n" + check.output.slice(-2000));
    }

    // ---------- 2. Multi-file chapters ----------
    console.log("\n== 2. Multi-file upload: 3 chapters ==");
    const multi = await convertFiles(page, chapFiles, {
      timeout: 120_000,
      title: "Three Short Chapters on Ebooks",
      author: "Live Site Test",
    });
    console.log("  files listed:", multi.fileCount, multi.fileList);
    console.log("  status:", multi.status?.text);
    console.log("  time:", multi.ms, "ms");
    if (multi.rejected) fail("Multi-chapter upload was rejected: " + multi.status.text);
    else if (!/Downloaded/.test(multi.status?.text || "") || !multi.epub) {
      fail("Multi-chapter convert did not download an EPUB: " + (multi.status?.text || "no status"));
    } else {
      const size = statSync(multi.epub).size;
      ok(`Multi-chapter converted in ${(multi.ms / 1000).toFixed(1)}s to ${path.basename(multi.epub)} (${formatBytes(size)}, ${size} bytes)`);
      produced.chapters = multi.epub;
      const listedHtml = (multi.fileList || []).map((t) => t.split(/\s+/)[0]);
      const orderOk =
        listedHtml[0]?.includes("01-why-offline") &&
        listedHtml[1]?.includes("02-how-epub-is-built") &&
        listedHtml[2]?.includes("03-reading-the-book");
      if (orderOk && multi.fileCount === 3) ok("File list shows 3 HTML chapters in upload order");
      else fail(`File list order unexpected (count=${multi.fileCount}): ${JSON.stringify(multi.fileList)}`);

      const info = inspectEpub(multi.epub);
      if (info.error) fail("Could not inspect multi-chapter EPUB: " + info.error);
      else {
        console.log("  spine:", info.spine);
        console.log("  TOC:", info.toc);
        console.log("  images:", info.image_count, info.images);
        const tocText = info.toc.join(" | ");
        const ch1 = /Why People Read Offline/i.test(tocText);
        const ch2 = /How an EPUB Is Built/i.test(tocText);
        const ch3 = /Reading the Finished Book/i.test(tocText);
        const i1 = info.toc.findIndex((t) => /Why People Read Offline/i.test(t));
        const i2 = info.toc.findIndex((t) => /How an EPUB Is Built/i.test(t));
        const i3 = info.toc.findIndex((t) => /Reading the Finished Book/i.test(t));
        if (ch1 && ch2 && ch3 && i1 < i2 && i2 < i3) {
          ok(`TOC chapter order is 1→2→3 (indexes ${i1}, ${i2}, ${i3})`);
        } else {
          fail(`TOC chapter order wrong: ${JSON.stringify(info.toc)}`);
        }
        if (info.image_count >= 2) ok(`Multi-chapter EPUB includes ${info.image_count} images (cover + banner, or banner twice)`);
        else if (info.image_count >= 1) ok(`Multi-chapter EPUB includes ${info.image_count} image file(s)`);
        else fail("Multi-chapter EPUB has no images; chapter 2 banner was missing");
      }
      const check = epubcheck(multi.epub);
      console.log("  EPUBCheck:", check.ok ? "pass" : "FAIL", `errors=${check.errors} warnings=${check.warnings}`);
      if (check.ok) ok("EPUBCheck 0 errors / 0 warnings on multi-chapter EPUB");
      else fail("EPUBCheck failed on multi-chapter EPUB:\n" + check.output.slice(-2000));
    }

    // ---------- 3. Mobile viewport ----------
    console.log("\n== 3. iPhone-size viewport ==");
    const mobile = await browser.newPage();
    await mobile.emulate({
      viewport: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true, isLandscape: false },
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
    });
    await mobile.goto(BASE + "/", { waitUntil: "networkidle0", timeout: 45_000 });
    await bindDownload(mobile);
    const layout = await checkLayout(mobile);
    console.log("  layout:", JSON.stringify(layout));
    await mobile.screenshot({ path: path.join(shotDir, "mobile-iphone-top.png"), type: "png" });
    await mobile.screenshot({ path: path.join(shotDir, "mobile-iphone-full.png"), type: "png", fullPage: true });
    ok(`Saved mobile screenshots (${layout.innerWidth}×${layout.innerHeight})`);
    if (layout.convert?.visible && layout.title?.visible && layout.h1?.visible && layout.converter?.visible) {
      ok("Convert button, title field, converter and H1 are visible at iPhone size");
    } else {
      fail("Key controls not visible at iPhone size: " + JSON.stringify(layout));
    }
    if (!layout.overflowX) ok("No horizontal overflow at 390px width");
    else fail(`Horizontal overflow of ${layout.overflowBy}px at iPhone width`);

    const beforeMobile = new Set(readdirSync(outDir).filter((f) => f.endsWith(".epub")));
    const startedMob = Date.now();
    await mobile.$eval("#title", (el) => { el.value = "Mobile Viewport Sample"; });
    await mobile.$eval("#author", (el) => { el.value = "Live Site Test"; });
    await mobile.click("#sample-btn");
    await mobile.waitForFunction(() => /Sample article loaded/i.test(document.getElementById("status")?.textContent || ""), { timeout: 30_000 });
    await mobile.click("#convert-btn");
    const mobStatus = await waitForStatus(
      mobile,
      () => {
        const el = document.getElementById("status");
        if (!el || el.hidden) return false;
        return el.dataset.kind === "error" || /Downloaded/.test(el.textContent || "");
      },
      120_000,
    );
    const mobMs = Date.now() - startedMob;
    console.log("  mobile convert status:", mobStatus.text, "in", mobMs, "ms");
    let mobEpub = null;
    if (/Downloaded/.test(mobStatus.text)) mobEpub = await waitForDownload(outDir, beforeMobile);
    if (mobEpub) {
      produced.mobile = mobEpub;
      ok(`Mobile viewport conversion worked in ${(mobMs / 1000).toFixed(1)}s: ${path.basename(mobEpub)} (${formatBytes(statSync(mobEpub).size)})`);
      const check = epubcheck(mobEpub);
      if (check.ok) ok("EPUBCheck 0 errors / 0 warnings on mobile-converted EPUB");
      else fail("EPUBCheck failed on mobile-converted EPUB:\n" + check.output.slice(-2000));
    } else {
      fail("Mobile viewport conversion did not download an EPUB: " + mobStatus.text);
    }
    // screenshot after convert so progress/status is visible
    await mobile.screenshot({ path: path.join(shotDir, "mobile-iphone-after-convert.png"), type: "png" });
    await mobile.close();

    if (process.env.SKIP_LARGE === "1") {
      console.log("\n== 4. Large files skipped (SKIP_LARGE=1) ==");
    } else {
    // ---------- 4. Large files ----------
    console.log("\n== 4a. 62 MB over-limit upload ==");
    const over = await convertFiles(page, [sixty], { timeout: 30_000, title: "Should not convert" });
    console.log("  status:", over.status?.text, "ms:", over.ms, "files:", over.fileCount);
    if (
      over.rejected &&
      /60\.|62\.|61\.|65\./.test(over.status.text) &&
      /50\.0 MB/.test(over.status.text) &&
      over.fileCount === 0
    ) {
      ok(`62 MB upload rejected in ${over.ms} ms with message: ${over.status.text}`);
    } else {
      fail(`62 MB upload: rejected=${over.rejected}, files=${over.fileCount}, ${over.status?.text}`);
    }

    console.log("\n== 4b. 40 MB photo fixture ==");
    const heavy = await convertFiles(page, [forty], { timeout: 300_000, title: "Photo-heavy Sample Article" });
    console.log("  status:", heavy.status?.text);
    console.log("  time:", heavy.ms, "ms");
    if (heavy.rejected) fail("40 MB file was rejected (it should be under the 50 MB cap): " + heavy.status.text);
    else if (!/Downloaded/.test(heavy.status?.text || "") || !heavy.epub) {
      fail("40 MB convert did not download an EPUB: " + (heavy.status?.text || "no status"));
    } else {
      const size = statSync(heavy.epub).size;
      ok(`40 MB converted in ${(heavy.ms / 1000).toFixed(1)}s to ${path.basename(heavy.epub)} (${formatBytes(size)}, ${size} bytes)`);
      produced.heavy = heavy.epub;
      if (/Images .* → /.test(heavy.status.text)) ok("40 MB status reported image compression: " + heavy.status.text);
      else fail("40 MB status did not include image compression totals: " + heavy.status.text);
      if (heavy.progressSeen) ok("Progress bar was shown for the 40 MB job");
      else fail("Progress bar was not observed for the 40 MB job");
      const check = epubcheck(heavy.epub);
      console.log("  EPUBCheck:", check.ok ? "pass" : "FAIL", `errors=${check.errors} warnings=${check.warnings}`);
      if (check.ok) ok("EPUBCheck 0 errors / 0 warnings on 40 MB EPUB");
      else fail("EPUBCheck failed on 40 MB EPUB:\n" + check.output.slice(-2000));
    }
    } // end SKIP_LARGE else
  } finally {
    await browser.close();
  }

  // ---------- Calibre render ----------
  console.log("\n== 6. Calibre render to PNG ==");
  const renderTargets = [
    { key: "article", epub: produced.article, prefix: "article" },
    { key: "chapters", epub: produced.chapters, prefix: "chapters" },
  ].filter((t) => t.epub && existsSync(t.epub));

  for (const t of renderTargets) {
    const pdf = path.join(shotDir, `${t.prefix}.pdf`);
    const conv = spawnSync(
      "ebook-convert",
      [t.epub, pdf, "--paper-size=a5", "--pdf-default-font-size=12", "--pdf-page-numbers"],
      {
        encoding: "utf8",
        timeout: 180_000,
        env: { ...process.env, PYTHONPATH: "/usr/lib/python3/dist-packages" },
      },
    );
    if (conv.status !== 0 || !existsSync(pdf)) {
      fail(`ebook-convert failed for ${t.prefix}: ${(conv.stderr || conv.stdout || "").slice(-1500)}`);
      continue;
    }
    ok(`ebook-convert wrote ${t.prefix}.pdf (${formatBytes(statSync(pdf).size)})`);
    const ppm = spawnSync("pdftoppm", ["-png", "-r", "140", pdf, path.join(shotDir, `${t.prefix}-page`)], {
      encoding: "utf8",
      timeout: 60_000,
    });
    if (ppm.status !== 0) {
      fail(`pdftoppm failed for ${t.prefix}: ${ppm.stderr}`);
      continue;
    }
    const pages = readdirSync(shotDir)
      .filter((n) => n.startsWith(`${t.prefix}-page`) && n.endsWith(".png"))
      .sort();
    console.log("  rendered pages:", pages.join(", "));
    if (!pages.length) {
      fail(`No PNG pages for ${t.prefix}`);
      continue;
    }
    // Copy friendlier names: cover = page 1, toc = page 2 if present, image page later
    const p1 = path.join(shotDir, pages[0]);
    copyFileSync(p1, path.join(shotDir, `${t.prefix}-cover.png`));
    if (pages[1]) {
      copyFileSync(path.join(shotDir, pages[1]), path.join(shotDir, `${t.prefix}-toc.png`));
      if (t.prefix === "chapters") {
        copyFileSync(path.join(shotDir, pages[1]), path.join(shotDir, "chapters-toc-fixed.png"));
      }
    }
    // pick a later page that is larger (likely has an image)
    let imgPage = pages[Math.min(3, pages.length - 1)];
    let best = { name: imgPage, size: 0 };
    for (const n of pages.slice(2)) {
      const sz = statSync(path.join(shotDir, n)).size;
      if (sz > best.size) best = { name: n, size: sz };
    }
    if (best.name) copyFileSync(path.join(shotDir, best.name), path.join(shotDir, `${t.prefix}-with-image.png`));
    ok(`Saved ${t.prefix}-cover.png, ${t.prefix}-toc.png, ${t.prefix}-with-image.png (${pages.length} PDF pages)`);
  }

  const report = {
    liveUrl: BASE,
    failed,
    results,
    produced: Object.fromEntries(
      Object.entries(produced).map(([k, v]) => [k, { path: v, bytes: v && existsSync(v) ? statSync(v).size : 0 }]),
    ),
    screenshots: readdirSync(shotDir)
      .filter((n) => n.endsWith(".png"))
      .map((n) => ({ name: n, bytes: statSync(path.join(shotDir, n)).size })),
  };
  await writeFile(path.join(shotDir, "report.json"), JSON.stringify(report, null, 2));

  console.log("\n== Summary ==");
  for (const r of results) console.log((r.ok ? "  PASS " : "  FAIL ") + r.message);
  if (failed) {
    console.error(`${failed} check(s) failed`);
    process.exitCode = 1;
  } else {
    console.log("All live-site checks passed");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
