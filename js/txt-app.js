/**
 * TXT to EPUB page (English and Chinese) — fully client-side.
 * Interface text comes from STRINGS, picked by the page's <html lang>.
 */
import { MAX_INPUT_BYTES, formatBytes } from "./limits.js";
import { sniffImage } from "./extract.js";
import { buildEpub } from "./epub-builder.js";
import { compressImage } from "./compress.js";
import {
  decodeTxt,
  normalizeText,
  guessLanguage,
  findBookInfo,
  splitChapters,
  toEpubChapters,
  txtBookStyles,
} from "./txt-convert.js";

const $ = (id) => document.getElementById(id);

// Thousands separators in the page's language ("1,605").
const fmt = (n) => numberFormat.format(n);

const STRINGS = {
  en: {
    locale: "en",
    defaultLanguage: "en",
    ready: (used, max) => `Ready to convert ${used} of ${max}.`,
    tooLarge: (size, max) => `The files add up to ${size}, over the ${max} limit. Remove a file or split the text, then try again.`,
    notText: (name) => `“${name}” does not look like a plain text file. Upload .txt files only.`,
    empty: (name) => `“${name}” is empty.`,
    noFiles: "Upload one or more .txt files to convert.",
    noJsZip: "JSZip failed to load. Refresh the page and try again.",
    remove: "Remove",
    moveUp: (name) => `Move ${name} up`,
    moveDown: (name) => `Move ${name} down`,
    chapters: (n) => (n === 1 ? "1 chapter" : `${fmt(n)} chapters`),
    noHeadings: "no chapter headings",
    previewTitle: (name) => `Preview of ${name}`,
    previewEncoding: (enc, auto) => `Encoding: ${enc}${auto ? " (detected)" : ""}`,
    previewLayout: { line: "Paragraphs: one per line", wrapped: "Paragraphs: wrapped lines joined" },
    previewChapters: (n) => (n === 1 ? "1 chapter:" : `${fmt(n)} chapters, starting with:`),
    previewNoHeadings: "No chapter headings found, so the text becomes one chapter (very long text is split into several files).",
    previewHint: "If the text looks garbled, pick the right encoding under Text encoding.",
    more: (n) => `…and ${fmt(n)} more`,
    stepCheck: "Checking files",
    stepSplit: "Finding chapters",
    stepBuild: "Building EPUB",
    stepDownload: "Downloading",
    stepDone: "Done",
    building: "Building EPUB…",
    downloaded: (file, size, n) => `Downloaded ${file} (${size}) with ${n === 1 ? "1 chapter" : `${fmt(n)} chapters`}.`,
    sampleFile: "/samples/txt/lighthouse-notebook.txt",
    sampleName: "lighthouse-notebook.txt",
    sampleLoaded: "Sample text loaded. Click Convert & download EPUB.",
    sampleFailed: "Could not load the sample text.",
    sampleOffline: "The sample needs an internet connection. Your own files still convert offline.",
    tocTitle: "Table of Contents",
  },
  zh: {
    locale: "zh-CN",
    defaultLanguage: "zh-Hans",
    ready: (used, max) => `已添加 ${used}（上限 ${max}），可以转换了。`,
    tooLarge: (size, max) => `文件合计 ${size}，超过了 ${max} 的上限。请移除部分文件或把文本拆开后再试。`,
    notText: (name) => `“${name}”看起来不是纯文本文件，请只上传 .txt 文件。`,
    empty: (name) => `“${name}”是空文件。`,
    noFiles: "请先添加一个或多个 .txt 文件。",
    noJsZip: "JSZip 没有加载成功，请刷新页面后重试。",
    remove: "移除",
    moveUp: (name) => `把 ${name} 上移`,
    moveDown: (name) => `把 ${name} 下移`,
    chapters: (n) => `${fmt(n)} 章`,
    noHeadings: "未找到章节标题",
    previewTitle: (name) => `预览：${name}`,
    previewEncoding: (enc, auto) => `编码：${enc}${auto ? "（自动识别）" : ""}`,
    previewLayout: { line: "分段：每行一段", wrapped: "分段：已合并折行" },
    previewChapters: (n) => `共 ${fmt(n)} 章，开头几章：`,
    previewNoHeadings: "没有找到章节标题，全文将作为一章（很长的文本会自动拆成多个文件）。",
    previewHint: "如果文字显示为乱码，请在“文本编码”里手动选择正确的编码。",
    more: (n) => `……还有 ${fmt(n)} 章`,
    stepCheck: "检查文件",
    stepSplit: "识别章节",
    stepBuild: "生成 EPUB",
    stepDownload: "下载",
    stepDone: "完成",
    building: "正在生成 EPUB……",
    downloaded: (file, size, n) => `已下载 ${file}（${size}），共 ${fmt(n)} 章。`,
    sampleFile: "/samples/txt/xinghe-lvren.txt",
    sampleName: "星河旅人.txt",
    sampleLoaded: "示例文本已载入，点击“转换并下载 EPUB”。",
    sampleFailed: "示例文本载入失败。",
    sampleOffline: "示例文件需要联网下载。你自己的文件断网也能转换。",
    tocTitle: "目录",
  },
};

