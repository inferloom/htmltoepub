#!/usr/bin/env node
/**
 * Build dist-site/ (the public static site) from the project root.
 *
 * - Copies an explicit allowlist of files. Anything not listed (.env,
 *   server.py, tests, the proxy preview page, ...) is never published.
 * - Stamps every local <script src>, stylesheet <link href> and JS import
 *   with ?v=<content hash>. Browsers cache JS for hours on the live domain;
 *   with the stamp a new page never runs next to cached old modules.
 * - Stamps each page's last-change date (from git) into sitemap.xml
 *   <lastmod>, the page's visible "Last updated" date and JSON-LD
 *   dateModified, and llms.txt.
 * - Checks the result and stops (leaving the old dist-site in place) if
 *   anything looks wrong.
 *
 * Usage: node scripts/build-dist.mjs
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(root, "dist-site");
const tmpDir = path.join(root, "dist-site.tmp");

const FILES = [
  "_headers",
  "_redirects",
  "404.html",
  "apple-touch-icon.png",
  "favicon-192.png",
  "favicon-32.png",
  "favicon.svg",
  "index.html",
  "llms.txt",
  "og-image.png",
  "robots.txt",
  "sitemap.xml",
  "css/styles.css",
  "docx-to-epub/index.html",
  "docx-to-epub/og-image.png",
  "js/app.js",
  "js/compress.js",
  "js/docx-app.js",
  "js/docx-convert.js",
  "js/epub-builder.js",
  "js/extract.js",
  "js/feedback.js",
  "js/offline-note.js",
  "js/limits.js",
  "js/txt-app.js",
  "js/txt-convert.js",
  "js/xhtml.js",
  "merge-html-files-into-one-epub/chapter-with-image.png",
  "merge-html-files-into-one-epub/index.html",
  "merge-html-files-into-one-epub/og-image.png",
  "merge-html-files-into-one-epub/toc.png",
  "samples/article.html",
  "samples/word-sample.docx",
  "samples/merge-html/01-the-blank-page.html",
  "samples/merge-html/02-pictures-on-the-wall.html",
  "samples/merge-html/03-the-table-of-contents.html",
  "samples/merge-html/epubcheck-report.txt",
  "samples/merge-html/letter-ornament.png",
  "samples/merge-html/three-notes-on-making-an-ebook-sources.zip",
  "samples/merge-html/three-notes-on-making-an-ebook.epub",
  "samples/txt/lighthouse-notebook.txt",
  "samples/txt/xinghe-lvren.txt",
  "txt-to-epub/index.html",
  "txt-to-epub/og-image.png",
  "zh/txt-to-epub/index.html",
  "zh/txt-to-epub/og-image.png",
  "vendor/jszip.min.js",
  "vendor/mammoth.browser.min.js",
  "vendor/Readability.js",
];
// Self-hosted fonts and their licences (names carry a content hash).
FILES.push(
  ...(await readdir(path.join(root, "fonts")))
    .filter((name) => /\.woff2$/.test(name) || /^OFL-[\w-]+\.txt$/.test(name))
    .sort()
    .map((name) => `fonts/${name}`),
);

const SITE = "https://htmltoepubconverter.com";
// The only rule in _headers allowed to set X-Robots-Tag.
const NOINDEX_RULE = "https://htmltoepubconverter.pages.dev/*";

// Pages with a "Last updated" date, and the sources whose changes count.
const DATED_PAGES = {
  "index.html": { url: `${SITE}/`, sources: ["index.html", "js", "vendor"] },
  "docx-to-epub/index.html": { url: `${SITE}/docx-to-epub/`, sources: ["docx-to-epub", "js", "vendor"] },
  "merge-html-files-into-one-epub/index.html": {
    url: `${SITE}/merge-html-files-into-one-epub/`,
    sources: ["merge-html-files-into-one-epub", "samples/merge-html"],
  },
  "txt-to-epub/index.html": { url: `${SITE}/txt-to-epub/`, sources: ["txt-to-epub", "js", "vendor", "samples/txt"] },
  "zh/txt-to-epub/index.html": { url: `${SITE}/zh/txt-to-epub/`, sources: ["zh/txt-to-epub", "js", "vendor", "samples/txt"] },
};

// Site pages whose script and stylesheet URLs are stamped. Sample HTML under
// samples/ is user-facing demo input and is copied byte for byte.
const PAGES = [
  "index.html",
  "404.html",
  "docx-to-epub/index.html",
  "merge-html-files-into-one-epub/index.html",
  "txt-to-epub/index.html",
  "zh/txt-to-epub/index.html",
];

const isLocal = (url) => !/^([a-z][a-z0-9+.-]*:|\/\/|#)/i.test(url);

// Group 2 is the URL. These match references that have no query string yet.
const PAGE_REFS = [
  /(<script\b[^>]*?\bsrc=")([^"?#]+\.js)(")/gi,
  /(<link\b[^>]*?\bhref=")([^"?#]+\.css)(")/gi,
];
const JS_REFS = [
  /(\bfrom\s*["'])(\.{1,2}\/[^"'?#]+\.js)(["'])/g,
  /(\bimport\s*\(\s*["'])(\.{1,2}\/[^"'?#]+\.js)(["']\s*\))/g,
  /(\bimport\s*["'])(\.{1,2}\/[^"'?#]+\.js)(["'])/g,
];
// The same references with or without a query string, for the final check.
const ANY_PAGE_REFS = [/<script\b[^>]*?\bsrc="([^"#]+)"/gi, /<link\b[^>]*?\brel="stylesheet"[^>]*?\bhref="([^"#]+)"/gi];
const ANY_JS_REFS = [/\bfrom\s*["']([^"'#]+)["']/g, /\bimport\s*\(\s*["']([^"'#]+)["']/g, /\bimport\s*["']([^"'#]+)["']/g];

function fail(message) {
  console.error("build-dist: " + message);
  process.exit(1);
}

async function listFiles(dir, base = dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await listFiles(full, base)));
    else out.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return out.sort();
}

function localDate(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * When these sources last changed: the newest commit touching them, or today
 * if any of them has uncommitted changes. The same commit always builds the
 * same dates, so a rebuild does not make the site look freshly updated.
 */
