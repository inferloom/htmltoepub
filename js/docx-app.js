/**
 * Word (DOCX) to EPUB page — fully client-side.
 */
import {
  MAX_INPUT_BYTES,
  MAX_IMAGES,
  formatBytes,
  utf8Bytes,
  inputTooLargeMessage,
} from "./limits.js";
import { htmlToChapter, sniffImage, decodeDataUrl } from "./extract.js";
import { buildEpub } from "./epub-builder.js";
import { compressImage, compressImageList, retargetImageHrefs } from "./compress.js";
import {
  isLegacyWordDoc,
  isDocxFilename,
  LEGACY_DOC_MESSAGE,
  NOT_DOCX_MESSAGE,
  readCoreProperties,
  docxToHtml,
  summarizeMammothMessages,
} from "./docx-convert.js";

const $ = (id) => document.getElementById("" + id);

const state = {
  files: [], // { name, arrayBuffer, byteSize, html, title, author, messages }
};

const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function parseHTML(html, url) {
  const doc = new DOMParser().parseFromString(html, "text/html");
  if (url) {
    const base = doc.createElement("base");
    base.setAttribute("href", url);
    doc.head.insertBefore(base, doc.head.firstChild);
  }
  return doc;
}

function yieldToMain() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function setStatus(message, kind = "") {
  const el = $("status");
  if (!el) return;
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
  const bar = $("progress-bar");
  const text = $("progress-label");
  if (!wrap) return;
  if (percent == null) {
    wrap.hidden = true;
    wrap.setAttribute("aria-hidden", "true");
    return;
  }
  wrap.hidden = false;
  wrap.setAttribute("aria-hidden", "false");
  const value = Math.max(0, Math.min(100, Math.round(percent)));
  wrap.setAttribute("aria-valuenow", String(value));
  if (bar) bar.style.width = value + "%";
  if (text && label) text.textContent = label;
}

function coverFileSize() {
  const file = $("cover") && $("cover").files && $("cover").files[0];
  return file ? file.size || 0 : 0;
}

function uploadedBytes() {
  let n = 0;
  for (const f of state.files) n += f.byteSize || 0;
  return n + coverFileSize();
}

function assertWithinLimit(bytes, limit = MAX_INPUT_BYTES) {
  if (bytes > limit) throw new Error(inputTooLargeMessage(bytes, limit));
}

async function fileToBytes(file) {
  const buf = await file.arrayBuffer();
  return new Uint8Array(buf);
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
      const size = formatBytes(f.byteSize || 0);
      const extra = f.title ? ` — ${escapeHtml(f.title)}` : "";
      const order = state.files.length > 1 ? `<span class="file-order">${i + 1}.</span> ` : "";
      const moves = state.files.length > 1
        ? `<button type="button" class="linkish" data-move="${i}" data-dir="-1" aria-label="Move ${escapeHtml(f.name)} up"${i === 0 ? " disabled" : ""}>↑</button>
          <button type="button" class="linkish" data-move="${i}" data-dir="1" aria-label="Move ${escapeHtml(f.name)} down"${i === last ? " disabled" : ""}>↓</button>`
        : "";
      return `<li>
        <span>${order}${escapeHtml(f.name)}${extra} <span class="file-size">${size}</span></span>
        <span class="file-actions">${moves}
          <button type="button" class="linkish" data-remove="${i}">Remove</button>
        </span>
      </li>`;
    })
    .join("");
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function maybePrefillMeta() {
  const first = state.files[0];
  if (!first) return;
  if (!$("title").value && first.title) $("title").placeholder = first.title;
  if (!$("author").value && first.author) $("author").placeholder = first.author;
}