const numberFormat = new Intl.NumberFormat(document.documentElement.lang || "en");
const PAGE_LANG = (document.documentElement.lang || "en").toLowerCase().startsWith("zh") ? "zh" : "en";
const T = STRINGS[PAGE_LANG];
// formatBytes says "820 bytes"; Chinese pages say "820 字节".
const formatSize = (n) => (PAGE_LANG === "zh" ? formatBytes(n).replace(/ bytes?$/, " 字节") : formatBytes(n));

const ENCODING_NAMES = {
  "utf-8": "UTF-8",
  gbk: "GBK / GB18030",
  gb18030: "GBK / GB18030",
  big5: "Big5",
  shift_jis: "Shift_JIS",
  "euc-jp": "EUC-JP",
  "euc-kr": "EUC-KR",
  "utf-16le": "UTF-16 LE",
  "utf-16be": "UTF-16 BE",
  "windows-1252": "Windows-1252",
  "windows-1251": "Windows-1251",
};
const encodingName = (enc) => ENCODING_NAMES[enc] || String(enc).toUpperCase();

const TOC_TITLES = { zh: "目录", ja: "目次", ko: "목차" };

const state = {
  files: [], // { name, bytes, byteSize, text, encoding, info, result }
  languageEdited: false,
};

const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function yieldToMain() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function setStatus(message, kind = "") {
  const el = $("status");
  if (!message) {
    el.hidden = true;
    el.textContent = "";
    el.dataset.kind = "";
    return;
  }
  el.hidden = false;
  el.textContent = message;
  el.dataset.kind = kind;
}

function setProgress(percent, label) {
  const wrap = $("progress");
  if (percent == null) {
    wrap.hidden = true;
    wrap.setAttribute("aria-hidden", "true");
    return;
  }
  wrap.hidden = false;
  wrap.setAttribute("aria-hidden", "false");
  const value = Math.max(0, Math.min(100, Math.round(percent)));
  wrap.setAttribute("aria-valuenow", String(value));
  $("progress-bar").style.width = value + "%";
  if (label) $("progress-label").textContent = label;
}

const baseName = (name) => String(name || "").replace(/\.(txt|text)$/i, "").replace(/^《(.+)》$/, "$1").trim();

function coverFileSize() {
  const file = $("cover").files && $("cover").files[0];
  return file ? file.size || 0 : 0;
}

function uploadedBytes() {
  return state.files.reduce((n, f) => n + f.byteSize, 0) + coverFileSize();
}

function readyMessage() {
  return T.ready(formatSize(uploadedBytes()), formatSize(MAX_INPUT_BYTES));
}

/** Text files have almost no zero bytes, except UTF-16. */
function looksBinary(bytes, encoding) {
  if (encoding.startsWith("utf-16")) return false;
  const n = Math.min(bytes.length, 8192);
  let zeros = 0;
  for (let i = 0; i < n; i++) if (bytes[i] === 0) zeros += 1;
  return zeros > n * 0.01;
}

