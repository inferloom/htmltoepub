#!/usr/bin/env node
/**
 * Validate SEO/GEO markup: JSON-LD parses, FAQ and HowTo text match the
 * visible page, and launch-domain / noindex conventions are in place.
 */
import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SITE = "https://htmltoepubconverter.com";
let failed = 0;

function ok(msg) {
  console.log("OK:", msg);
}
function fail(msg) {
  console.error("FAIL:", msg);
  failed += 1;
}

function norm(s) {
  return String(s || "").replace(/\s+/g, " ").trim();
}

const html = await readFile(path.join(root, "index.html"), "utf8");
const robots = await readFile(path.join(root, "robots.txt"), "utf8");
const sitemap = await readFile(path.join(root, "sitemap.xml"), "utf8");
const llms = await readFile(path.join(root, "llms.txt"), "utf8");
const css = await readFile(path.join(root, "css/styles.css"), "utf8");
const readme = await readFile(path.join(root, "README.md"), "utf8");

const dom = new JSDOM(html);
const doc = dom.window.document;

if (doc.documentElement.getAttribute("lang") === "en") ok("html lang=en");
else fail("html lang should be en");

const h1s = [...doc.querySelectorAll("h1")];
if (h1s.length === 1 && h1s[0].textContent.includes("HTML to EPUB Converter")) {
  ok("single H1 contains “HTML to EPUB Converter”");
} else {
  fail(`expected one H1 with the keyword, found ${h1s.length}: ${h1s.map((el) => el.textContent).join(" | ")}`);
}

const answer = doc.querySelector(".direct-answer, .lede");
if (
  answer &&
  /HTML files/i.test(answer.textContent) &&
  /EPUB 3/i.test(answer.textContent) &&
  /chapter/i.test(answer.textContent) &&
  /browser/i.test(answer.textContent)
) {
  ok("direct-answer intro sits under the H1");
} else {
  fail("missing a direct-answer intro under the H1");
}

const robotsMeta = doc.querySelectorAll('meta[name="robots"]');
const robotsVal = [...robotsMeta].map((el) => el.getAttribute("content") || "").join(" ");
if (/noindex/i.test(robotsVal)) fail(`homepage should be indexable, got robots content: ${robotsVal || "(none)"}`);
else ok("homepage has no noindex robots meta");

const pageTitle = doc.querySelector("title")?.textContent || "";
if (pageTitle.startsWith("HTML to EPUB Converter") && /Merge HTML Files into One Ebook/i.test(pageTitle)) {
  ok("title keeps the core keyword and mentions merging files");
} else {
  fail(`unexpected title: ${pageTitle}`);
}

const uploadHint = doc.querySelector("#upload-hint, .hint");
const hintText = norm(doc.querySelector("#upload-hint")?.textContent || "");
if (hintText === "To keep local images, add the image files along with your HTML.") {
  ok("upload hint is present next to the file input");
} else {
  fail(`upload hint is ${JSON.stringify(hintText)}`);
}

const sampleLink = [...doc.querySelectorAll("a")].find((a) => /View sample ebook and validation results/i.test(a.textContent || ""));
if (sampleLink && (sampleLink.getAttribute("href") || "").includes("/merge-html-files-into-one-epub/")) {
  ok("homepage links to the sample ebook page");
} else {
  fail("missing ‘View sample ebook and validation results’ link");
}

const canonical = doc.querySelector('link[rel="canonical"]');
if (canonical && canonical.getAttribute("href") === SITE + "/") ok("canonical points at the planned domain");
else fail(`canonical is ${canonical && canonical.getAttribute("href")}`);

const theme = doc.querySelector('meta[name="theme-color"]');
if (theme && theme.getAttribute("content")) ok("theme-color is set");
else fail("missing theme-color");

for (const sel of [
  'link[rel="apple-touch-icon"]',
  'link[rel="icon"][type="image/svg+xml"]',
  'link[rel="icon"][type="image/png"]',
  'meta[property="og:image"]',
  'meta[property="og:title"]',
  'meta[property="og:description"]',
  'meta[property="og:url"]',
  'meta[name="twitter:card"]',
  'meta[name="twitter:image"]',
]) {
  if (doc.querySelector(sel)) ok(`present: ${sel}`);
  else fail(`missing: ${sel}`);
}

