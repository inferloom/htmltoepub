import {
  htmlToChapter,
  decodeDataUrl,
  decodeHtmlBytes,
  fallbackEncodingForLanguage,
  imageNameCandidates,
  sniffImage,
  resolveUrl,
} from "./extract.js";
import { buildEpub } from "./epub-builder.js";
import { compressImage, compressImageList, retargetImageHrefs } from "./compress.js";
import {
  MAX_INPUT_BYTES,
  MAX_IMAGES,
  MAX_IMAGE_FETCHES,
  formatBytes,
  utf8Bytes,
  inputTooLargeMessage,
} from "./limits.js";

const $ = (id) => document.getElementById("" + id);

/**
 * The same script runs the public static page and the local preview page
 * (index.url-proxy.html, served by server.py). Only the preview page has the
 * "From a URL" tab; only then are pages and remote images fetched through
 * the local /proxy.
 */
function proxyAvailable() {
  return Boolean($("fetch-btn")) && location.protocol !== "file:";
}

const state = {
  mode: "upload",
  files: [], // { name, html, byteSize, encoding }
  imagesByName: new Map(), // basename -> { data, mediaType, name }
  pastedHtml: "",
  sourceUrl: "",
  fetchedHtml: "",
  fetchedBytes: 0,
  imageFetches: 0,
  remoteImageBytes: 0,
  remoteBudget: 0,
};

const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function yieldToMain() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function setStatus(message, kind = "") {
  const el = $("status");
  el.textContent = message || "";
  el.dataset.kind = kind;
  el.hidden = !message;
}

function setProgress(percent, label) {
  const wrap = $("progress");
  const bar = $("progress-bar");
  const text = $("progress-label");
  if (!wrap) return;
  if (percent == null) {
    wrap.hidden = true;
    wrap.setAttribute("aria-hidden", "true");
    if (bar) bar.style.width = "0%";
    return;
  }
  const pct = Math.max(0, Math.min(100, Math.round(percent)));
  wrap.hidden = false;
  wrap.setAttribute("aria-hidden", "false");
  wrap.setAttribute("aria-valuenow", String(pct));
  if (bar) bar.style.width = pct + "%";
  if (text) text.textContent = label ? `${label} (${pct}%)` : `${pct}%`;
}

function setMode(mode) {
  state.mode = mode;
  document.querySelectorAll("[data-mode-tab]").forEach((btn) => {
    const active = btn.getAttribute("data-mode-tab") === mode;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-selected", String(active));
  });
  document.querySelectorAll("[data-mode-panel]").forEach((panel) => {
    panel.hidden = panel.getAttribute("data-mode-panel") !== mode;
  });
}

function parseHTML(html, url) {
  const doc = new DOMParser().parseFromString(html, "text/html");
  if (url) {
    const base = doc.createElement("base");
    base.setAttribute("href", url);
    doc.head.insertBefore(base, doc.head.firstChild);
  }
  return doc;
}

async function fileToBytes(file) {
  const buf = await file.arrayBuffer();
  return new Uint8Array(buf);
}

function basename(path) {
  return String(path).split(/[\\/]/).pop();
}

/** Legacy encoding to try for an unlabelled, non-UTF-8 file. */
function fallbackEncoding() {
  return fallbackEncodingForLanguage((navigator.languages && navigator.languages[0]) || navigator.language || "");
}

function coverFileSize() {
  const file = $("cover") && $("cover").files && $("cover").files[0];
  return file ? file.size || 0 : 0;
}

function uploadedAssetBytes() {
  let n = 0;
  for (const f of state.files) n += f.byteSize || utf8Bytes(f.html);
  for (const img of state.imagesByName.values()) n += img.data ? img.data.byteLength : 0;
  return n;
}

function currentInputBytes() {
  if (state.mode === "upload") return uploadedAssetBytes() + coverFileSize();
  if (state.mode === "paste") return utf8Bytes($("paste").value) + coverFileSize();
  if (state.mode === "url") return (state.fetchedBytes || utf8Bytes(state.fetchedHtml)) + coverFileSize();
  return 0;
}

function assertWithinLimit(bytes, limit = MAX_INPUT_BYTES) {
  if (bytes > limit) throw new Error(inputTooLargeMessage(bytes, limit));
}

