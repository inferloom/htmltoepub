#!/usr/bin/env python3
"""Local static file server plus a tiny URL-fetch proxy.

Binds to 127.0.0.1 only. This is a preview server, not a public deployment.

Safety rules, because other web pages open in the same browser can send
requests to this server:
- Requests must name this server in the Host header (stops DNS rebinding).
- Hidden files and folders (.env, .git, ...) are never served.
- /proxy needs the X-HTML-To-EPUB header. A page on another site cannot add
  it without a CORS preflight, which this server does not answer.
- Proxied bytes are served as an inert download (octet-stream, nosniff,
  sandbox CSP); the upstream type is sent in X-Upstream-Content-Type.
- The proxy only fetches http(s), follows only http(s) redirects, and by
  default refuses private, loopback and link-local addresses at every hop
  (pass --allow-private to convert pages from your own network).
"""
from __future__ import annotations

import argparse
import ipaddress
import socket
import ssl
import sys
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, quote, unquote, urlparse
from urllib.request import HTTPRedirectHandler, HTTPSHandler, Request, build_opener

ROOT = Path(__file__).resolve().parent
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8877
# Keep in sync with js/limits.js
PROXY_MAX_BYTES = 20 * 1024 * 1024
PROXY_TIMEOUT = 15  # connect/read timeout in seconds
USER_AGENT = "HTMLToEpubDemo/1.0 (local preview)"
STREAM_CHUNK = 64 * 1024
PROXY_HEADER = "X-HTML-To-EPUB"
LOCAL_HOSTS = ("127.0.0.1", "localhost", "[::1]")
# Set from --allow-private in main().
ALLOW_PRIVATE = False


class BlockedURL(Exception):
    """The proxy refuses to fetch this URL."""


def blocked_reason(url: str) -> str | None:
    """Why the proxy will not fetch url, or None if it may."""
    try:
        parsed = urlparse(url)
    except ValueError:
        return "That URL is not valid."
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        return "Only http and https URLs can be fetched."
    if ALLOW_PRIVATE:
        return None
    try:
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
        infos = socket.getaddrinfo(parsed.hostname, port, proto=socket.IPPROTO_TCP)
    except (OSError, ValueError, UnicodeError):
        return None  # let the fetch report the DNS error
    for info in infos:
        ip = ipaddress.ip_address(info[4][0].split("%")[0])
        mapped = getattr(ip, "ipv4_mapped", None)
        if mapped is not None:
            ip = mapped
        if not ip.is_global or ip.is_multicast:
            return (
                f"Refusing to fetch {parsed.hostname}: it is a private or local address. "
                "Start server.py with --allow-private to allow this."
            )
    return None