function options() {
  return { encoding: $("encoding").value, layout: $("layout").value, split: $("split").checked };
}

/** Decode (with the chosen encoding) and find chapters for one file. */
function analyze(entry) {
  const opts = options();
  const decoded = decodeTxt(entry.bytes, { encoding: opts.encoding, languageHint: navigator.language });
  entry.text = normalizeText(decoded.text);
  entry.encoding = decoded.encoding;
  entry.info = findBookInfo(entry.text);
  entry.result = splitChapters(entry.text, {
    split: opts.split,
    layout: opts.layout,
    fallbackTitle: state.files.length > 1 || !entry.info.title ? baseName(entry.name) : entry.info.title,
  });
}

function suggestedTitle() {
  const first = state.files[0];
  if (!first) return "";
  return first.info.title || baseName(first.name);
}

function refreshMeta() {
  const first = state.files[0];
  $("title").placeholder = suggestedTitle() || $("title").dataset.placeholder;
  $("author").placeholder = (first && first.info.author) || $("author").dataset.placeholder;
  if (first && !state.languageEdited) {
    $("language").value = guessLanguage(first.text) || T.defaultLanguage;
  }
}

function renderFileList() {
  const list = $("file-list");
  if (!state.files.length) {
    list.innerHTML = "";
    list.hidden = true;
    return;
  }
  list.hidden = false;
  const last = state.files.length - 1;
  list.innerHTML = state.files
    .map((f, i) => {
      const order = state.files.length > 1 ? `<span class="file-order">${i + 1}.</span> ` : "";
      const chapters = f.result.headings ? T.chapters(f.result.chapters.length) : T.noHeadings;
      const moves = state.files.length > 1
        ? `<button type="button" class="linkish" data-move="${i}" data-dir="-1" aria-label="${escapeHtml(T.moveUp(f.name))}"${i === 0 ? " disabled" : ""}>↑</button>
          <button type="button" class="linkish" data-move="${i}" data-dir="1" aria-label="${escapeHtml(T.moveDown(f.name))}"${i === last ? " disabled" : ""}>↓</button>`
        : "";
      return `<li>
        <span>${order}${escapeHtml(f.name)} <span class="file-size">${formatSize(f.byteSize)} · ${escapeHtml(encodingName(f.encoding))} · ${escapeHtml(chapters)}</span></span>
        <span class="file-actions">${moves}
          <button type="button" class="linkish" data-remove="${i}">${escapeHtml(T.remove)}</button>
        </span>
      </li>`;
    })
    .join("");
}

function renderPreview() {
  const box = $("preview");
  const first = state.files[0];
  if (!first) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  const opts = options();
  const r = first.result;
  $("preview-title").textContent = T.previewTitle(first.name);
  $("preview-meta").textContent = [
    T.previewEncoding(encodingName(first.encoding), opts.encoding === "auto"),
    T.previewLayout[r.layout],
  ].join(" · ");
  const lines = [];
  for (const line of first.text.slice(0, 4000).split("\n")) {
    if (line.trim()) lines.push(line.trim().slice(0, 160));
    if (lines.length >= 8) break;
  }
  $("preview-text").textContent = lines.join("\n");
  const list = $("preview-chapters");
  if (r.headings) {
    const shown = r.chapters.slice(0, 6).map((c) => `<li>${escapeHtml(c.title)}</li>`);
    if (r.chapters.length > 6) shown.push(`<li class="more">${escapeHtml(T.more(r.chapters.length - 6))}</li>`);
    $("preview-chapters-label").textContent = T.previewChapters(r.chapters.length);
    list.innerHTML = shown.join("");
    list.hidden = false;
  } else {
    $("preview-chapters-label").textContent = T.previewNoHeadings;
    list.innerHTML = "";
    list.hidden = true;
  }
  $("preview-hint").textContent = T.previewHint;
}

