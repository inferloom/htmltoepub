/**
 * Resize and recompress raster images in the browser with canvas.
 * No-ops in Node (or any environment without canvas) so unit tests stay pure.
 */
import {
  IMAGE_MAX_DIMENSION,
  JPEG_QUALITY,
  TINY_IMAGE_MAX_BYTES,
} from "./limits.js";

export function canvasAvailable() {
  return (
    typeof document !== "undefined" &&
    typeof Image !== "undefined" &&
    typeof HTMLCanvasElement !== "undefined"
  );
}

function asUint8(data) {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (typeof Buffer !== "undefined" && Buffer.isBuffer && Buffer.isBuffer(data)) {
    return new Uint8Array(data);
  }
  return new Uint8Array(data);
}

function loadBitmap(bytes, mediaType) {
  return new Promise((resolve, reject) => {
    const blob = new Blob([asUint8(bytes)], { type: mediaType || "application/octet-stream" });
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Could not decode image"));
    };
    img.src = url;
  });
}

function hasTransparency(ctx, width, height) {
  const pixels = ctx.getImageData(0, 0, width, height).data;
  for (let i = 3; i < pixels.length; i += 4) {
    if (pixels[i] < 255) return true;
  }
  return false;
}

function canvasToBytes(canvas, mime, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          reject(new Error("Image encode failed"));
          return;
        }
        blob.arrayBuffer().then((buf) => resolve(new Uint8Array(buf))).catch(reject);
      },
      mime,
      quality,
    );
  });
}

function scaleDims(width, height, maxDim) {
  const edge = Math.max(width, height);
  if (edge <= maxDim) return { width, height, resized: false };
  const scale = maxDim / edge;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
    resized: true,
  };
}

/**
 * @param {{data: any, mediaType?: string, filename?: string}} image
 * @returns {Promise<object>} image plus originalBytes, outputBytes, changed, previousFilename
 */
export async function compressImage(image, options = {}) {
  const data = asUint8(image.data);
  const originalBytes = data.byteLength;
  const passthrough = {
    ...image,
    data,
    previousFilename: image.filename,
    originalBytes,
    outputBytes: originalBytes,
    changed: false,
  };

  if (!canvasAvailable()) return passthrough;

  const mediaType = image.mediaType || "application/octet-stream";
  const filename = image.filename || "image.bin";
  if (mediaType === "image/svg+xml" || /\.svg$/i.test(filename)) return passthrough;

  const tinyMax = options.tinyMaxBytes ?? TINY_IMAGE_MAX_BYTES;
  if (originalBytes <= tinyMax) return passthrough;

  try {
    const img = await loadBitmap(data, mediaType);
    const sourceW = img.naturalWidth || img.width;
    const sourceH = img.naturalHeight || img.height;
    if (!sourceW || !sourceH) return passthrough;

    const maxDim = options.maxDimension || IMAGE_MAX_DIMENSION;
    const { width, height, resized } = scaleDims(sourceW, sourceH, maxDim);

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return passthrough;
    ctx.drawImage(img, 0, 0, width, height);

    const transparent = hasTransparency(ctx, width, height);
    const quality = options.quality ?? JPEG_QUALITY;

    let outType = "image/jpeg";
    let outQuality = quality;
    if (transparent) {
      // Keep PNG so alpha is not flattened. Resize may still shrink a large PNG.
      outType = "image/png";
      outQuality = undefined;
    }

    const out = await canvasToBytes(canvas, outType, outQuality);

    // If we did not resize and the remux is bigger or equal, keep the original.
    if (!resized && out.byteLength >= originalBytes) return passthrough;

    const ext = outType === "image/png" ? "png" : "jpg";
    const base = String(filename).replace(/\.[^.]+$/, "") || "image";
    return {
      ...image,
      data: out,
      mediaType: outType,
      previousFilename: filename,
      filename: `${base}.${ext}`,
      originalBytes,
      outputBytes: out.byteLength,
      changed: true,
    };
  } catch {
    return passthrough;
  }
}

export async function compressImageList(images, options = {}) {
  const list = images || [];
  const out = [];
  let bytesBefore = 0;
  let bytesAfter = 0;
  for (let i = 0; i < list.length; i++) {
    if (typeof options.onProgress === "function") {
      options.onProgress(i, list.length);
    }
    if (typeof options.yieldFn === "function") {
      await options.yieldFn();
    }
    const compressed = await compressImage(list[i], options);
    bytesBefore += compressed.originalBytes || 0;
    bytesAfter += compressed.outputBytes || asUint8(compressed.data).byteLength;
    out.push(compressed);
  }
  return { images: out, bytesBefore, bytesAfter };
}

/** Rewrite chapter image hrefs when compression changes a file extension. */
export function retargetImageHrefs(chapters, images) {
  for (const img of images || []) {
    const prev = img.previousFilename;
    if (!prev || prev === img.filename) continue;
    const from = "images/" + prev;
    const to = "images/" + img.filename;
    for (const chapter of chapters || []) {
      if (chapter.bodyXhtml && chapter.bodyXhtml.includes(from)) {
        chapter.bodyXhtml = chapter.bodyXhtml.split(from).join(to);
      }
    }
  }
}