function showReadyStatus() {
  if (!state.files.length && !state.imagesByName.size) {
    setStatus("");
    return;
  }
  const used = uploadedAssetBytes() + coverFileSize();
  if (used > MAX_INPUT_BYTES) {
    setStatus(inputTooLargeMessage(used), "error");
    return;
  }
  const message = state.files.length
    ? `Ready to convert ${formatBytes(used)} of ${formatBytes(MAX_INPUT_BYTES)}.`
    : "Images added. Add the HTML files that use them.";
  setStatus(message, "ok");
}

async function handleFiles(fileList) {
  // Files chosen or dropped together are added in name order (natural sort:
  // "2-x" before "10-x"); the list can be reordered afterwards.
  const incoming = [...fileList].sort((a, b) => byName.compare(a.name || "", b.name || ""));
  if (!incoming.length) return;
  const incomingSize = incoming.reduce((sum, file) => sum + (file.size || 0), 0);
  const total = uploadedAssetBytes() + incomingSize + coverFileSize();
  if (total > MAX_INPUT_BYTES) {
    setStatus(inputTooLargeMessage(total), "error");
    $("files").value = "";
    return;
  }
  for (const file of incoming) {
    const name = file.name || "untitled";
    const lower = name.toLowerCase();
    if (lower.endsWith(".html") || lower.endsWith(".htm") || lower.endsWith(".xhtml") || file.type === "text/html") {
      const bytes = await fileToBytes(file);
      const { text, encoding } = decodeHtmlBytes(bytes, { fallbackEncoding: fallbackEncoding() });
      const entry = { name, html: text, byteSize: bytes.byteLength, encoding };
      const existing = state.files.findIndex((f) => f.name === name);
      // Adding a file again replaces it in place, keeping its position.
      if (existing >= 0) state.files[existing] = entry;
      else state.files.push(entry);
    } else if (/^image\//.test(file.type) || /\.(png|jpe?g|gif|svg|webp)$/i.test(name)) {
      const data = await fileToBytes(file);
      const sniff = sniffImage(data, file.type, name);
      state.imagesByName.set(basename(name), {
        data,
        mediaType: sniff ? sniff.mediaType : file.type || "application/octet-stream",
        name,
      });
    }
  }
  renderFileList();
  maybePrefillMetaFromFiles();
  showReadyStatus();
  $("files").value = "";
}

function renderFileList() {
  const list = $("file-list");
  if (!state.files.length && !state.imagesByName.size) {
    list.innerHTML = "";
    list.hidden = true;
    return;
  }
  list.hidden = false;
  const last = state.files.length - 1;
  const chapters = state.files
    .map((f, i) => {
      const size = formatBytes(f.byteSize || utf8Bytes(f.html));
      const encoding = f.encoding && f.encoding !== "utf-8"
        ? ` <span class="file-size">${escapeHtml(f.encoding.toUpperCase())}</span>`
        : "";
      const order = state.files.length > 1 ? `<span class="file-order">${i + 1}.</span> ` : "";
      const moves = state.files.length > 1
        ? `<button type="button" class="linkish" data-move="${i}" data-dir="-1" aria-label="Move ${escapeHtml(f.name)} up"${i === 0 ? " disabled" : ""}>↑</button>
          <button type="button" class="linkish" data-move="${i}" data-dir="1" aria-label="Move ${escapeHtml(f.name)} down"${i === last ? " disabled" : ""}>↓</button>`
        : "";
      return `<li>
        <span>${order}${escapeHtml(f.name)} <span class="file-size">${size}</span>${encoding}</span>
        <span class="file-actions">${moves}
          <button type="button" class="linkish" data-remove="${i}">Remove</button>
        </span>
      </li>`;
    })
    .join("");
  let images = "";
  if (state.imagesByName.size) {
    let bytes = 0;
    const rows = [...state.imagesByName.entries()]
      .sort((a, b) => byName.compare(a[0], b[0]))
      .map(([key, img]) => {
        bytes += img.data ? img.data.byteLength : 0;
        return `<li>
          <span>${escapeHtml(key)} <span class="file-size">${formatBytes(img.data ? img.data.byteLength : 0)}</span></span>
          <button type="button" class="linkish" data-remove-image="${escapeHtml(key)}">Remove</button>
        </li>`;
      })
      .join("");
    const count = state.imagesByName.size;
    images = `<li class="file-images">
      <details>
        <summary>${count} image${count === 1 ? "" : "s"} <span class="file-size">${formatBytes(bytes)}</span></summary>
        <ul class="file-list">${rows}</ul>
      </details>
    </li>`;
  }
  list.innerHTML = chapters + images;
}