function reanalyzeAll() {
  for (const f of state.files) analyze(f);
  renderFileList();
  renderPreview();
  refreshMeta();
}

async function handleFiles(fileList) {
  // Files chosen or dropped together are added in name order (natural sort:
  // "2.txt" before "10.txt"); the list can be reordered afterwards.
  const incoming = [...fileList].sort((a, b) => byName.compare(a.name || "", b.name || ""));
  if (!incoming.length) return;
  const replaced = state.files.filter((f) => incoming.some((file) => file.name === f.name));
  const total = uploadedBytes() - replaced.reduce((n, f) => n + f.byteSize, 0)
    + incoming.reduce((sum, file) => sum + (file.size || 0), 0);
  if (total > MAX_INPUT_BYTES) {
    setStatus(T.tooLarge(formatSize(total), formatSize(MAX_INPUT_BYTES)), "error");
    $("files").value = "";
    return;
  }
  // Check the whole batch first, so a bad file leaves the list as it was.
  const entries = [];
  for (const file of incoming) {
    const name = file.name || "untitled.txt";
    const bytes = new Uint8Array(await file.arrayBuffer());
    const entry = { name, bytes, byteSize: bytes.byteLength };
    let problem = bytes.length ? "" : T.empty(name);
    if (!problem) {
      analyze(entry);
      if (looksBinary(bytes, entry.encoding)) problem = T.notText(name);
      else if (!entry.text.trim()) problem = T.empty(name);
    }
    if (problem) {
      setStatus(problem, "error");
      $("files").value = "";
      return;
    }
    entries.push(entry);
    await yieldToMain();
  }
  for (const entry of entries) {
    const existing = state.files.findIndex((f) => f.name === entry.name);
    // Adding a file again replaces it in place, keeping its position.
    if (existing >= 0) state.files[existing] = entry;
    else state.files.push(entry);
  }
  // Chapter titles for text before the first heading depend on the file count.
  reanalyzeAll();
  setStatus(readyMessage(), "ok");
  $("files").value = "";
}

async function readCover() {
  const file = $("cover").files && $("cover").files[0];
  if (!file) return null;
  const data = new Uint8Array(await file.arrayBuffer());
  const sniff = sniffImage(data, file.type, file.name);
  return compressImage({
    data,
    mediaType: sniff ? sniff.mediaType : file.type || "image/jpeg",
    filename: sniff ? `cover.${sniff.ext}` : "cover.jpg",
  });
}

async function convert() {
  const btn = $("convert-btn");
  btn.disabled = true;
  setProgress(2, T.stepCheck);
  try {
    if (!state.files.length) throw new Error(T.noFiles);
    const total = uploadedBytes();
    if (total > MAX_INPUT_BYTES) throw new Error(T.tooLarge(formatSize(total), formatSize(MAX_INPUT_BYTES)));
    if (typeof JSZip === "undefined") throw new Error(T.noJsZip);
    await yieldToMain();

    setProgress(10, T.stepSplit);
    reanalyzeAll();
    await yieldToMain();

    const first = state.files[0];
    const title = $("title").value.trim() || suggestedTitle() || "Untitled";
    const author = $("author").value.trim() || first.info.author || "";
    const language = $("language").value.trim() || guessLanguage(first.text) || T.defaultLanguage;
    // Each file's chapters in turn; a part heading in one file does not nest the next file.
    const epubChapters = [];
    for (const f of state.files) {
      const list = f.result.chapters.filter((ch) => ch.paragraphs.length || ch.kind === "part");
      // One file: its opening text (or the whole text with no headings) is named after the book.
      if (state.files.length === 1 && list[0] && (list[0].kind === "front" || !f.result.headings)) {
        list[0] = { ...list[0], title };
      }
      for (const ch of toEpubChapters(list)) epubChapters.push(ch);
    }
    if (!epubChapters.length) throw new Error(T.empty(first.name));

    setProgress(30, T.stepBuild);
    setStatus(T.building);
    const cover = await readCover();
    await yieldToMain();
    const result = await buildEpub({
      title,
      author,
      language,
      chapters: epubChapters,
      cover,
      generateCover: true,
      extraStyles: txtBookStyles(language),
      tocTitle: TOC_TITLES[language.toLowerCase().split("-")[0]] || STRINGS.en.tocTitle,
      JSZip,
      outputType: "blob",
      onProgress: (percent) => setProgress(35 + percent * 0.6, T.stepBuild),
    });

    setProgress(97, T.stepDownload);
    const a = document.createElement("a");
    a.href = URL.createObjectURL(result.data);
    a.download = result.filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);

    const count = epubChapters.filter((c) => c.toc !== false).length;
    setProgress(100, T.stepDone);
    setStatus(T.downloaded(result.filename, formatSize(result.data.size), count), "ok");
  } catch (err) {
    console.error(err);
    setProgress(null);
    setStatus(err.message || String(err), "error");
  } finally {
    btn.disabled = false;
  }
}