async function handleFiles(fileList) {
  // Files chosen or dropped together are added in name order (natural sort:
  // "2-x" before "10-x"); the list can be reordered afterwards.
  const incoming = [...fileList].sort((a, b) => byName.compare(a.name || "", b.name || ""));
  if (!incoming.length) return;
  const incomingSize = incoming.reduce((sum, file) => sum + (file.size || 0), 0);
  const total = uploadedBytes() - coverFileSize() + incomingSize + coverFileSize();
  if (total > MAX_INPUT_BYTES) {
    setStatus(inputTooLargeMessage(total), "error");
    $("files").value = "";
    return;
  }

  for (const file of incoming) {
    const name = file.name || "untitled.docx";
    const data = await fileToBytes(file);
    if (isLegacyWordDoc(data, name)) {
      setStatus(LEGACY_DOC_MESSAGE, "error");
      $("files").value = "";
      return;
    }
    const looksDocx = isDocxFilename(name) || (data[0] === 0x50 && data[1] === 0x4b);
    if (!looksDocx) {
      setStatus(NOT_DOCX_MESSAGE, "error");
      $("files").value = "";
      return;
    }
    const props = await readCoreProperties(data.buffer, JSZip);
    const byteSize = typeof file.size === "number" ? file.size : data.byteLength;
    const entry = {
      name,
      arrayBuffer: data.buffer.slice(0),
      byteSize,
      title: props.title || "",
      author: props.author || "",
    };
    const existing = state.files.findIndex((f) => f.name === name);
    // Adding a file again replaces it in place, keeping its position.
    if (existing >= 0) state.files[existing] = entry;
    else state.files.push(entry);
  }
  renderFileList();
  maybePrefillMeta();
  const used = uploadedBytes();
  setStatus(`Ready to convert ${formatBytes(used)} of ${formatBytes(MAX_INPUT_BYTES)}.`, "ok");
  $("files").value = "";
}

async function readCover() {
  const input = $("cover");
  const file = input.files && input.files[0];
  if (!file) return null;
  const data = await fileToBytes(file);
  const sniff = sniffImage(data, file.type, file.name);
  const raw = {
    data,
    mediaType: sniff ? sniff.mediaType : file.type || "image/jpeg",
    filename: sniff ? `cover.${sniff.ext}` : "cover.jpg",
  };
  return compressImage(raw);
}

async function convert() {
  const btn = $("convert-btn");
  btn.disabled = true;
  setProgress(2, "Checking size");
  try {
    const inputBytes = uploadedBytes();
    assertWithinLimit(inputBytes);
    if (!state.files.length) throw new Error("Upload one or more Word .docx files to convert.");
    await yieldToMain();

    setProgress(8, "Reading Word documents");
    setStatus("Converting Word documents…");

    const bookTitle = $("title").value.trim();
    const bookAuthor = $("author").value.trim();
    const language = $("language").value.trim() || "en";

    const chapters = [];
    const allImages = [];
    let skippedImages = 0;
    let inferredTitle = bookTitle;
    let inferredAuthor = bookAuthor;
    const warningNotes = [];

    for (let s = 0; s < state.files.length; s++) {
      const source = state.files[s];
      setProgress(8 + (30 * s) / state.files.length, `Reading ${source.name}`);
      const converted = await docxToHtml(source.arrayBuffer);
      const warnings = summarizeMammothMessages(converted.messages);
      if (warnings.length) {
        warningNotes.push(`${source.name}: ${warnings.length} warning${warnings.length === 1 ? "" : "s"}`);
      }
      if (!converted.html || !converted.html.trim()) {
        throw new Error(`“${source.name}” did not contain any readable text.`);
      }
      const wrapped = `<!DOCTYPE html><html lang="${language}"><head><meta charset="utf-8"><title>${escapeHtml(
        source.title || source.name.replace(/\.docx?m?$/i, ""),
      )}</title></head><body>${converted.html}</body></html>`;

      const chapter = await htmlToChapter(wrapped, {
        parseHTML,
        extractReadable: false,
        titleHint: state.files.length === 1 ? bookTitle || source.title : source.title,
        authorHint: source.author,
        // Several documents: give each its own image names so they do not collide.
        imageNamePrefix: state.files.length > 1 ? `c${String(s + 1).padStart(3, "0")}-` : "",
        maxImages: MAX_IMAGES,
        resolveImage: async (src) => (src && src.startsWith("data:") ? decodeDataUrl(src) : null),
        yieldFn: yieldToMain,
        onImage: ({ index, total }) => {
          const start = 40;
          const span = 20;
          const frac = total ? index / total : 1;
          const chapterFrac = (s + frac) / state.files.length;
          setProgress(start + span * chapterFrac, `Processing images (${index} of ${total})`);
        },
      });
      if (!inferredTitle) inferredTitle = chapter.title || source.title;
      if (!inferredAuthor && (chapter.author || source.author)) inferredAuthor = chapter.author || source.author;
      chapters.push({
        title: chapter.title,
        bodyXhtml: chapter.bodyXhtml,
        headings: chapter.headings,
      });
      for (const img of chapter.images) allImages.push(img);
      skippedImages += chapter.skippedImages || 0;
      await yieldToMain();
    }

    if (!chapters.length) throw new Error("No content to convert.");

    setProgress(62, "Compressing images");
    setStatus("Compressing images…");
    const compressed = await compressImageList(allImages, { yieldFn: yieldToMain });
    retargetImageHrefs(chapters, compressed.images);

    setProgress(78, "Building EPUB");
    setStatus("Building EPUB…");
    const cover = await readCover();
    await yieldToMain();

    if (typeof JSZip === "undefined") throw new Error("JSZip failed to load. Refresh the page and try again.");

    const result = await buildEpub({
      title: inferredTitle || "Untitled",
      author: inferredAuthor || "",
      language,
      chapters,
      images: compressed.images,
      cover,
      generateCover: true,
      JSZip,
      outputType: "blob",
    });

    setProgress(96, "Downloading");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(result.data);
    a.download = result.filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);

    let done = `Downloaded ${result.filename}`;
    if (result.data && typeof result.data.size === "number") {
      done += ` (${formatBytes(result.data.size)})`;
    }
    const before = compressed.bytesBefore;
    const after = compressed.bytesAfter;
    if (typeof before === "number" && before > 0) {
      done += `. Images ${formatBytes(before)} → ${formatBytes(after)}`;
    }
    done += ".";
    if (skippedImages > 0) {
      done += ` Note: ${skippedImages} image${skippedImages === 1 ? " was" : "s were"} left out (limit ${MAX_IMAGES} per document).`;
    }
    if (warningNotes.length) {
      done += " Some Word features may have been skipped.";
    }
    setProgress(100, "Done");
    setStatus(done, "ok");
  } catch (err) {
    console.error(err);
    setProgress(null);
    setStatus(err.message || String(err), "error");
  } finally {
    btn.disabled = false;
  }
}

