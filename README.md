# HTML to EPUB Converter

Source code of [htmltoepubconverter.com](https://htmltoepubconverter.com/): free converters that turn HTML, Word (.docx) and plain text (.txt) into EPUB 3 ebooks. Conversion runs entirely in your browser, so your files are never uploaded.

| Page | Source |
| --- | --- |
| [HTML to EPUB](https://htmltoepubconverter.com/): upload HTML files (each becomes a chapter) or paste HTML | `index.html`, `js/app.js` |
| [Word to EPUB](https://htmltoepubconverter.com/docx-to-epub/) | `docx-to-epub/`, `js/docx-app.js`, `js/docx-convert.js` |
| [TXT to EPUB](https://htmltoepubconverter.com/txt-to-epub/) and its [Simplified Chinese version](https://htmltoepubconverter.com/zh/txt-to-epub/) | `txt-to-epub/`, `zh/txt-to-epub/`, `js/txt-app.js`, `js/txt-convert.js` |
| [Merge HTML files into one EPUB](https://htmltoepubconverter.com/merge-html-files-into-one-epub/): a worked example with a validated sample | `merge-html-files-into-one-epub/`, `samples/merge-html/` |

## Privacy: what the site promises, and how to check it

On every converter page:

- **Your files stay on your device.** The page reads files with the browser's File API and builds the EPUB with JSZip, in the tab. Nothing is sent to a server, and no conversion API is involved.
- **Conversion works offline.** Once the page has loaded, you can turn off Wi-Fi or mobile data and still convert. Only the “Load a sample” button needs a connection, to download the sample file.
- **Nothing is stored.** The converter sets no cookies and writes nothing to browser storage (no localStorage, sessionStorage, IndexedDB, Cache Storage or service worker). Files are kept only in the tab's memory, and the text fields have `autocomplete="off"` so the browser does not restore them when you come back to the page.

You do not have to take our word for it:

1. Open a converter page, then turn off your network connection.
2. Open the browser's developer tools on the **Network** tab and convert a file. No request appears.
3. On the **Application** (Chrome) or **Storage** (Firefox) tab, the converter has written nothing: no cookies, local or session storage, IndexedDB, Cache Storage or service worker. Cloudflare, which hosts the site, may set its own bot-check cookie (such as `__cf_bm`) when it challenges a visitor; the converter's code never sets or reads cookies.

The code enforces these promises: `npm test` fails if any script in `js/` or `vendor/`

- uses browser storage (`localStorage`, `sessionStorage`, `indexedDB`, `caches`, service workers, `document.cookie`);
- opens a network channel (`XMLHttpRequest`, `sendBeacon`, `WebSocket`, `EventSource`);
- calls `fetch()` for anything other than the sample files, or the URL proxy on the local-only page `index.url-proxy.html`.

It also fails if a converter page loses its offline and “nothing is stored” notes, or a text field loses `autocomplete="off"`. See `tests/seo-check.mjs`.

The live site is this repository, built by `scripts/build-dist.mjs` without changes. To compare, build it from a git clone (`npm run build`; page dates come from the git history, so a ZIP download builds with today's date) and diff `dist-site/` with the files the site serves.

To report a security or privacy problem, see [SECURITY.md](SECURITY.md).

## Run it locally

```bash
python3 server.py      # or: ./run.sh
```

Then open <http://127.0.0.1:8877/>. The server listens on localhost only. Use the server rather than opening the HTML files directly: the pages load JavaScript modules, which browsers block on `file://` pages, and some paths start at the site root.

`index.url-proxy.html` is a local-only version of the home page with a “From a URL” tab. It fetches pages through the `/proxy` endpoint of `server.py`, because browsers block most cross-site requests (CORS). This page is never deployed.

## Tests

```bash
npm install
npm test
```

- `tests/generate-test.mjs` converts `samples/article.html` with the same modules as the page, checks the zip and EPUB structure, and runs [EPUBCheck 5.4.0](https://github.com/w3c/epubcheck) if `tools/epubcheck-5.4.0/epubcheck.jar` exists (needs Java; skipped otherwise).
- `tests/fixes-test.mjs` covers past bugs.
- `tests/txt-test.mjs` covers TXT to EPUB:
  - encodings (fixtures in `tests/fixtures/txt/`, written by `tests/make-txt-fixtures.py`);
  - chapter headings and false positives, paragraph layouts, escaping;
  - a 1,205-chapter book, a long book with no headings, and a 20 MB novel.
- `tests/seo-check.mjs` checks page metadata, structured data, `sitemap.xml`, `llms.txt`, and the privacy guards above.
- `tests/large-file-test.mjs` (`npm run test:large`) converts ~10 MB and ~40 MB inputs in headless Chrome, and checks the 50 MB cap and the proxy limits. It needs `python3 server.py --allow-private` running on port 8877, and Java for EPUBCheck.

GitHub Actions runs `npm test` on every push to `main` and on every pull request (`.github/workflows/test.yml`).

## Features

- Upload one or more `.html` files (each becomes a chapter), plus image files for relative `<img>` paths, or paste HTML
- Mozilla Readability to extract the article
- Title, author, language, and an optional cover (otherwise an SVG cover is generated)
- Table of contents from headings
- Images embedded in the EPUB: resized to 1600 px on the longest edge and recompressed. Tiny images are left alone, and transparent PNGs stay PNG.
- Word: headings, lists, tables and images through Mammoth
- TXT: encoding detection (UTF-8/16, GBK, Big5, Shift-JIS, EUC-KR, Windows-1251 and others), chapter detection, paragraph repair
- A 50 MB total input cap with a clear error, and a progress bar while the page stays responsive

SVG and MathML in the source HTML are removed.

## Layout

- `index.html`, `css/`, `js/`: the static site
- `js/epub-builder.js`, `js/extract.js`, `js/xhtml.js`: shared conversion logic
- `js/limits.js`, `js/compress.js`: size caps and canvas image compression
- `js/offline-note.js`: shows the “you are offline” note
- `js/feedback.js`: builds the feedback link in the footer, so the address is not in the static HTML
- `vendor/`: JSZip, Mammoth and Mozilla Readability. `Readability.cjs` is the same file as `Readability.js`, for the Node tests.
- `fonts/`: self-hosted Fraunces and Source Sans 3. The `@font-face` rules are at the top of `css/styles.css`.
- `samples/`: files behind “Load a sample”, and the merge example
- `server.py`: local static server with `/proxy?url=` (20 MB per resource, 15-second timeout)
- `_headers`, `_redirects`: Cloudflare Pages headers and redirects (www → apex, `noindex` for the pages.dev copy only)
- `robots.txt`, `sitemap.xml`, `llms.txt`

## Build and deploy

`dist-site/` is generated; do not edit it by hand.

```bash
npm run build                 # node scripts/build-dist.mjs
npm run deploy:preview        # https://preview.htmltoepubconverter.pages.dev
npm run deploy                # production
```

The build copies an explicit allowlist of files, so `.env`, `server.py`, the tests and the proxy page are never copied. It also:

- adds `?v=<content hash>` to every local script, stylesheet and JS import;
- writes each page's last-change date into `sitemap.xml`, the visible “Last updated” line, JSON-LD and `llms.txt`. The date comes from the newest commit that touches the page's sources, so commit before you build.

It refuses to finish if the output has any of these:

- hidden files or a possible secret;
- an unstamped reference, or a file missing behind a `<link>` or CSS `url()`;
- Google Fonts;
- a `noindex` page, or `X-Robots-Tag` outside the pages.dev rule;
- the URL tab.

`scripts/deploy.sh` reads `CF_ACCOUNT_TOKEN` (a Cloudflare API token with Pages edit access) and `CF_ACCOUNT_ID` from `.env`, which is never committed. It then runs a pinned `wrangler pages deploy`.

## Indexing

- `robots.txt` allows everything and points to `sitemap.xml`. Do not add a `Disallow` line.
- Only the `htmltoepubconverter.pages.dev` copy is `noindex`, through `_headers`. The build refuses a `noindex` page (other than `404.html`) and `X-Robots-Tag` under any other rule. After a deploy, check that the real domain sends no `x-robots-tag` header.
- Submit `https://htmltoepubconverter.com/sitemap.xml` in Google Search Console and Bing Webmaster Tools (Bing can import the site from Search Console). Bing's index also feeds ChatGPT search and Copilot.

## Local server safety

Other web pages open in the same browser can send requests to `127.0.0.1`, so `server.py`:

- answers only when the Host header is `127.0.0.1`, `localhost` or `[::1]`, which blocks DNS rebinding;
- never serves hidden files or folders such as `.env` or `.git`;
- serves `/proxy` only with the `X-HTML-To-EPUB: 1` header that `js/app.js` sends. Another site cannot add it without a CORS preflight, and the server does not answer preflights.
- returns proxied bytes as an inert `application/octet-stream` download with `nosniff` and a sandbox CSP. The real type is in `X-Upstream-Content-Type`.
- fetches and follows redirects only to http(s), and refuses private, loopback and link-local addresses at every hop. Start it with `python3 server.py --allow-private` to convert pages from your own network.

## Licence

Copyright © 2026 inferloom. The code is free software; the site's written content and images are not.

### Code: GNU AGPL v3

Everything in this repository is licensed under the GNU Affero General Public License, version 3, as published by the Free Software Foundation, except the site content listed below and the third-party components. That includes:

- the JavaScript, CSS and HTML markup;
- the converter's interface text (form labels, buttons and messages);
- the build and deploy scripts and the tests;
- the files in `samples/` and `tests/fixtures/`.

It is distributed WITHOUT ANY WARRANTY; see [`LICENSE`](LICENSE) for details. If you run a modified version as a website, the AGPL requires you to offer its users the source code of your version.

### Site content: all rights reserved

These are not licensed under the AGPL:

- **The written content of the pages:** the headings, paragraphs, how-to steps, FAQ, page titles, meta descriptions and the text in the structured data. This covers `index.html`, `index.url-proxy.html`, `404.html`, `docx-to-epub/index.html`, `txt-to-epub/index.html`, `zh/txt-to-epub/index.html` and `merge-html-files-into-one-epub/index.html`.
- **`llms.txt`**.
- **The images:**
  - `favicon.svg`, `favicon-32.png`, `favicon-192.png` and `apple-touch-icon.png`;
  - the five `og-image.png` files;
  - `chapter-with-image.png` and `toc.png` in `merge-html-files-into-one-epub/`.

You may clone, build and run this repository, content included, on your own computer, for example to check the privacy claims above. Do not publish the content on a site of your own. If you run your own copy:

- write your own text and make your own images;
- give it your own name and domain, so that people do not mistake it for this site.

### Third-party components

Third-party components keep their own licences; see [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md).
