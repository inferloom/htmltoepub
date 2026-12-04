#!/usr/bin/env node
/**
 * Headless checks and screenshots for the local Part B preview
 * (homepage copy + merge sample page) at http://127.0.0.1:8877/.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync, existsSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const shotDir = "/workspace/epub-tests/seo2";
const BASE = process.env.DEMO_URL || "http://127.0.0.1:8877";
const CHROME = process.env.CHROME_PATH || "/usr/bin/google-chrome";
const epubcheckJar = path.join(root, "tools", "epubcheck-5.4.0", "epubcheck.jar");
const sampleEpub = path.join(root, "samples", "merge-html", "three-notes-on-making-an-ebook.epub");

let failed = 0;
function ok(msg) { console.log("OK:", msg); }
function fail(msg) { console.error("FAIL:", msg); failed += 1; }

async function loadPuppeteer() {
  const mod = await import("puppeteer-core");
  return mod.default || mod;
}

async function main() {
  mkdirSync(shotDir, { recursive: true });

  const homeRes = await fetch(BASE + "/");
  const homeHtml = await homeRes.text();
  if (homeRes.status !== 200) fail(`homepage HTTP ${homeRes.status}`);
  else ok("homepage HTTP 200");
  if (!homeHtml.includes("Merge HTML Files into One Ebook")) fail("homepage is not the Part B title (is the server serving source?)");
  else ok("127.0.0.1:8877 is serving the Part B source homepage");
  if (!homeHtml.includes("To keep local images, add the image files along with your HTML.")) fail("upload hint missing on served homepage");
  else ok("upload hint is in the served homepage");

  const mergeRes = await fetch(BASE + "/merge-html-files-into-one-epub/");
  const mergeHtml = await mergeRes.text();
  if (mergeRes.status !== 200) fail(`merge page HTTP ${mergeRes.status}`);
  else ok("merge sample page HTTP 200");
  if (!mergeHtml.includes("Merge Multiple HTML Files into One EPUB")) fail("merge page H1 missing");
  else ok("merge page is reachable");

  const missing = await fetch(BASE + "/seo-audit-missing-page-1203");
  const missingHtml = await missing.text();
  if (missing.status !== 404) fail(`local missing path HTTP ${missing.status}, expected 404`);
  else ok("local missing path returns 404");
  if (!/Back to the converter/i.test(missingHtml)) fail("local 404 page missing back link");
  else ok("local 404 page includes Back to the converter");

  const epubRes = await fetch(BASE + "/samples/merge-html/three-notes-on-making-an-ebook.epub");
  if (epubRes.status !== 200) fail(`sample EPUB HTTP ${epubRes.status}`);
  else ok(`sample EPUB is downloadable (${(await epubRes.arrayBuffer()).byteLength} bytes)`);

  if (!existsSync(sampleEpub)) fail("sample EPUB missing on disk");
  else {
    const check = spawnSync("java", ["-jar", epubcheckJar, sampleEpub], { encoding: "utf8" });
    const output = `${check.stdout || ""}${check.stderr || ""}`;
    const passed = check.status === 0 && /No errors or warnings detected/i.test(output);
    if (passed) ok("EPUBCheck v5.4.0: 0 errors, 0 warnings on the frozen sample EPUB");
    else fail("EPUBCheck failed on the sample EPUB:\n" + output);
  }

  const puppeteer = await loadPuppeteer();
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: "new",
    args: ["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage"],
  });

  async function shot(url, name, { width, height, fullPage = false }) {
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (err) => errors.push(String(err)));
    await page.setViewport({ width, height, deviceScaleFactor: 2 });
    await page.goto(url, { waitUntil: "networkidle0", timeout: 30000 });
    const dest = path.join(shotDir, name);
    await page.screenshot({ path: dest, fullPage, type: "png" });
    ok(`screenshot ${dest} (${statSync(dest).size} bytes)`);
    if (errors.length) fail(`${name} pageerror: ${errors.join(" | ")}`);
    else ok(`${name} had no page errors`);
    await page.close();
    return dest;
  }

  await shot(BASE + "/", "homepage-desktop-top.png", { width: 1280, height: 900, fullPage: false });
  await shot(BASE + "/", "homepage-desktop-full.png", { width: 1280, height: 900, fullPage: true });
  await shot(BASE + "/", "homepage-mobile-top.png", { width: 390, height: 844, fullPage: false });
  await shot(BASE + "/", "homepage-mobile-full.png", { width: 390, height: 844, fullPage: true });
  await shot(BASE + "/merge-html-files-into-one-epub/", "sample-desktop-top.png", { width: 1280, height: 900, fullPage: false });
  await shot(BASE + "/merge-html-files-into-one-epub/", "sample-desktop-full.png", { width: 1280, height: 900, fullPage: true });
  await shot(BASE + "/merge-html-files-into-one-epub/", "sample-mobile-top.png", { width: 390, height: 844, fullPage: false });
  await shot(BASE + "/merge-html-files-into-one-epub/", "sample-mobile-full.png", { width: 390, height: 844, fullPage: true });

  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (err) => errors.push(String(err)));
  await page.setViewport({ width: 1280, height: 900 });
  await page.goto(BASE + "/", { waitUntil: "networkidle0", timeout: 30000 });
  const convertBtn = await page.$("#convert-btn");
  const sampleBtn = await page.$("#sample-btn");
  if (!convertBtn || !sampleBtn) fail("converter buttons missing on homepage");
  else ok("converter buttons present");
  await page.click("#sample-btn");
  await page.waitForFunction(() => {
    const el = document.getElementById("status");
    return el && !el.hidden && /Loaded/i.test(el.textContent || "");
  }, { timeout: 15000 }).catch(() => {});
  const status = await page.$eval("#status", (el) => ({ text: el.textContent, kind: el.dataset.kind || "", hidden: el.hidden }));
  if (/Loaded/i.test(status.text || "")) ok(`Load a sample: ${status.text}`);
  else fail(`Load a sample did not succeed: ${JSON.stringify(status)} errors=${errors}`);
  if (errors.length) fail("homepage JS errors: " + errors.join(" | "));
  await page.close();
  await browser.close();

  writeFileSync(path.join(shotDir, "report.txt"), `Part B preview screenshots from ${BASE}\nfailed=${failed}\n`);
  if (failed) {
    console.error(`\n${failed} check(s) failed`);
    process.exit(1);
  }
  console.log("\nAll preview checks passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
