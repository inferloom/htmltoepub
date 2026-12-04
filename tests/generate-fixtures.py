#!/usr/bin/env python3
"""Generate large HTML and binary fixtures for the size-limit tests."""
from __future__ import annotations

import base64
import io
import os
import sys
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent / "fixtures"
MB = 1024 * 1024


def write_exactly(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    print(f"  {path.name}: {len(data):,} bytes ({len(data) / MB:.2f} MB)")


def make_noisy_jpeg(width: int, height: int, quality: int, seed: int) -> bytes:
    # High-entropy pixels so JPEG stays large. Mix in the seed so each photo differs.
    raw = bytearray(os.urandom(width * height * 3))
    raw[0] = seed & 255
    img = Image.frombytes("RGB", (width, height), bytes(raw))
    out = io.BytesIO()
    img.save(out, format="JPEG", quality=quality, optimize=False)
    return out.getvalue()


def make_transparent_png(width: int, height: int, seed: int) -> bytes:
    try:
        import numpy as np
        x = np.arange(width, dtype=np.uint16)
        y = np.arange(height, dtype=np.uint16)[:, None]
        rgba = np.empty((height, width, 4), dtype=np.uint8)
        rgba[..., 0] = (x * 3 + seed) & 255
        rgba[..., 1] = (y * 5) & 255
        rgba[..., 2] = 80
        rgba[..., 3] = np.where(((x + y + seed) % 17) == 0, 0, 255).astype(np.uint8)
        img = Image.fromarray(rgba, "RGBA")
    except ImportError:
        rgb = Image.frombytes("RGB", (width, height), os.urandom(width * height * 3)).convert("RGBA")
        # Punch a regular hole pattern along a diagonal band so alpha is real but cheap.
        mask = Image.new("L", (width, height), 255)
        draw_px = mask.load()
        for n in range(0, width + height, 17):
            for x in range(width):
                y = n - x
                if 0 <= y < height:
                    draw_px[x, y] = 0
        rgb.putalpha(mask)
        img = rgb
    out = io.BytesIO()
    img.save(out, format="PNG")
    return out.getvalue()


def article_wrapper(title: str, body: str) -> str:
    return (
        "<!DOCTYPE html>\n<html lang=\"en\"><head><meta charset=\"utf-8\">"
        f"<title>{title}</title></head><body>\n"
        "<header><p>Site chrome that Readability should drop.</p></header>\n"
        f"<article>\n<h1>{title}</h1>\n{body}\n</article>\n"
        "<footer><p>Footer should also be dropped.</p></footer>\n"
        "</body></html>\n"
    )


def make_10mb() -> None:
    target = 10 * MB
    title = "Ten Megabyte Sample Article"
    intro = (
        "<p>This fixture is a long but ordinary HTML article used to test a mid-size conversion.</p>"
        "<h2>Body</h2>\n"
    )
    para = (
        "<p>Paragraph {i}: EPUB packs XHTML, CSS and images into a zip file. "
        "The mimetype entry must come first and stay uncompressed. "
        "A converter should keep this paragraph readable even when the file is large. "
        "The quick brown fox jumps over the lazy dog. Café, naïve, 电子书.</p>\n"
    )
    wrapper_overhead = len(article_wrapper(title, "").encode("utf-8"))
    parts = [intro]
    size = wrapper_overhead + len(intro.encode("utf-8"))
    i = 0
    while size < target:
        i += 1
        chunk = para.format(i=i)
        parts.append(chunk)
        size += len(chunk.encode("utf-8"))
    doc = article_wrapper(title, "".join(parts))
    write_exactly(ROOT / "about-10mb.html", doc.encode("utf-8"))


def make_40mb() -> None:
    title = "Photo-heavy Sample Article"
    images = []
    # ~3 MB JPEGs * 10 ≈ 30 MB binary ≈ 40 MB as data URLs
    print("  generating JPEGs…")
    for i in range(10):
        jpeg = make_noisy_jpeg(2200, 1600, 90, seed=i + 1)
        b64 = base64.b64encode(jpeg).decode("ascii")
        images.append((len(jpeg), b64))
        print(f"    jpeg {i+1}: {len(jpeg):,} bytes, data-url {len(b64):,} chars")
    print("  generating transparent PNG…")
    png = make_transparent_png(1800, 1200, seed=7)
    png_b64 = base64.b64encode(png).decode("ascii")
    print(f"    png: {len(png):,} bytes, data-url {len(png_b64):,} chars")

    parts = [
        "<p>This fixture embeds many large photos as data URLs so the HTML itself is about 40 MB.</p>",
        "<h2>Photographs</h2>\n",
    ]
    for i, (raw_len, b64) in enumerate(images, start=1):
        parts.append(
            f'<h3>Photo {i}</h3>\n<p>A 2200×1600 noisy JPEG ({raw_len:,} bytes before encoding).</p>\n'
            f'<p><img src="data:image/jpeg;base64,{b64}" alt="Sample photo {i}"></p>\n'
        )
    parts.append(
        "<h2>Transparent figure</h2>\n"
        f'<p>A PNG with an alpha channel ({len(png):,} bytes) that should stay PNG after resize.</p>\n'
        f'<p><img src="data:image/png;base64,{png_b64}" alt="Transparent sample"></p>\n'
    )
    doc = article_wrapper(title, "".join(parts))
    data = doc.encode("utf-8")
    # If we came in under 38 MB, pad with comments. If over 42 MB, leave it — that's still the right ballpark.
    if len(data) < 38 * MB:
        pad = 38 * MB - len(data)
        doc = doc.replace("</article>", f"<!-- pad:{'x' * pad} -->\n</article>", 1)
        data = doc.encode("utf-8")
    write_exactly(ROOT / "about-40mb.html", data)


def make_60mb() -> None:
    target = 62 * MB
    title = "Over-limit Sample"
    # Cheap to build: a short wrapper plus a big comment of ASCII.
    header = article_wrapper(title, "<p>This file is intentionally over the 50 MB limit.</p>\n<!--PAD-->")
    overhead = len(header.encode("utf-8")) - len("<!--PAD-->")
    pad = target - overhead
    doc = header.replace("<!--PAD-->", "x" * pad, 1)
    write_exactly(ROOT / "over-60mb.html", doc.encode("utf-8"))


def make_bins() -> None:
    write_exactly(ROOT / "over-20mb.bin", b"\xab" * (25 * MB))
    write_exactly(ROOT / "under-1mb.bin", b"\xcd" * (512 * 1024))


def main() -> int:
    print("Generating fixtures in", ROOT)
    make_bins()
    make_10mb()
    make_40mb()
    make_60mb()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