const ogUrl = doc.querySelector('meta[property="og:url"]')?.getAttribute("content");
const ogImage = doc.querySelector('meta[property="og:image"]')?.getAttribute("content");
if (ogUrl === SITE + "/") ok("og:url uses the planned domain");
else fail(`og:url is ${ogUrl}`);
if (ogImage === SITE + "/og-image.png") ok("og:image uses the planned domain");
else fail(`og:image is ${ogImage}`);

if (doc.querySelector("#privacy") && /Privacy/.test(doc.querySelector("#privacy h2")?.textContent || "")) {
  ok("Privacy & limits section is present");
} else {
  fail("missing Privacy & limits section");
}

const scripts = [...doc.querySelectorAll('script[type="application/ld+json"]')];
if (!scripts.length) fail("no JSON-LD script");
let data;
try {
  data = JSON.parse(scripts[0].textContent);
  ok("JSON-LD parses as JSON");
} catch (err) {
  fail("JSON-LD did not parse: " + err.message);
}

const graph = data && Array.isArray(data["@graph"]) ? data["@graph"] : data ? [data] : [];
const types = new Map(graph.map((node) => [node["@type"], node]));

const app = types.get("WebApplication") || types.get("SoftwareApplication");
if (!app) fail("missing WebApplication or SoftwareApplication JSON-LD");
else {
  if (app.applicationCategory === "UtilitiesApplication") ok("applicationCategory is UtilitiesApplication");
  else fail(`applicationCategory is ${app.applicationCategory}`);
  const price = app.offers && String(app.offers.price);
  if (price === "0") ok("offers.price is 0");
  else fail(`offers.price is ${price}`);
  const os = String(app.operatingSystem || "");
  if (/any/i.test(os)) ok(`operatingSystem is ${os}`);
  else fail(`operatingSystem should mention Any, got ${os}`);
  if (app.url === SITE + "/") ok("WebApplication url uses the planned domain");
  else fail(`WebApplication url is ${app.url}`);
}

const faq = types.get("FAQPage");
const visibleFaqs = [...doc.querySelectorAll("#faq details")].map((el) => ({
  q: norm(el.querySelector("summary")?.textContent),
  a: norm(el.querySelector("p")?.textContent),
}));
if (!faq) fail("missing FAQPage JSON-LD");
else {
  const entities = faq.mainEntity || [];
  if (entities.length !== visibleFaqs.length) {
    fail(`FAQ count mismatch: JSON-LD ${entities.length}, visible ${visibleFaqs.length}`);
  } else {
    ok(`${visibleFaqs.length} visible FAQ items`);
  }
  if (visibleFaqs.length < 8) fail(`expected about 8 FAQ items, found ${visibleFaqs.length}`);
  entities.forEach((entity, i) => {
    const vis = visibleFaqs[i];
    if (!vis) return;
    const name = norm(entity.name);
    const text = norm(entity.acceptedAnswer && entity.acceptedAnswer.text);
    if (name !== vis.q) fail(`FAQ question ${i + 1} mismatch\n  ld: ${name}\n  ui: ${vis.q}`);
    else if (text !== vis.a) fail(`FAQ answer ${i + 1} mismatch\n  ld: ${text}\n  ui: ${vis.a}`);
    else ok(`FAQ ${i + 1} matches: ${vis.q}`);
  });
}

const howto = types.get("HowTo");
const howSection = doc.querySelector("#how");
const visibleSteps = [...(howSection ? howSection.querySelectorAll(".steps li") : [])].map((el) => ({
  name: norm(el.querySelector("h3")?.textContent),
  text: norm(el.querySelector("p")?.textContent),
}));
if (!howto) fail("missing HowTo JSON-LD");
else {
  if (norm(howto.name) !== norm(howSection?.querySelector("h2")?.textContent)) {
    fail(`HowTo name mismatch: ${howto.name} vs ${howSection?.querySelector("h2")?.textContent}`);
  } else {
    ok("HowTo name matches the visible heading");
  }
  const steps = howto.step || [];
  if (steps.length !== visibleSteps.length) fail(`HowTo step count mismatch: JSON-LD ${steps.length}, visible ${visibleSteps.length}`);
  steps.forEach((step, i) => {
    const vis = visibleSteps[i];
    if (!vis) return;
    if (norm(step.name) !== vis.name || norm(step.text) !== vis.text) {
      fail(`HowTo step ${i + 1} mismatch\n  ld: ${step.name} / ${step.text}\n  ui: ${vis.name} / ${vis.text}`);
    } else {
      ok(`HowTo step ${i + 1} matches: ${vis.name}`);
    }
  });
}

