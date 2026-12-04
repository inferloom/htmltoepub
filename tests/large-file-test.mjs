#!/usr/bin/env node
/**
 * Large-file and proxy-cap tests through the real browser UI (headless Chrome)
 * plus EPUBCheck on the books that should succeed.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_INPUT_BYTES, PROXY_MAX_BYTES, formatBytes } from "../js/limits.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixtures = path.join(root, "tests", "fixtures");
const outDir = path.join(root, "tests", "output");
const epubcheckJar = path.join(root, "tools", "epubcheck-5.4.0", "epubcheck.jar");
const BASE = process.env.DEMO_URL || "http://127.0.0.1:8877";
const CHROME = process.env.CHROME_PATH || "/usr/bin/google-chrome";

let failed = 0;
function ok(message) {
  console.log("OK:", message);
}
function fail(message) {
  console.error("FAIL:", message);
  failed += 1;
}

function rssKb(pid) {
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const line = status.split("\n").find((l) => l.startsWith("VmRSS:"));
    if (!line) return null;
    return Number(line.replace(/[^0-9]/g, ""));
  } catch {
    return null;
  }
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

async function ensureFixtures() {
  const needed = ["about-10mb.html", "about-40mb.html", "over-60mb.html", "over-20mb.bin", "under-1mb.bin"];
  const missing = needed.filter((name) => !existsSync(path.join(fixtures, name)));
  if (!missing.length) {
    console.log("Fixtures already present:");
  } else {
    console.log("Generating fixtures (missing: " + missing.join(", ") + ")…");
    const gen = spawnSync("python3", [path.join(root, "tests", "generate-fixtures.py")], {
      cwd: root,
      encoding: "utf8",
      timeout: 180_000,
    });
    if (gen.stdout) process.stdout.write(gen.stdout);
    if (gen.stderr) process.stderr.write(gen.stderr);
    if (gen.status !== 0) throw new Error("Fixture generation failed");
  }
  for (const name of needed) {
    const file = path.join(fixtures, name);
    const st = statSync(file);
    console.log(`  ${name}: ${formatBytes(st.size)} (${st.size.toLocaleString()} bytes)`);
  }
}

async function fetchProxy(url) {
  const started = Date.now();
  // server.py must run with --allow-private: these fixtures are on 127.0.0.1.
  const res = await fetch(`${BASE}/proxy?url=${encodeURIComponent(url)}`, { headers: { "X-HTML-To-EPUB": "1" } });
  const body = await res.text();
  return { status: res.status, body: body.trim(), ms: Date.now() - started, bytes: body.length };
}

async function testProxyCaps() {
  console.log("\n== Proxy caps ==");
  const overFile = `${BASE}/tests/fixtures/over-20mb.bin`;
  const underFile = `${BASE}/tests/fixtures/under-1mb.bin`;
  const overStream = `${BASE}/__test/stream?bytes=${25 * 1024 * 1024}`;

  const under = await fetchProxy(underFile);
  if (under.status === 200 && under.bytes === 512 * 1024) {
    ok(`proxy served a ${formatBytes(under.bytes)} file (${under.ms} ms)`);
  } else {
    fail(`expected 200 and 512 KB, got HTTP ${under.status}, ${under.bytes} bytes, ${under.body.slice(0, 180)}`);
  }

  const over = await fetchProxy(overFile);
  const overOk =
    over.status === 413 &&
    /20\.0 MB/.test(over.body) &&
    /25\.0 MB/.test(over.body);
  if (overOk) {
    ok(`Content-Length cap rejected 25 MB file with: ${over.body} (${over.ms} ms)`);
  } else {
    fail(`expected 413 mentioning 25.0 MB and 20.0 MB, got HTTP ${over.status}: ${over.body}`);
  }

  const streamed = await fetchProxy(overStream);
  const streamOk = streamed.status === 413 && /20\.0 MB/.test(streamed.body);
  if (streamOk) {
    ok(`streamed cap (no Content-Length) rejected 25 MB with: ${streamed.body} (${streamed.ms} ms)`);
  } else {
    fail(`expected 413 on streamed 25 MB, got HTTP ${streamed.status}: ${streamed.body}`);
  }
}

function epubcheck(file) {
  if (!existsSync(epubcheckJar)) {
    fail("epubcheck.jar not found; skipped " + file);
    return { ok: false, output: "missing jar" };
  }
  const result = spawnSync("java", ["-jar", epubcheckJar, file], { encoding: "utf8" });
  const output = `${result.stdout || ""}${result.stderr || ""}`.trim();
  const passed = result.status === 0 && /No errors or warnings detected/i.test(output);
  return { ok: passed, output, status: result.status };
}

async function openPage(browser) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  const client = await page.createCDPSession();
  await client.send("Page.setDownloadBehavior", { behavior: "allow", downloadPath: outDir });
  await page.goto(BASE + "/", { waitUntil: "networkidle0", timeout: 30_000 });
  return { page, client };
}

async function waitForStatus(page, predicate, timeout) {
  await page.waitForFunction(predicate, { timeout });
  return page.$eval("#status", (el) => ({
    text: el.textContent,
    kind: el.dataset.kind || "",
    hidden: el.hidden,
  }));
}

async function convertUpload(page, htmlPath, { timeout, title }) {
  // Reset any previous files by reloading so state is clean.
  await page.goto(BASE + "/", { waitUntil: "networkidle0", timeout: 30_000 });
  if (title) {
    await page.$eval("#title", (el, value) => {
      el.value = value;
    }, title);
  }
  const input = await page.$("#files");
  const beforeFiles = new Set(readdirSync(outDir).filter((f) => f.endsWith(".epub")));
  const metricsBefore = await page.metrics();
  const started = Date.now();
  await input.uploadFile(htmlPath);
  // Either an over-limit error appears immediately, or the file list renders.
  await page.waitForFunction(() => {
    const status = document.getElementById("status");
    const list = document.getElementById("file-list");
    const over = status && !status.hidden && status.dataset.kind === "error" && /over the .* limit/.test(status.textContent || "");
    const ready = list && !list.hidden && list.querySelectorAll("li").length > 0;
    return over || ready;
  }, { timeout: 30_000 });

  const early = await page.$eval("#status", (el) => ({
    text: el.textContent,
    kind: el.dataset.kind || "",
    hidden: el.hidden,
  }));
  const fileCount = await page.$eval("#file-list", (el) => (el.hidden ? 0 : el.querySelectorAll("li").length));
  if (early.kind === "error" && /over the .* limit/.test(early.text)) {
    return {
      rejected: true,
      status: early,
      fileCount,
      ms: Date.now() - started,
      epub: null,
      metricsBefore,
      metricsAfter: await page.metrics(),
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
  const metricsAfter = await page.metrics();
  const progressSeen = await page.$eval("#progress", (el) => {
    const bar = document.getElementById("progress-bar");
    return !el.hidden || (bar && parseFloat(bar.style.width) > 0);
  });

  let epub = null;
  if (/Downloaded/.test(status.text)) {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const now = readdirSync(outDir).filter((f) => f.endsWith(".epub"));
      const added = now.filter((f) => !beforeFiles.has(f));
      if (added.length) {
        epub = path.join(outDir, added.sort((a, b) => statSync(path.join(outDir, b)).mtimeMs - statSync(path.join(outDir, a)).mtimeMs)[0]);
        break;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  return {
    rejected: false,
    status,
    fileCount,
    ms,
    epub,
    metricsBefore,
    metricsAfter,
    progressSeen,
  };
}

async function testPasteOverLimit(page) {
  console.log("\n== Paste over-limit ==");
  await page.goto(BASE + "/", { waitUntil: "networkidle0", timeout: 30_000 });
  await page.click('[data-mode-tab="paste"]');
  const started = Date.now();
  await page.evaluate((bytes) => {
    document.getElementById("paste").value = "a".repeat(bytes);
    document.getElementById("paste").dispatchEvent(new Event("input", { bubbles: true }));
  }, 51 * 1024 * 1024);
  const status = await waitForStatus(
    page,
    () => {
      const el = document.getElementById("status");
      return el && !el.hidden && el.dataset.kind === "error" && /over the .* limit/.test(el.textContent || "");
    },
    20_000,
  );
  const ms = Date.now() - started;
  if (/51\.0 MB/.test(status.text) && /50\.0 MB/.test(status.text)) {
    ok(`paste of 51 MB rejected in ${ms} ms: ${status.text}`);
  } else {
    fail(`paste over-limit message was: ${status.text}`);
  }
  // Also confirm Convert does not start a download.
  const before = new Set(readdirSync(outDir).filter((f) => f.endsWith(".epub")));
  await page.click("#convert-btn");
  await new Promise((r) => setTimeout(r, 800));
  const still = await page.$eval("#status", (el) => el.textContent);
  const added = readdirSync(outDir).filter((f) => f.endsWith(".epub") && !before.has(f));
  if (/over the .* limit/.test(still) && added.length === 0) {
    ok("Convert on an over-limit paste did not download an EPUB");
  } else {
    fail(`Convert after over-limit paste: status=${still}, new epubs=${added.join(",")}`);
  }
}

function heapMb(metrics) {
  if (!metrics || !metrics.JSHeapUsedSize) return null;
  return (metrics.JSHeapUsedSize / (1024 * 1024)).toFixed(1);
}

async function main() {
  await mkdir(outDir, { recursive: true });
  await mkdir(fixtures, { recursive: true });

  const health = await fetch(`${BASE}/health`);
  if (!health.ok) throw new Error(`Preview server is not up at ${BASE}`);
  ok(`server health at ${BASE}`);

  await ensureFixtures();
  await testProxyCaps();

  const ten = path.join(fixtures, "about-10mb.html");
  const forty = path.join(fixtures, "about-40mb.html");
  const sixty = path.join(fixtures, "over-60mb.html");
  const tenSize = statSync(ten).size;
  const fortySize = statSync(forty).size;
  const sixtySize = statSync(sixty).size;
  if (tenSize < 9.5 * 1024 * 1024 || tenSize > 12 * 1024 * 1024) {
    fail(`10 MB fixture is ${formatBytes(tenSize)}, expected ~10 MB`);
  }
  if (fortySize < 35 * 1024 * 1024 || fortySize > 50 * 1024 * 1024) {
    fail(`40 MB fixture is ${formatBytes(fortySize)}, expected ~40 MB (and under the 50 MB cap)`);
  }
  if (sixtySize <= MAX_INPUT_BYTES) {
    fail(`60 MB fixture is ${formatBytes(sixtySize)}, expected over 50 MB`);
  } else {
    ok(`fixtures are ${formatBytes(tenSize)}, ${formatBytes(fortySize)}, and ${formatBytes(sixtySize)}`);
  }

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
  const chromePid = browser.process()?.pid;
  const rssBefore = chromePid ? rssKb(chromePid) : null;

  try {
    const { page } = await openPage(browser);

    console.log("\n== Over-limit upload (~60 MB) ==");
    const over = await convertUpload(page, sixty, { timeout: 30_000, title: "Should not convert" });
    if (over.rejected && /60\.|62\.|61\./.test(over.status.text) && /50\.0 MB/.test(over.status.text) && over.fileCount === 0) {
      ok(`upload rejected in ${over.ms} ms, file list empty: ${over.status.text}`);
    } else {
      fail(`over-limit upload: rejected=${over.rejected}, files=${over.fileCount}, ${over.status.text}`);
    }

    await testPasteOverLimit(page);

    console.log("\n== ~10 MB HTML conversion ==");
    const mid = await convertUpload(page, ten, { timeout: 180_000, title: "Ten Megabyte Sample Article" });
    console.log("  status:", mid.status.text);
    console.log("  time:", mid.ms, "ms");
    console.log("  JS heap:", heapMb(mid.metricsBefore), "MB →", heapMb(mid.metricsAfter), "MB");
    const rssMid = chromePid ? rssKb(chromePid) : null;
    if (rssBefore != null && rssMid != null) {
      console.log("  Chrome RSS:", formatBytes(rssBefore * 1024), "→", formatBytes(rssMid * 1024));
    }
    if (mid.rejected) fail("10 MB file was rejected");
    else if (!/Downloaded/.test(mid.status.text) || !mid.epub) fail("10 MB convert did not download an EPUB: " + mid.status.text);
    else {
      const size = statSync(mid.epub).size;
      ok(`10 MB converted in ${(mid.ms / 1000).toFixed(1)}s to ${path.basename(mid.epub)} (${formatBytes(size)})`);
      if (mid.progressSeen) ok("progress bar was shown for the 10 MB job");
      else fail("progress bar was not observed for the 10 MB job");
      const check = epubcheck(mid.epub);
      if (check.ok) ok("EPUBCheck passed on the 10 MB result");
      else fail("EPUBCheck failed on the 10 MB result:\n" + check.output);
    }

    console.log("\n== ~40 MB HTML with large images ==");
    const heavy = await convertUpload(page, forty, { timeout: 300_000, title: "Photo-heavy Sample Article" });
    console.log("  status:", heavy.status.text);
    console.log("  time:", heavy.ms, "ms");
    console.log("  JS heap:", heapMb(heavy.metricsBefore), "MB →", heapMb(heavy.metricsAfter), "MB");
    const rssHeavy = chromePid ? rssKb(chromePid) : null;
    if (rssMid != null && rssHeavy != null) {
      console.log("  Chrome RSS:", formatBytes((rssMid || rssBefore || 0) * 1024), "→", formatBytes(rssHeavy * 1024));
    } else if (rssBefore != null && rssHeavy != null) {
      console.log("  Chrome RSS:", formatBytes(rssBefore * 1024), "→", formatBytes(rssHeavy * 1024));
    }
    if (heavy.rejected) fail("40 MB file was rejected (it should be under the 50 MB cap)");
    else if (!/Downloaded/.test(heavy.status.text) || !heavy.epub) fail("40 MB convert did not download an EPUB: " + heavy.status.text);
    else {
      const size = statSync(heavy.epub).size;
      ok(`40 MB converted in ${(heavy.ms / 1000).toFixed(1)}s to ${path.basename(heavy.epub)} (${formatBytes(size)})`);
      if (/Images .* → /.test(heavy.status.text)) ok("status reported image size before → after: " + heavy.status.text);
      else fail("status did not include image compression totals: " + heavy.status.text);
      if (heavy.progressSeen) ok("progress bar was shown for the 40 MB job");
      else fail("progress bar was not observed for the 40 MB job");
      const check = epubcheck(heavy.epub);
      if (check.ok) ok("EPUBCheck passed on the 40 MB result");
      else fail("EPUBCheck failed on the 40 MB result:\n" + check.output);
    }
  } finally {
    await browser.close();
  }

  console.log("\n== Summary ==");
  if (failed) {
    console.error(`${failed} check(s) failed`);
    process.exitCode = 1;
  } else {
    console.log("All large-file checks passed");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