async function loadSample() {
  try {
    const res = await fetch(T.sampleFile).catch(() => {
      throw new Error(T.sampleOffline);
    });
    if (!res.ok) throw new Error(T.sampleFailed);
    const bytes = new Uint8Array(await res.arrayBuffer());
    const entry = { name: T.sampleName, bytes, byteSize: bytes.byteLength };
    state.files = [entry];
    reanalyzeAll();
    setProgress(null);
    setStatus(T.sampleLoaded, "ok");
  } catch (err) {
    setStatus(err.message || String(err), "error");
  }
}

function bindUi() {
  const drop = $("dropzone");
  const fileInput = $("files");
  $("title").dataset.placeholder = $("title").placeholder;
  $("author").dataset.placeholder = $("author").placeholder;
  drop.addEventListener("click", () => fileInput.click());
  drop.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      fileInput.click();
    }
  });
  fileInput.addEventListener("change", (e) => handleFiles(e.target.files));
  ["dragenter", "dragover"].forEach((ev) => {
    drop.addEventListener(ev, (e) => {
      e.preventDefault();
      drop.classList.add("is-over");
    });
  });
  ["dragleave", "drop"].forEach((ev) => {
    drop.addEventListener(ev, (e) => {
      e.preventDefault();
      drop.classList.remove("is-over");
    });
  });
  drop.addEventListener("drop", (e) => {
    if (e.dataTransfer?.files?.length) handleFiles(e.dataTransfer.files);
  });

  $("file-list").addEventListener("click", (e) => {
    const move = e.target.closest("[data-move]");
    if (move) {
      const i = Number(move.getAttribute("data-move"));
      const dir = move.getAttribute("data-dir");
      const j = i + Number(dir);
      if (j < 0 || j >= state.files.length) return;
      [state.files[i], state.files[j]] = [state.files[j], state.files[i]];
      reanalyzeAll();
      // Keep keyboard focus with the file that moved.
      const next = $("file-list").querySelector(`[data-move="${j}"][data-dir="${dir}"]:not([disabled])`)
        || $("file-list").querySelector(`[data-move="${j}"]:not([disabled])`);
      if (next) next.focus();
      return;
    }
    const btn = e.target.closest("[data-remove]");
    if (!btn) return;
    state.files.splice(Number(btn.getAttribute("data-remove")), 1);
    reanalyzeAll();
    setStatus(state.files.length ? readyMessage() : "", "ok");
  });

  for (const id of ["encoding", "layout", "split"]) {
    $(id).addEventListener("change", () => {
      if (state.files.length) reanalyzeAll();
    });
  }
  $("language").addEventListener("input", () => {
    state.languageEdited = true;
  });
  $("convert-btn").addEventListener("click", convert);
  $("sample-btn").addEventListener("click", loadSample);
  $("cover").addEventListener("change", () => {
    const total = uploadedBytes();
    if (total > MAX_INPUT_BYTES) setStatus(T.tooLarge(formatSize(total), formatSize(MAX_INPUT_BYTES)), "error");
  });
}

bindUi();