if (/^User-agent: \*\s*$/m.test(robots) && /^Allow: \/\s*$/m.test(robots) && robots.includes(`Sitemap: ${SITE}/sitemap.xml`)) {
  ok("robots.txt is in launch form (Allow all + Sitemap)");
} else {
  fail("robots.txt should Allow all and include the sitemap URL\n" + robots);
}

if (sitemap.includes(`${SITE}/`) && sitemap.includes("urlset")) ok("sitemap.xml lists the planned homepage");
else fail("sitemap.xml missing the planned homepage");
if (sitemap.includes(`${SITE}/docx-to-epub/`)) ok("sitemap.xml lists the Word converter");
else fail("sitemap.xml missing /docx-to-epub/");
if (sitemap.includes(`${SITE}/merge-html-files-into-one-epub/`)) ok("sitemap.xml lists the merge sample page");
else fail("sitemap.xml missing /merge-html-files-into-one-epub/");

for (const needle of [
  "in the browser",
  "not uploaded",
  "50 MB",
  "EPUB 3",
  "1600",
  "EPUBCheck",
  "free",
]) {
  if (llms.toLowerCase().includes(needle.toLowerCase())) ok(`llms.txt mentions “${needle}”`);
  else fail(`llms.txt missing “${needle}”`);
}

if (/noindex/i.test(readme) && /robots\.txt/i.test(readme) && /Search Console/i.test(readme)) {
  ok("README explains indexing: noindex, robots.txt, and Search Console");
} else {
  fail("README should explain indexing: where noindex applies, robots.txt, and the sitemap in Search Console");
}

const mergeHtml = await readFile(path.join(root, "merge-html-files-into-one-epub", "index.html"), "utf8");
const mergeDom = new JSDOM(mergeHtml);
const mergeDoc = mergeDom.window.document;
if (mergeDoc.querySelector("h1")?.textContent.includes("Merge Multiple HTML Files into One EPUB")) {
  ok("merge page has the target H1");
} else {
  fail("merge page H1 missing the target phrase");
}
const mergeCanon = mergeDoc.querySelector('link[rel="canonical"]')?.getAttribute("href");
if (mergeCanon === `${SITE}/merge-html-files-into-one-epub/`) ok("merge page canonical is set");
else fail(`merge canonical is ${mergeCanon}`);
const mergeScripts = [...mergeDoc.querySelectorAll('script[type="application/ld+json"]')];
let mergeData;
try {
  mergeData = JSON.parse(mergeScripts[0].textContent);
  ok("merge page JSON-LD parses");
} catch (err) {
  fail("merge page JSON-LD did not parse: " + err.message);
}
const mergeGraph = mergeData && Array.isArray(mergeData["@graph"]) ? mergeData["@graph"] : mergeData ? [mergeData] : [];
const mergeTypes = new Set(mergeGraph.map((node) => node["@type"]));
for (const typ of ["Article", "HowTo", "BreadcrumbList"]) {
  if (mergeTypes.has(typ)) ok(`merge page JSON-LD includes ${typ}`);
  else fail(`merge page JSON-LD missing ${typ}`);
}
const mergeHowto = mergeGraph.find((node) => node["@type"] === "HowTo");
const mergeSteps = [...(mergeDoc.querySelector("#how")?.querySelectorAll(".steps li") || [])].map((el) => ({
  name: norm(el.querySelector("h3")?.textContent),
  text: norm(el.querySelector("p")?.textContent),
}));
if (mergeHowto) {
  const steps = mergeHowto.step || [];
  if (steps.length !== mergeSteps.length) fail(`merge HowTo step count mismatch: JSON-LD ${steps.length}, visible ${mergeSteps.length}`);
  steps.forEach((step, i) => {
    const vis = mergeSteps[i];
    if (!vis) return;
    if (norm(step.name) !== vis.name || norm(step.text) !== vis.text) {
      fail(`merge HowTo step ${i + 1} mismatch`);
    } else ok(`merge HowTo step ${i + 1} matches: ${vis.name}`);
  });
}
const visibleFacts = norm(mergeDoc.body.textContent);
for (const needle of [
  "EPUBCheck v5.4.0",
  "0 fatals / 0 errors / 0 warnings / 0 infos",
  "af714fa2768c9232e9684d0b02d8da61e8340831bfae4590f5cbc9986a30a9ca",
  "3 December 2026, 05:02 UTC",
  "The Blank Page",
  "letter-ornament.png",
]) {
  if (visibleFacts.includes(needle)) ok(`merge page visible text includes “${needle}”`);
  else fail(`merge page missing visible fact “${needle}”`);
}
if (llms.includes("https://htmltoepubconverter.com/merge-html-files-into-one-epub/") && llms.includes("EPUBCheck v5.4.0")) {
  ok("llms.txt describes the merge sample and EPUBCheck result");
} else {
  fail("llms.txt should mention the merge sample page and EPUBCheck v5.4.0");
}