function lastChanged(sources) {
  const git = (args) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  try {
    if (git(["status", "--porcelain", "--", ...sources])) return localDate();
    return git(["log", "-1", "--format=%cs", "--", ...sources]) || localDate();
  } catch {
    return localDate();
  }
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
/** The visible date in the page's language: "4 December 2026" or "2026年12月4日". */
const humanDate = (iso, html = "") => {
  const [y, m, d] = iso.split("-").map(Number);
  if (/<html\b[^>]*\blang="zh/i.test(html)) return `${y}年${m}月${d}日`;
  return `${d} ${MONTHS[m - 1]} ${y}`;
};

function stamp(text, patterns, version, refs, file) {
  let result = text;
  for (const re of patterns) {
    result = result.replace(re, (whole, before, url, after) => {
      if (!isLocal(url)) return whole;
      refs.push({ file, url });
      return `${before}${url}?v=${version}${after}`;
    });
  }
  return result;
}

for (const file of FILES) {
  if (!existsSync(path.join(root, file))) fail(`missing source file ${file}`);
}

// One version for the whole build, from the content of everything stamped.
const hash = createHash("sha256");
for (const file of FILES.filter((f) => /\.(js|css|html)$/.test(f)).sort()) {
  hash.update(file + "\0");
  hash.update(await readFile(path.join(root, file)));
}
const version = hash.digest("hex").slice(0, 10);

await rm(tmpDir, { recursive: true, force: true });
for (const file of FILES) {
  const dest = path.join(tmpDir, file);
  await mkdir(path.dirname(dest), { recursive: true });
  await cp(path.join(root, file), dest, { preserveTimestamps: true });
}

const refs = [];
for (const page of PAGES) {
  const full = path.join(tmpDir, page);
  await writeFile(full, stamp(await readFile(full, "utf8"), PAGE_REFS, version, refs, page));
}
for (const file of FILES.filter((f) => f.startsWith("js/") && f.endsWith(".js"))) {
  const full = path.join(tmpDir, file);
  await writeFile(full, stamp(await readFile(full, "utf8"), JS_REFS, version, refs, file));
}

// --- Dates ------------------------------------------------------------------
const problems = [];
const pageDates = {};
let sitemap = await readFile(path.join(tmpDir, "sitemap.xml"), "utf8");
for (const [page, { url, sources }] of Object.entries(DATED_PAGES)) {
  const date = lastChanged(sources);
  pageDates[page] = date;
  const full = path.join(tmpDir, page);
  let html = await readFile(full, "utf8");
  const timeRe = /<time datetime="\d{4}-\d{2}-\d{2}" data-last-updated>[^<]*<\/time>/g;
  const modifiedRe = /"dateModified": "\d{4}-\d{2}-\d{2}"/g;
  if ((html.match(timeRe) || []).length !== 1) problems.push(`${page}: expected one <time ... data-last-updated>`);
  if ((html.match(modifiedRe) || []).length !== 1) problems.push(`${page}: expected one JSON-LD "dateModified"`);
  html = html
    .replace(timeRe, `<time datetime="${date}" data-last-updated>${humanDate(date, html)}</time>`)
    .replace(modifiedRe, `"dateModified": "${date}"`);
  await writeFile(full, html);
  const lastmodRe = new RegExp(`(<loc>${url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}</loc>\\s*<lastmod>)[^<]*(</lastmod>)`);
  if (!lastmodRe.test(sitemap)) problems.push(`sitemap.xml has no <lastmod> for ${url}`);
  sitemap = sitemap.replace(lastmodRe, `$1${date}$2`);
}
await writeFile(path.join(tmpDir, "sitemap.xml"), sitemap);
{
  const full = path.join(tmpDir, "llms.txt");
  const llms = await readFile(full, "utf8");
  const date = [lastChanged(["llms.txt"]), ...Object.values(pageDates)].sort().at(-1);
  if ((llms.match(/^Last updated: \d{4}-\d{2}-\d{2}$/gm) || []).length !== 1) problems.push("llms.txt: expected one \"Last updated: YYYY-MM-DD\" line");
  await writeFile(full, llms.replace(/^Last updated: \d{4}-\d{2}-\d{2}$/m, `Last updated: ${date}`));
}

// --- Checks -----------------------------------------------------------------
const built = await listFiles(tmpDir);
for (const file of built) {
  if (file.split("/").some((part) => part.startsWith("."))) problems.push(`hidden file in output: ${file}`);
}
for (const { file, url } of refs) {
  const target = url.startsWith("/") ? url.slice(1) : path.posix.join(path.posix.dirname(file), url);
  if (!built.includes(path.posix.normalize(target))) problems.push(`${file} refers to ${url}, which is not in the build`);
}
for (const file of [...PAGES, ...FILES.filter((f) => f.startsWith("js/"))]) {
  const text = await readFile(path.join(tmpDir, file), "utf8");
  for (const re of file.endsWith(".html") ? ANY_PAGE_REFS : ANY_JS_REFS) {
    for (const m of text.matchAll(re)) {
      if (isLocal(m[1]) && !m[1].includes(`?v=${version}`)) problems.push(`${file}: unstamped reference ${m[1]}`);
    }
  }
}
// Every local file a page or stylesheet points at (icons, preloads, fonts) must be in the build.
const isBuilt = (from, url) => {
  const clean = url.split(/[?#]/)[0];
  const target = clean.startsWith("/") ? clean.slice(1) : path.posix.join(path.posix.dirname(from), clean);
  return built.includes(path.posix.normalize(target));
};
for (const page of PAGES) {
  const text = await readFile(path.join(tmpDir, page), "utf8");
  for (const m of text.matchAll(/<link\b[^>]*?\bhref="([^"]+)"/gi)) {
    if (isLocal(m[1]) && !isBuilt(page, m[1])) problems.push(`${page}: <link href="${m[1]}"> is not in the build`);
  }
  if (/fonts\.googleapis\.com|fonts\.gstatic\.com/.test(text)) problems.push(`${page}: loads Google Fonts`);
  if (page !== "404.html" && /<meta name="robots" content="[^"]*noindex/i.test(text)) problems.push(`${page}: has a noindex robots meta tag`);
}
for (const file of built.filter((f) => f.endsWith(".css"))) {
  const text = await readFile(path.join(tmpDir, file), "utf8");
  for (const m of text.matchAll(/url\(\s*["']?([^"')]+?)["']?\s*\)/g)) {
    if (m[1].startsWith("data:")) continue;
    if (!isLocal(m[1])) problems.push(`${file}: url(${m[1]}) loads from another site`);
    else if (!isBuilt(file, m[1])) problems.push(`${file}: url(${m[1]}) is not in the build`);
  }
}
// X-Robots-Tag may only be set for the pages.dev copy, never for the real domain.
{
  let rule = null;
  for (const line of (await readFile(path.join(tmpDir, "_headers"), "utf8")).split("\n")) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    if (!/^\s/.test(line)) {
      rule = line.trim();
      continue;
    }
    if (/x-robots-tag/i.test(line) && rule !== NOINDEX_RULE) {
      problems.push(`_headers sets X-Robots-Tag under "${rule}"; only ${NOINDEX_RULE} may be noindex`);
    }
  }
}
const index = await readFile(path.join(tmpDir, "index.html"), "utf8");
if (/id="fetch-btn"|data-mode-tab="url"/.test(index)) {
  problems.push("index.html has the URL tab: the public page would try to use the local proxy");
}
const secretPattern = /cfat_[A-Za-z0-9]|CF_ACCOUNT_TOKEN|CLOUDFLARE_API_TOKEN|BEGIN [A-Z ]*PRIVATE KEY/;
for (const file of built) {
  if (!/\.(html|js|css|txt|xml|svg)$|_redirects$|_headers$/.test(file)) continue;
  if (secretPattern.test(await readFile(path.join(tmpDir, file), "utf8"))) problems.push(`possible secret in ${file}`);
}
if (problems.length) {
  await rm(tmpDir, { recursive: true, force: true });
  fail("checks failed, dist-site left unchanged:\n  - " + problems.join("\n  - "));
}

await rm(outDir, { recursive: true, force: true });
await rename(tmpDir, outDir);
let bytes = 0;
for (const file of built) bytes += (await stat(path.join(outDir, file))).size;
console.log(`build-dist: ${built.length} files, ${(bytes / 1024).toFixed(0)} KB, version ${version}, ${refs.length} stamped references`);
console.log(`build-dist: last updated ${Object.entries(pageDates).map(([page, date]) => `${page} ${date}`).join(", ")}`);