function maybePrefillMetaFromFiles() {
  if ($("title").value || !state.files.length) return;
  const doc = parseHTML(state.files[0].html);
  const t = (doc.querySelector("title")?.textContent || doc.querySelector("h1")?.textContent || "").trim();
  if (t) $("title").placeholder = t;
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function fetchViaProxy(url) {
  const proxy = new URL("/proxy", window.location.origin);
  let target = url;
  try {
    target = new URL(url).href; // ASCII form: punycode host, percent-encoded path
  } catch {
    /* the proxy reports the bad URL */
  }
  proxy.searchParams.set("url", target);
  // server.py refuses /proxy requests without this header, so other sites
  // cannot make the local proxy fetch things for them.
  const res = await fetch(proxy.href, { headers: { "X-HTML-To-EPUB": "1" } });
  if (!res.ok) {
    let detail = "";
    try {
      detail = (await res.text()).trim();
    } catch {
      /* ignore */
    }
    throw new Error(detail || `Fetch failed (${res.status})`);
  }
  return res;
}

/** The fetched resource's own Content-Type (the proxy serves bytes as octet-stream). */
function upstreamContentType(res) {
  return res.headers.get("X-Upstream-Content-Type") || res.headers.get("content-type") || "";
}

async function fetchUrlPreview() {
  const url = $("url").value.trim();
  if (!url) {
    setStatus("Enter a page URL first.", "error");
    return;
  }
  try {
    new URL(url);
  } catch {
    setStatus("That URL does not look valid.", "error");
    return;
  }
  if (!/^https?:/i.test(url)) {
    setStatus("Only http and https URLs are supported.", "error");
    return;
  }
  if (location.protocol === "file:") {
    setStatus("URL fetch needs the local server (python3 server.py). Opening this page as a file cannot reach the proxy.", "error");
    return;
  }
  setStatus("Fetching page…");
  $("fetch-btn").disabled = true;
  try {
    const res = await fetchViaProxy(url);
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > MAX_INPUT_BYTES) {
      throw new Error(inputTooLargeMessage(buf.byteLength));
    }
    const { text: html } = decodeHtmlBytes(buf, {
      contentType: upstreamContentType(res),
      fallbackEncoding: fallbackEncoding(),
    });
    state.sourceUrl = res.headers.get("X-Final-Url") || url;
    state.fetchedHtml = html;
    state.fetchedBytes = buf.byteLength;
    const doc = parseHTML(html, state.sourceUrl);
    const title = (doc.querySelector("title")?.textContent || doc.querySelector("h1")?.textContent || "").trim();
    if (title && !$("title").value) $("title").value = title;
    $("url-preview").hidden = false;
    $("url-preview").textContent = title
      ? `Fetched “${title}” (${formatBytes(buf.byteLength)}). Ready to convert.`
      : `Fetched ${formatBytes(buf.byteLength)}. Ready to convert.`;
    setStatus("Page fetched. You can convert now.", "ok");
  } catch (err) {
    state.fetchedHtml = "";
    state.fetchedBytes = 0;
    $("url-preview").hidden = true;
    setStatus(err.message || String(err), "error");
  } finally {
    $("fetch-btn").disabled = false;
  }
}

/** An uploaded image whose name matches this <img src>, if any. */
function findUploadedImage(src) {
  const names = imageNameCandidates(src);
  for (const name of names) {
    if (state.imagesByName.has(name)) return state.imagesByName.get(name);
  }
  // File systems are often case-insensitive, so "Photo.JPG" can match "photo.jpg".
  const lower = names.map((n) => n.toLowerCase());
  for (const [key, img] of state.imagesByName) {
    if (lower.includes(key.toLowerCase())) return img;
  }
  return null;
}