// --- TXT to EPUB pages (English and Simplified Chinese) ----------------------
const TXT_PAGES = {
  "txt-to-epub/index.html": { lang: "en", url: `${SITE}/txt-to-epub/`, h1: "TXT to EPUB Converter" },
  "zh/txt-to-epub/index.html": { lang: "zh-Hans", url: `${SITE}/zh/txt-to-epub/`, h1: "TXT 转 EPUB 转换器" },
};
for (const [page, { lang, url, h1 }] of Object.entries(TXT_PAGES)) {
  const pageDoc = new JSDOM(await readFile(path.join(root, page), "utf8")).window.document;
  const attr = (sel, name) => pageDoc.querySelector(sel)?.getAttribute(name);
  if (pageDoc.documentElement.getAttribute("lang") === lang) ok(`${page}: html lang=${lang}`);
  else fail(`${page}: html lang should be ${lang}`);
  const pageH1 = [...pageDoc.querySelectorAll("h1")];
  if (pageH1.length === 1 && norm(pageH1[0].textContent) === h1) ok(`${page}: one H1 “${h1}”`);
  else fail(`${page}: expected one H1 “${h1}”`);
  if (attr('link[rel="canonical"]', "href") === url) ok(`${page}: canonical is itself`);
  else fail(`${page}: canonical is ${attr('link[rel="canonical"]', "href")}`);
  const alternates = Object.fromEntries([...pageDoc.querySelectorAll('link[rel="alternate"][hreflang]')].map((el) => [el.getAttribute("hreflang"), el.getAttribute("href")]));
  const expected = { en: `${SITE}/txt-to-epub/`, "zh-Hans": `${SITE}/zh/txt-to-epub/`, "x-default": `${SITE}/txt-to-epub/` };
  if (JSON.stringify(alternates) === JSON.stringify(expected)) ok(`${page}: hreflang en, zh-Hans and x-default`);
  else fail(`${page}: hreflang links are ${JSON.stringify(alternates)}`);
  if (attr('meta[property="og:url"]', "content") === url) ok(`${page}: og:url is the page`);
  else fail(`${page}: og:url is ${attr('meta[property="og:url"]', "content")}`);
  const ogImage = attr('meta[property="og:image"]', "content") || "";
  if (ogImage.startsWith(SITE + "/") && existsSync(path.join(root, ogImage.slice(SITE.length + 1)))) ok(`${page}: og:image file exists (${ogImage.slice(SITE.length)})`);
  else fail(`${page}: og:image ${ogImage} is not a file in the site`);
  let graph = [];
  try {
    const data = JSON.parse(pageDoc.querySelector('script[type="application/ld+json"]').textContent);
    graph = data["@graph"] || [data];
    ok(`${page}: JSON-LD parses`);
  } catch (err) {
    fail(`${page}: JSON-LD did not parse: ${err.message}`);
  }
  const node = (type) => graph.find((n) => n["@type"] === type);
  const app = node("WebApplication");
  if (app && app.url === url && String(app.offers?.price) === "0" && app.inLanguage === lang) ok(`${page}: WebApplication url, price and language`);
  else fail(`${page}: WebApplication JSON-LD is missing or wrong`);
  const faqs = [...pageDoc.querySelectorAll("#faq details")].map((el) => ({
    q: norm(el.querySelector("summary")?.textContent),
    a: norm(el.querySelector("p")?.textContent),
  }));
  const entities = node("FAQPage")?.mainEntity || [];
  const faqSame = faqs.length >= 8 && entities.length === faqs.length
    && entities.every((e, i) => norm(e.name) === faqs[i].q && norm(e.acceptedAnswer?.text) === faqs[i].a);
  if (faqSame) ok(`${page}: ${faqs.length} FAQ items match the JSON-LD`);
  else fail(`${page}: FAQ JSON-LD does not match the visible questions (${entities.length} vs ${faqs.length})`);
  const how = pageDoc.querySelector("#how");
  const steps = [...(how?.querySelectorAll(".steps li") || [])].map((el) => ({ name: norm(el.querySelector("h3")?.textContent), text: norm(el.querySelector("p")?.textContent) }));
  const howto = node("HowTo");
  const howSame = howto && norm(howto.name) === norm(how?.querySelector("h2")?.textContent) && howto.step?.length === steps.length
    && howto.step.every((st, i) => norm(st.name) === steps[i].name && norm(st.text) === steps[i].text);
  if (howSame) ok(`${page}: HowTo matches the visible steps`);
  else fail(`${page}: HowTo JSON-LD does not match the visible steps`);
  if (norm(howto?.description) === norm(pageDoc.querySelector(".direct-answer")?.textContent)) ok(`${page}: HowTo description is the visible answer`);
  else fail(`${page}: HowTo description differs from the direct answer`);
  if (/epubcheck/i.test(pageDoc.body.textContent)) fail(`${page}: makes an EPUBCheck claim`);
  else ok(`${page}: makes no EPUBCheck claim`);
  if (sitemap.includes(`<loc>${url}</loc>`)) ok(`sitemap.xml lists ${url}`);
  else fail(`sitemap.xml missing ${url}`);
}
if (llms.includes(`${SITE}/txt-to-epub/`) && llms.includes(`${SITE}/zh/txt-to-epub/`)) ok("llms.txt describes the TXT pages");
else fail("llms.txt should link both TXT pages");
for (const page of ["index.html", "404.html", "docx-to-epub/index.html", "merge-html-files-into-one-epub/index.html"]) {
  const text = await readFile(path.join(root, page), "utf8");
  if (text.includes('href="/txt-to-epub/"')) ok(`${page} links to the TXT converter`);
  else fail(`${page} should link to /txt-to-epub/`);
}

