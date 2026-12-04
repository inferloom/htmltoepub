#!/usr/bin/env node
/**
 * Build the public 3-chapter sample EPUB through the in-browser converter
 * at http://127.0.0.1:8877/, then run EPUBCheck and render a TOC screenshot.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync, mkdirSync, writeFileSync, copyFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { execSync } from "node:child_process";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sampleDir = path.join(root, "samples", "merge-html");
const pageDir = path.join(root, "merge-html-files-into-one-epub");
const outDir = path.join(root, "tests", "output-merge-sample");
const shotDir = path.join(outDir, "calibre");
const epubcheckJar = path.join(root, "tools", "epubcheck-5.4.0", "epubcheck.jar");
const BASE = process.env.DEMO_URL || "http://127.0.0.1:8877";
const CHROME = process.env.CHROME_PATH || "/usr/bin/google-chrome";
const BOOK_TITLE = "Three Notes on Making an Ebook";
const BOOK_AUTHOR = "Demo Author";
const EPUB_NAME = "three-notes-on-making-an-ebook.epub";

async function loadPuppeteer() {
  const mod = await import("puppeteer-core");
  return mod.default || mod;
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
    if (expectedName && now.includes(expectedName) && !before.has(expectedName)) {
      return path.join(outDir, expectedName);
    }
    if (added.length) {
      added.sort((a, b) => statSync(path.join(outDir, b)).mtimeMs - statSync(path.join(outDir, a)).mtimeMs);
      return path.join(outDir, added[0]);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return null;
}

function inspectEpub(file) {
  const py = `
import zipfile, re, sys, json
from pathlib import Path
p = Path(sys.argv[1])
z = zipfile.ZipFile(p)
names = z.namelist()
images = [n for n in names if "/images/" in n or n.lower().endswith((".png",".jpg",".jpeg",".gif",".svg",".webp"))]
nav = next((n for n in names if n.endswith("nav.xhtml")), None)
toc = []
if nav:
    xml = z.read(nav).decode("utf-8", "replace")
    m = re.search(r'<nav[^>]*epub:type="toc"[^>]*>(.*)</nav>', xml, re.S|re.I)
    block = m.group(1) if m else xml
    toc = re.findall(r'<a[^>]*>(.*?)</a>', block, re.S|re.I)
    toc = [re.sub(r'<[^>]+>','', t).strip() for t in toc if t.strip()]
opf = next((n for n in names if n.endswith(".opf")), None)
title = author = ""
if opf:
    xml = z.read(opf).decode("utf-8", "replace")
    tm = re.search(r"<dc:title[^>]*>(.*?)</dc:title>", xml, re.S|re.I)
    am = re.search(r"<dc:creator[^>]*>(.*?)</dc:creator>", xml, re.S|re.I)
    title = re.sub(r"<[^>]+>","", tm.group(1)).strip() if tm else ""
    author = re.sub(r"<[^>]+>","", am.group(1)).strip() if am else ""
chapters = [n for n in names if re.search(r"chapter-.*\\.xhtml$", n)]
has_img = 0
for n in names:
    if n.endswith(".xhtml"):
        xml = z.read(n).decode("utf-8", "replace")
        has_img += len(re.findall(r"<img\\b", xml, re.I))
print(json.dumps({"bytes": p.stat().st_size, "names": names, "images": images,
                  "toc": toc, "chapters": chapters, "title": title, "author": author,
                  "chapter_imgs": has_img}))
`;
  const result = spawnSync("python3", ["-c", py, file], { encoding: "utf8" });
  if (result.status !== 0) throw new Error((result.stderr || result.stdout || "").trim());
  return JSON.parse(result.stdout);
}

async function main() {
  mkdirSync(outDir, { recursive: true });
  mkdirSync(shotDir, { recursive: true });
  mkdirSync(pageDir, { recursive: true });

  const files = [
    path.join(sampleDir, "01-the-blank-page.html"),
    path.join(sampleDir, "02-pictures-on-the-wall.html"),
    path.join(sampleDir, "03-the-table-of-contents.html"),
    path.join(sampleDir, "letter-ornament.png"),
  ];
  for (const f of files) {
    if (!existsSync(f)) throw new Error("missing " + f);
  }

  const puppeteer = await loadPuppeteer();
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: "new",
    args: ["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage"],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  await page.goto(BASE + "/", { waitUntil: "networkidle0", timeout: 30000 });
  await bindDownload(page);
  await page.$eval("#title", (el, v) => { el.value = v; }, BOOK_TITLE);
  await page.$eval("#author", (el, v) => { el.value = v; }, BOOK_AUTHOR);
  const before = new Set(readdirSync(outDir).filter((f) => f.endsWith(".epub")));
  const input = await page.$("#files");
  await input.uploadFile(...files);
  await page.waitForFunction(() => {
    const list = document.getElementById("file-list");
    return list && !list.hidden && list.querySelectorAll("li").length >= 3;
  }, { timeout: 20000 });
  const fileList = await page.$$eval("#file-list > li:not(.file-images)", (lis) => lis.map((li) => li.querySelector("span")?.textContent?.trim() || li.textContent.trim()));
  console.log("file list:", fileList);
  await page.click("#convert-btn");
  await page.waitForFunction(() => {
    const el = document.getElementById("status");
    if (!el || el.hidden) return false;
    return el.dataset.kind === "error" || /Downloaded/.test(el.textContent || "");
  }, { timeout: 120000 });
  const status = await page.$eval("#status", (el) => ({ text: el.textContent, kind: el.dataset.kind || "" }));
  console.log("status:", status);
  if (status.kind === "error") {
    await browser.close();
    throw new Error("conversion failed: " + status.text);
  }
  const m = (status.text || "").match(/Downloaded\s+(\S+\.epub)/);
  const expected = m ? m[1] : EPUB_NAME;
  let epub = await waitForDownload(before, 8000, expected);
  if (!epub) epub = await saveBlob(page, path.join(outDir, expected));
  await browser.close();
  if (!epub || !existsSync(epub)) throw new Error("no epub produced");
  const dest = path.join(sampleDir, EPUB_NAME);
  copyFileSync(epub, dest);
  console.log("wrote", dest, statSync(dest).size);

  const info = inspectEpub(dest);
  console.log("inspect", JSON.stringify(info, null, 2));

  const check = spawnSync("java", ["-jar", epubcheckJar, dest], { encoding: "utf8" });
  const output = `${check.stdout || ""}${check.stderr || ""}`;
  writeFileSync(path.join(sampleDir, "epubcheck-report.txt"), output);
  console.log(output);
  const passed = check.status === 0 && /No errors or warnings detected/i.test(output);
  const ver = (output.match(/EPUBCheck v?([0-9.]+)/i) || [])[1] || "5.4.0";

  const env = { ...process.env, PYTHONPATH: "/usr/lib/python3/dist-packages" };
  const pdf = path.join(shotDir, "sample.pdf");
  const conv = spawnSync("ebook-convert", [dest, pdf, "--paper-size=a5", "--pdf-default-font-size=12", "--pdf-page-numbers"], {
    encoding: "utf8", timeout: 180000, env,
  });
  if (conv.status !== 0) {
    throw new Error("ebook-convert failed: " + (conv.stderr || conv.stdout || "").slice(-2000));
  }
  const ppm = spawnSync("pdftoppm", ["-png", "-r", "140", pdf, path.join(shotDir, "page")], {
    encoding: "utf8", timeout: 60000,
  });
  if (ppm.status !== 0) throw new Error("pdftoppm failed: " + (ppm.stderr || ppm.stdout));
  const pages = readdirSync(shotDir).filter((f) => f.startsWith("page-") && f.endsWith(".png")).sort();
  console.log("pages", pages);

  const hash = createHash("sha256").update(readFileSync(dest)).digest("hex");
  const when = execSync("date -u '+%Y-%m-%d %H:%M UTC'", { encoding: "utf8" }).trim();
  const meta = {
    epubName: EPUB_NAME,
    title: info.title,
    author: info.author,
    toc: info.toc,
    chapters: info.chapters,
    images: info.images,
    chapterImgs: info.chapter_imgs,
    bytes: info.bytes,
    sha256: hash,
    epubcheckVersion: ver,
    epubcheckOk: passed,
    epubcheckStatus: check.status,
    runAt: when,
    statusText: status.text,
    fileList,
    pages,
  };
  writeFileSync(path.join(outDir, "meta.json"), JSON.stringify(meta, null, 2));
  writeFileSync(path.join(sampleDir, "validation.json"), JSON.stringify(meta, null, 2));
  console.log("meta", JSON.stringify(meta, null, 2));
  if (!passed) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