async function resolveImage(src, baseUrl) {
  if (!src) return null;
  if (src.startsWith("data:")) {
    const decoded = decodeDataUrl(src);
    if (!decoded) return null;
    return { data: decoded.data, mediaType: decoded.mediaType };
  }

  const local = findUploadedImage(src);
  if (local) return { data: local.data, mediaType: local.mediaType };

  // The public static page has no proxy: keep data URLs and uploaded images only.
  if (!proxyAvailable()) return null;

  let absolute = src;
  try {
    absolute = resolveUrl(src, baseUrl);
  } catch {
    /* keep src */
  }
  if (!/^https?:/i.test(absolute)) return null;
  try {
    if (new URL(absolute).hostname === "local.invalid") return null; // relative link in an uploaded file
  } catch {
    return null;
  }
  if (state.imageFetches >= MAX_IMAGE_FETCHES) return null;
  state.imageFetches += 1;

  const res = await fetchViaProxy(absolute);
  const buf = new Uint8Array(await res.arrayBuffer());
  // Remote images add to the input: stop taking them at the total cap.
  if (state.remoteImageBytes + buf.byteLength > state.remoteBudget) return null;
  state.remoteImageBytes += buf.byteLength;
  const type = upstreamContentType(res);
  const sniff = sniffImage(buf, type, absolute);
  const mediaType = sniff ? sniff.mediaType : (type.split(";")[0] || "application/octet-stream");
  return { data: buf, mediaType };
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

function collectSources() {
  if (state.mode === "upload") {
    if (!state.files.length) throw new Error("Upload one or more HTML files to convert.");
    const bookTitle = $("title").value.trim();
    return state.files.map((f) => ({
      html: f.html,
      // One file: the form title can name the chapter. Several files: each
      // chapter keeps its own <title> or H1; the form title is the book name.
      titleHint: state.files.length === 1 ? bookTitle : "",
      sourceUrl: "",
    }));
  }
  if (state.mode === "paste") {
    const html = $("paste").value.trim();
    if (!html) throw new Error("Paste some HTML (or click “Load a sample”) first.");
    return [{ html, titleHint: $("title").value.trim(), sourceUrl: "" }];
  }
  if (state.mode === "url") {
    if (!state.fetchedHtml) throw new Error("Fetch a URL first, then convert.");
    return [{
      html: state.fetchedHtml,
      titleHint: $("title").value.trim(),
      sourceUrl: state.sourceUrl || $("url").value.trim(),
    }];
  }
  throw new Error("Choose a source tab.");
}

function imageNotes(missing, skipped, sourceCount) {
  const notes = [];
  if (missing > 0) {
    notes.push(
      state.mode === "upload"
        ? `${missing} image${missing === 1 ? " was" : "s were"} not found (add the image files with the HTML)`
        : `${missing} image${missing === 1 ? " was" : "s were"} not found`,
    );
  }
  if (skipped > 0) {
    const per = sourceCount > 1 ? "per chapter" : "per page";
    notes.push(`${skipped} image${skipped === 1 ? " was" : "s were"} left out (limit ${MAX_IMAGES} ${per})`);
  }
  if (proxyAvailable() && state.imageFetches >= MAX_IMAGE_FETCHES) {
    notes.push(`stopped after ${MAX_IMAGE_FETCHES} remote images (the per-conversion fetch limit)`);
  }
  return notes;
}

async function convert() {
  const btn = $("convert-btn");
  btn.disabled = true;
  setProgress(2, "Checking size");
  try {
    const inputBytes = currentInputBytes();
    assertWithinLimit(inputBytes);
    state.imageFetches = 0;
    state.remoteImageBytes = 0;
    state.remoteBudget = Math.max(0, MAX_INPUT_BYTES - inputBytes);
    await yieldToMain();

    const sources = collectSources();
    const extractReadable = $("readable").checked;
    const ReadabilityCtor = typeof Readability !== "undefined" ? Readability : undefined;
    setProgress(8, "Extracting content");
    setStatus("Extracting content…");

    const chapters = [];
    const allImages = [];
    let missingImages = 0;
    let skippedImages = 0;
    let inferredTitle = $("title").value.trim();
    let inferredAuthor = $("author").value.trim();

    for (let s = 0; s < sources.length; s++) {
      const source = sources[s];
      const chapter = await htmlToChapter(source.html, {
        parseHTML,
        extractReadable,
        Readability: ReadabilityCtor,
        sourceUrl: source.sourceUrl || undefined,
        titleHint: source.titleHint,
        resolveImage,
        maxImages: MAX_IMAGES,
        // Several chapters: give each its own image names so they do not collide.
        imageNamePrefix: sources.length > 1 ? `c${String(s + 1).padStart(3, "0")}-` : "",
        yieldFn: yieldToMain,
        onImage: ({ index, total }) => {
          const start = 15;
          const span = 40;
          const frac = total ? index / total : 1;
          const chapterFrac = (s + frac) / sources.length;
          setProgress(start + span * chapterFrac, `Processing images (${index} of ${total})`);
        },
      });
      if (!inferredTitle) inferredTitle = chapter.title;
      if (!inferredAuthor && chapter.author) inferredAuthor = chapter.author;
      chapters.push({
        title: chapter.title,
        bodyXhtml: chapter.bodyXhtml,
        headings: chapter.headings,
      });
      allImages.push(...chapter.images);
      missingImages += chapter.missingImages || 0;
      skippedImages += chapter.skippedImages || 0;
      setProgress(15 + (40 * (s + 1)) / sources.length, `Extracted chapter ${s + 1} of ${sources.length}`);
      await yieldToMain();
    }

    if (!chapters.length) throw new Error("No content to convert.");

    setProgress(58, "Compressing images");
    setStatus("Compressing images…");
    const compressed = await compressImageList(allImages, {
      yieldFn: yieldToMain,
      onProgress: (i, total) => {
        const frac = total ? (i + 1) / total : 1;
        setProgress(58 + 22 * frac, total ? `Compressing images (${i + 1} of ${total})` : "Compressing images");
      },
    });
    retargetImageHrefs(chapters, compressed.images);
    await yieldToMain();

    setProgress(86, "Building EPUB");
    setStatus("Building EPUB…");
    const cover = await readCover();
    const result = await buildEpub({
      title: inferredTitle || "Untitled",
      author: inferredAuthor,
      language: $("language").value.trim() || "en",
      chapters,
      images: compressed.images,
      cover,
      generateCover: true,
      JSZip,
      outputType: "blob",
    });
    await yieldToMain();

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
    if (compressed.bytesBefore > 0) {
      done += `. Images ${formatBytes(compressed.bytesBefore)} → ${formatBytes(compressed.bytesAfter)}`;
    }
    done += ".";
    const notes = imageNotes(missingImages, skippedImages, sources.length);
    if (notes.length) done += ` Note: ${notes.join("; ")}.`;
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
    const res = await fetch("samples/article.html").catch(() => {
      throw new Error(SAMPLE_OFFLINE);
    });
    if (!res.ok) throw new Error("Could not load the sample article.");
    const html = await res.text();
    // Switch tabs only once the sample is in hand, so a failed load (offline)
    // leaves the visitor where they were.
    setMode("paste");
    $("paste").value = html;
    if (!$("title").value) $("title").value = "A Short History of the EPUB Format";
    if (!$("author").value) $("author").value = "Demo Author";
    setStatus("Sample article loaded. Click Convert & download.", "ok");
    setProgress(null);
  } catch (err) {
    setStatus(err.message || String(err), "error");
  }
}

function warnIfPasteTooLarge() {
  if (state.mode !== "paste") return;
  const n = utf8Bytes($("paste").value);
  if (n > MAX_INPUT_BYTES) {
    setStatus(inputTooLargeMessage(n), "error");
  } else if ($("status").dataset.kind === "error" && /over the .* limit/.test($("status").textContent || "")) {
    setStatus(n ? `${formatBytes(n)} of ${formatBytes(MAX_INPUT_BYTES)}.` : "", n ? "ok" : "");
  }
}

function bindUi() {
  document.querySelectorAll("[data-mode-tab]").forEach((btn) => {
    btn.addEventListener("click", () => setMode(btn.getAttribute("data-mode-tab")));
  });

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
    const removeImage = e.target.closest("[data-remove-image]");
    if (removeImage) {
      const wasOpen = Boolean($("file-list").querySelector(".file-images details")?.open);
      state.imagesByName.delete(removeImage.getAttribute("data-remove-image"));
      renderFileList();
      const details = $("file-list").querySelector(".file-images details");
      if (details && wasOpen) details.open = true;
      showReadyStatus();
      return;
    }
    const btn = e.target.closest("[data-remove]");
    if (!btn) return;
    const i = Number(btn.getAttribute("data-remove"));
    state.files.splice(i, 1);
    renderFileList();
    showReadyStatus();
  });

  $("convert-btn").addEventListener("click", convert);
  $("sample-btn").addEventListener("click", loadSample);

  const fetchBtn = $("fetch-btn");
  const urlInput = $("url");
  if (fetchBtn) fetchBtn.addEventListener("click", fetchUrlPreview);
  if (urlInput) {
    urlInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        fetchUrlPreview();
      }
    });
  }

  let pasteTimer = 0;
  $("paste").addEventListener("input", () => {
    clearTimeout(pasteTimer);
    pasteTimer = setTimeout(warnIfPasteTooLarge, 200);
  });
  $("cover").addEventListener("change", () => {
    const total = currentInputBytes();
    if (total > MAX_INPUT_BYTES) {
      setStatus(inputTooLargeMessage(total), "error");
    }
  });
  setMode("upload");
}

bindUi();