class CheckedRedirectHandler(HTTPRedirectHandler):
    """Follow redirects only to http(s) URLs the proxy may fetch."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        reason = blocked_reason(newurl)
        if reason:
            raise BlockedURL(f"Redirect refused. {reason}")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def is_hidden_path(path: str) -> bool:
    """True if any part of the decoded URL path starts with a dot (.env, .git, ..)."""
    # Split by hand: urlparse("//.env") would read ".env" as a host name.
    decoded = unquote(path.split("?", 1)[0].split("#", 1)[0])
    return any(part.startswith(".") for part in decoded.replace("\\", "/").split("/"))


def is_http_url(url: str) -> bool:
    try:
        parsed = urlparse(url)
    except ValueError:
        return False
    return parsed.scheme in ("http", "https") and bool(parsed.netloc)


def format_bytes(n: int) -> str:
    n = max(0, int(n))
    if n < 1024:
        return f"{n} bytes"
    if n < 1024 * 1024:
        kb = n / 1024
        shown = f"{kb:.1f}" if kb < 10 else str(round(kb))
        return f"{shown} KB"
    return f"{n / (1024 * 1024):.1f} MB"


def too_large_message(size: int | None = None) -> str:
    if size is None:
        return (
            f"Download stopped because the file went over the "
            f"{format_bytes(PROXY_MAX_BYTES)} limit."
        )
    return (
        f"This URL is {format_bytes(size)}, which is over the "
        f"{format_bytes(PROXY_MAX_BYTES)} download limit."
    )


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def log_message(self, fmt, *args):
        sys.stderr.write("%s - %s\n" % (self.log_date_time_string(), fmt % args))

    def end_headers(self):
        self.send_header("X-Content-Type-Options", "nosniff")
        super().end_headers()

    def host_allowed(self) -> bool:
        port = self.server.server_address[1]
        host = (self.headers.get("Host") or "").strip().lower()
        return host in {f"{name}:{port}" for name in LOCAL_HOSTS} | set(LOCAL_HOSTS)

    def refuse_request(self) -> bool:
        """Send an error and return True if this request must not be served."""
        if not self.host_allowed():
            self.error_text(421, "Unknown Host header. Open this server as 127.0.0.1 or localhost.")
            return True
        if is_hidden_path(self.path):
            self.serve_not_found()
            return True
        return False

    def do_HEAD(self):
        if self.refuse_request():
            return
        return super().do_HEAD()

    def do_GET(self):
        if self.refuse_request():
            return
        parsed = urlparse(self.path)
        if parsed.path == "/proxy":
            return self.handle_proxy(parsed)
        if parsed.path == "/health":
            body = b"ok\n"
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if parsed.path == "/__test/stream":
            return self.handle_test_stream(parsed)
        # Directory indexes and existing files use the default handler.
        rel = parsed.path.lstrip("/")
        candidate = (ROOT / rel).resolve()
        try:
            candidate.relative_to(ROOT)
            exists = candidate.is_file() or (candidate.is_dir() and (candidate / "index.html").is_file())
        except ValueError:
            exists = False
        if exists or parsed.path == "/":
            return super().do_GET()
        return self.serve_not_found()


    def serve_not_found(self):
        page = ROOT / "404.html"
        if page.is_file():
            body = page.read_bytes()
            self.send_response(404)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)
            return
        return self.send_error(404, "File not found")

    def handle_test_stream(self, parsed):
        """Local test helper: stream N bytes with no Content-Length."""
        raw = (parse_qs(parsed.query).get("bytes") or ["0"])[0]
        try:
            size = int(raw)
        except ValueError:
            size = 0
        size = max(0, min(size, 80 * 1024 * 1024))
        self.send_response(200)
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        remaining = size
        chunk = b"\0" * STREAM_CHUNK
        while remaining > 0:
            part = chunk if remaining >= STREAM_CHUNK else b"\0" * remaining
            self.wfile.write(part)
            remaining -= len(part)

    def handle_proxy(self, parsed):
        if self.headers.get(PROXY_HEADER) != "1":
            return self.error_text(403, f"Missing {PROXY_HEADER} header.")
        fetch_site = self.headers.get("Sec-Fetch-Site")
        if fetch_site and fetch_site not in ("same-origin", "none"):
            return self.error_text(403, "Cross-site proxy requests are not allowed.")
        qs = parse_qs(parsed.query)
        url = (qs.get("url") or [""])[0].strip()
        if not url or not is_http_url(url):
            return self.error_text(400, "Provide a valid http(s) url query parameter.")
        reason = blocked_reason(url)
        if reason:
            return self.error_text(403, reason)

        try:
            req = Request(
                url,
                headers={
                    "User-Agent": USER_AGENT,
                    "Accept": "*/*",
                },
                method="GET",
            )
            opener = build_opener(
                CheckedRedirectHandler(),
                HTTPSHandler(context=ssl.create_default_context()),
            )
            with opener.open(req, timeout=PROXY_TIMEOUT) as resp:
                final = resp.geturl()
                if not is_http_url(final):
                    return self.error_text(400, "Redirected to a non-http URL.")
                length_header = resp.headers.get("Content-Length")
                if length_header and length_header.isdigit():
                    length = int(length_header)
                    if length > PROXY_MAX_BYTES:
                        return self.error_text(413, too_large_message(length))
                data, truncated = _read_capped(resp, PROXY_MAX_BYTES)
                if truncated:
                    return self.error_text(413, too_large_message())
                ctype = resp.headers.get("Content-Type") or "application/octet-stream"
                self.send_response(200)
                # Never let the browser render fetched pages on this origin.
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Disposition", "attachment")
                self.send_header("Content-Security-Policy", "sandbox; default-src 'none'")
                self.send_header("X-Upstream-Content-Type", _latin1_header(ctype))
                self.send_header("Content-Length", str(len(data)))
                self.send_header("X-Final-Url", _latin1_header(final))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(data)
                return
        except BlockedURL as exc:
            return self.error_text(403, str(exc))
        except TimeoutError:
            return self.error_text(
                504,
                f"Timed out after {PROXY_TIMEOUT} seconds while fetching the URL.",
            )
        except HTTPError as exc:
            return self.error_text(
                exc.code if exc.code >= 400 else 502,
                f"Upstream HTTP {exc.code}",
            )
        except URLError as exc:
            reason = exc.reason or exc
            # socket.timeout is often wrapped as URLError
            name = type(reason).__name__ if reason is not None else ""
            if "timed out" in str(reason).lower() or name in ("timeout", "TimeoutError"):
                return self.error_text(
                    504,
                    f"Timed out after {PROXY_TIMEOUT} seconds while fetching the URL.",
                )
            return self.error_text(502, f"Could not fetch URL: {reason}")
        except Exception as exc:  # noqa: BLE001 — surface a clear proxy error
            if "timed out" in str(exc).lower():
                return self.error_text(
                    504,
                    f"Timed out after {PROXY_TIMEOUT} seconds while fetching the URL.",
                )
            return self.error_text(502, f"Proxy error: {exc}")

    def error_text(self, code, message):
        body = (message.rstrip() + "\n").encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def _latin1_header(value: str) -> str:
    """Header values must be Latin-1: percent-encode anything outside ASCII."""
    return quote(value, safe="".join(chr(c) for c in range(0x20, 0x7F)))


def _read_capped(resp, limit: int) -> tuple[bytes, bool]:
    chunks: list[bytes] = []
    total = 0
    while True:
        chunk = resp.read(STREAM_CHUNK)
        if not chunk:
            return b"".join(chunks), False
        total += len(chunk)
        if total > limit:
            return b"", True
        chunks.append(chunk)


def main():
    parser = argparse.ArgumentParser(description="HTML to EPUB local preview server")
    parser.add_argument("--host", default=DEFAULT_HOST)
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument(
        "--allow-private",
        action="store_true",
        help="let the URL proxy fetch private, loopback and link-local addresses",
    )
    args = parser.parse_args()
    if args.host not in ("127.0.0.1", "localhost", "::1"):
        sys.stderr.write("Refusing to bind to %s; use 127.0.0.1 for local preview.\n" % args.host)
        sys.exit(2)
    global ALLOW_PRIVATE
    ALLOW_PRIVATE = args.allow_private
    httpd = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"HTML to EPUB demo at http://{args.host}:{args.port}/", flush=True)
    print("URL proxy: http://{0}:{1}/proxy?url=".format(args.host, args.port), flush=True)
    print(
        f"Proxy limits: {format_bytes(PROXY_MAX_BYTES)} per resource, {PROXY_TIMEOUT}s timeout",
        flush=True,
    )
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.", flush=True)


if __name__ == "__main__":
    main()