// Every page links to the public repository from its footer, so visitors can
// check the privacy claims against the code.
const REPO_URL = "https://github.com/inferloom/htmltoepub";
for (const page of ["index.html", "404.html", "docx-to-epub/index.html", "merge-html-files-into-one-epub/index.html", "index.url-proxy.html", ...Object.keys(TXT_PAGES)]) {
  const pageDoc = new JSDOM(await readFile(path.join(root, page), "utf8")).window.document;
  if (pageDoc.querySelectorAll(`.site-footer a[href="${REPO_URL}"]`).length === 1) ok(`${page}: footer links to the source code`);
  else fail(`${page}: footer needs exactly one link to ${REPO_URL}`);
}
if (llms.includes(REPO_URL)) ok("llms.txt links to the source code");
else fail(`llms.txt should link to ${REPO_URL}`);

// The feedback address is assembled by js/feedback.js and must not appear in
// page source, structured data or llms.txt (address harvesters read those).
for (const file of ["index.html", "404.html", "docx-to-epub/index.html", "merge-html-files-into-one-epub/index.html", "index.url-proxy.html", ...Object.keys(TXT_PAGES), "llms.txt"]) {
  const text = await readFile(path.join(root, file), "utf8");
  if (/feedback@|mailto:/i.test(text)) fail(`${file} contains an email address or mailto link`);
  else if (file.endsWith(".html") && !(text.includes("data-feedback") && text.includes('src="/js/feedback.js"'))) fail(`${file} lacks the feedback link`);
  else ok(`${file}: feedback link without a visible address in the source`);
}