const SAMPLE_OFFLINE = "The sample needs an internet connection. Your own files still convert offline.";

async function loadSample() {
  try {
    const res = await fetch("/samples/word-sample.docx").catch(() => {
      throw new Error(SAMPLE_OFFLINE);
    });
    if (!res.ok) throw new Error("Could not load the sample Word document.");
    const buf = await res.arrayBuffer();
    const bytes = new Uint8Array(buf);
    const props = await readCoreProperties(buf, JSZip);
    state.files = [{
      name: "word-sample.docx",
      arrayBuffer: buf,
      byteSize: bytes.byteLength,
      title: props.title || "A Short Guide to Illuminated Letters",
      author: props.author || "Demo Author",
    }];
    if (!$("title").value) $("title").value = state.files[0].title;
    if (!$("author").value) $("author").value = state.files[0].author;
    renderFileList();
    setStatus("Sample Word document loaded. Click Convert & download EPUB.", "ok");
    setProgress(null);
  } catch (err) {
    setStatus(err.message || String(err), "error");
  }
}

function bindUi() {
  const drop = $("dropzone");
  const fileInput = $("files");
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
      renderFileList();
      // Keep keyboard focus with the file that moved.
      const next = $("file-list").querySelector(`[data-move="${j}"][data-dir="${dir}"]:not([disabled])`)
        || $("file-list").querySelector(`[data-move="${j}"]:not([disabled])`);
      if (next) next.focus();
      return;
    }
    const btn = e.target.closest("[data-remove]");
    if (!btn) return;
    const i = Number(btn.getAttribute("data-remove"));
    state.files.splice(i, 1);
    renderFileList();
    if (!state.files.length) setStatus("");
    else setStatus(`Ready to convert ${formatBytes(uploadedBytes())} of ${formatBytes(MAX_INPUT_BYTES)}.`, "ok");
  });

  $("convert-btn").addEventListener("click", convert);
  $("sample-btn").addEventListener("click", loadSample);
  $("cover").addEventListener("change", () => {
    const total = uploadedBytes();
    if (total > MAX_INPUT_BYTES) setStatus(inputTooLargeMessage(total), "error");
  });
}

bindUi();
