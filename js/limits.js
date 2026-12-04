/**
 * Shared size and image limits for the HTML to EPUB demo.
 * Keep these in one place so the UI, proxy docs, and tests agree.
 */

/** Total input (HTML + accompanying images + cover) must stay at or under this. */
export const MAX_INPUT_BYTES = 50 * 1024 * 1024;

/** Each proxied URL (page or image) is capped at this many bytes. */
export const PROXY_MAX_BYTES = 20 * 1024 * 1024;

/** Connect/read timeout for the local URL proxy, in seconds. */
export const PROXY_TIMEOUT_SECONDS = 15;

/** Max images kept per chapter, that is per HTML file or Word document (data URLs, uploads, and fetches). */
export const MAX_IMAGES = 80;

/** Max remote HTTP(S) image fetches via the proxy, per conversion. */
export const MAX_IMAGE_FETCHES = 40;

/** Longest edge after resize. */
export const IMAGE_MAX_DIMENSION = 1600;

export const JPEG_QUALITY = 0.8;

/** Skip compression for images at or under this size. */
export const TINY_IMAGE_MAX_BYTES = 8 * 1024;

export function formatBytes(n) {
  const bytes = Math.max(0, Number(n) || 0);
  if (bytes < 1024) return `${Math.round(bytes)} byte${Math.round(bytes) === 1 ? "" : "s"}`;
  if (bytes < 1024 * 1024) {
    const kb = bytes / 1024;
    const shown = kb < 10 ? kb.toFixed(1) : String(Math.round(kb));
    return `${shown} KB`;
  }
  const mb = bytes / (1024 * 1024);
  return `${mb.toFixed(1)} MB`;
}

export function utf8Bytes(str) {
  return new TextEncoder().encode(String(str || "")).length;
}

export function inputTooLargeMessage(bytes, limit = MAX_INPUT_BYTES) {
  return (
    `This is ${formatBytes(bytes)}, which is over the ${formatBytes(limit)} limit. ` +
    "Please use a smaller file, split it into parts, or remove some images, and try again."
  );
}

export function proxyTooLargeMessage(bytes, limit = PROXY_MAX_BYTES) {
  return (
    `This URL is ${formatBytes(bytes)}, which is over the ${formatBytes(limit)} download limit.`
  );
}