// Converter pages promise that conversion works offline and that nothing is
// stored. Keep those notes on the pages and keep the shipped code honest: no
// browser storage, and network calls only for the sample files (plus the URL
// proxy, which exists only on the local index.url-proxy.html page).
const CONVERTER_PAGES = ["index.html", "docx-to-epub/index.html", "txt-to-epub/index.html", "zh/txt-to-epub/index.html"];
for (const file of CONVERTER_PAGES) {
  const text = await readFile(path.join(root, file), "utf8");
  const missing = ['data-claim="offline"', 'data-claim="stores-nothing"', 'class="local-note"', 'id="offline-note"', 'src="/js/offline-note.js"']
    .filter((s) => !text.includes(s));
  if (missing.length) fail(`${file} lacks ${missing.join(", ")}`);
  else ok(`${file}: offline and nothing-stored notes present`);
}
{
  const proxyPage = await readFile(path.join(root, "index.url-proxy.html"), "utf8");
  if (/data-claim=|offline-note/.test(proxyPage)) fail("index.url-proxy.html must not claim offline conversion (it fetches through the proxy)");
  else ok("index.url-proxy.html makes no offline claim");
}
for (const file of ["index.html", "index.url-proxy.html"]) {
  const tag = ((await readFile(path.join(root, file), "utf8")).match(/<textarea id="paste"[^>]*>/) || [""])[0];
  if (/autocomplete="off"/.test(tag) && /spellcheck="false"/.test(tag)) ok(`${file}: paste box is not restored by the browser or spell-checked`);
  else fail(`${file}: the paste textarea needs autocomplete="off" and spellcheck="false"`);
}
// Title and author are often filled from the user's file (a Word author is
// usually a real name): the browser must not save them for Back or a
// reopened tab.
for (const file of [...CONVERTER_PAGES, "index.url-proxy.html"]) {
  const text = await readFile(path.join(root, file), "utf8");
  const bad = ["title", "author", "language"].filter((id) => !/autocomplete="off"/.test((text.match(new RegExp(`<input id="${id}"[^>]*>`)) || [""])[0]));
  if (bad.length) fail(`${file}: #${bad.join(", #")} need autocomplete="off"`);
  else ok(`${file}: book detail fields are not restored by the browser`);
}
{
  const STORAGE = /\b(localStorage|sessionStorage|indexedDB|serviceWorker|document\.cookie)\b|\bcaches\.(open|match|keys|has|delete)\b/;
  const NETWORK = /\b(XMLHttpRequest|sendBeacon|WebSocket|EventSource)\b/;
  const ALLOWED_FETCH = /fetch\((proxy\.href|"samples\/article\.html"|"\/samples\/word-sample\.docx"|T\.sampleFile)[,)]/;
  let problems = 0;
  for (const dir of ["js", "vendor"]) {
    for (const name of (await readdir(path.join(root, dir))).filter((n) => /\.(c|m)?js$/.test(n))) {
      const lines = (await readFile(path.join(root, dir, name), "utf8")).split("\n");
      lines.forEach((line, i) => {
        const where = `${dir}/${name}:${i + 1}`;
        if (STORAGE.test(line)) { fail(`${where} uses browser storage`); problems += 1; }
        if (NETWORK.test(line)) { fail(`${where} opens a network channel`); problems += 1; }
        for (const m of line.matchAll(/\bfetch\(/g)) {
          if (!ALLOWED_FETCH.test(line.slice(m.index))) { fail(`${where} calls fetch for something other than a sample file`); problems += 1; }
        }
      });
    }
  }
  if (!problems) ok("shipped JS uses no browser storage and fetches only the sample files (and the local proxy)");
}
if (llms.includes("conversion needs no network") && llms.includes("writes nothing to browser storage")) ok("llms.txt states the offline and nothing-stored facts");
else fail("llms.txt should state that conversion works offline and nothing is stored");

// --- Descriptions, fonts, dates, headers -------------------------------------
const DATED = {
  "index.html": `${SITE}/`,
  "docx-to-epub/index.html": `${SITE}/docx-to-epub/`,
  "merge-html-files-into-one-epub/index.html": `${SITE}/merge-html-files-into-one-epub/`,
  "txt-to-epub/index.html": `${SITE}/txt-to-epub/`,
  "zh/txt-to-epub/index.html": `${SITE}/zh/txt-to-epub/`,
};
// Snippet width: a CJK character takes about two Latin characters' room.
const snippetWidth = (s) => [...s].reduce((n, ch) => n + (/[\u1100-\u11ff\u2e80-\ua4cf\uac00-\ud7af\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(ch) ? 2 : 1), 0);
for (const page of Object.keys(DATED)) {
  const text = await readFile(path.join(root, page), "utf8");
  const pageDoc = new JSDOM(text).window.document;
  const desc = pageDoc.querySelector('meta[name="description"]')?.getAttribute("content") || "";
  const width = snippetWidth(desc);
  if (width >= 70 && width <= 160) ok(`${page}: meta description is ${desc.length} characters (width ${width})`);
  else fail(`${page}: meta description width is ${width} (${desc.length} characters; Google shows about 155)`);
  if (pageDoc.querySelectorAll("time[data-last-updated]").length === 1) ok(`${page}: has a visible "Last updated" date`);
  else fail(`${page}: needs exactly one <time data-last-updated>`);
}
for (const page of ["index.html", "404.html", "docx-to-epub/index.html", "merge-html-files-into-one-epub/index.html", "index.url-proxy.html", ...Object.keys(TXT_PAGES)]) {
  const text = await readFile(path.join(root, page), "utf8");
  if (/fonts\.googleapis\.com|fonts\.gstatic\.com/.test(text)) fail(`${page} still loads Google Fonts`);
  else ok(`${page} does not load Google Fonts`);
}
if (/@font-face/.test(css) && !/url\(\s*["']?https?:/.test(css)) ok("styles.css uses self-hosted fonts only");
else fail("styles.css should define @font-face rules with local URLs only");
if (/^Last updated: \d{4}-\d{2}-\d{2}$/m.test(llms)) ok("llms.txt has a Last updated line");
else fail("llms.txt needs a \"Last updated: YYYY-MM-DD\" line");
{
  const headers = await readFile(path.join(root, "_headers"), "utf8");
  const rules = headers.split(/\n(?=\S)/).filter((block) => !block.trim().startsWith("#"));
  const noindexRules = rules.filter((block) => /x-robots-tag/i.test(block)).map((block) => block.split("\n")[0].trim());
  if (noindexRules.length === 1 && noindexRules[0] === "https://htmltoepubconverter.pages.dev/*") ok("_headers sets noindex only for htmltoepubconverter.pages.dev");
  else fail(`_headers X-Robots-Tag rules: ${JSON.stringify(noindexRules)}`);
}
// The built site (if present) must agree on each page's date in all three places.
try {
  const dist = path.join(root, "dist-site");
  const distSitemap = await readFile(path.join(dist, "sitemap.xml"), "utf8");
  for (const [page, url] of Object.entries(DATED)) {
    const text = await readFile(path.join(dist, page), "utf8");
    const visible = text.match(/<time datetime="([\d-]+)" data-last-updated>/)?.[1];
    const modified = text.match(/"dateModified": "([\d-]+)"/)?.[1];
    const lastmod = distSitemap.match(new RegExp(`<loc>${url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}</loc>\\s*<lastmod>([\\d-]+)</lastmod>`))?.[1];
    if (visible && visible === modified && modified === lastmod) ok(`dist-site ${page}: date ${visible} matches in page, JSON-LD and sitemap`);
    else fail(`dist-site ${page}: dates disagree (visible ${visible}, JSON-LD ${modified}, sitemap ${lastmod})`);
  }
} catch (err) {
  if (err.code === "ENOENT") console.log("SKIP: dist-site not built, date agreement not checked");
  else throw err;
}

if (failed) {
  console.error(`\n${failed} SEO check(s) failed`);
  process.exit(1);
}
console.log("\nAll SEO checks passed");
