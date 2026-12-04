# Third-party notices

The site ships these files unmodified. Each keeps its own licence; the full texts are in `licenses/` and `fonts/`.

| Component | Version | Files | Licence | Licence text |
| --- | --- | --- | --- | --- |
| [JSZip](https://github.com/Stuk/jszip) | 3.10.1 | `vendor/jszip.min.js` | MIT or GPL-3.0 (dual; used here under MIT). Bundles [pako](https://github.com/nodeca/pako) (MIT). | `licenses/jszip-LICENSE.md` |
| [Mammoth](https://github.com/mwilliamson/mammoth.js) | 1.13.0 | `vendor/mammoth.browser.min.js` | BSD-2-Clause. The browser build bundles its npm dependencies, each under its own licence: @xmldom/xmldom, argparse, base64-js, dingbat-to-unicode, jszip, lop, underscore, xmlbuilder. | `licenses/mammoth-LICENSE.txt` |
| [Mozilla Readability](https://github.com/mozilla/readability) | 0.6.0 | `vendor/Readability.js`, `vendor/Readability.cjs` (the same file) | Apache-2.0 | `licenses/readability-LICENSE.md`, `licenses/Apache-2.0.txt` |
| [Fraunces](https://github.com/undercasetype/Fraunces) | | `fonts/fraunces-*.woff2` | SIL Open Font License 1.1 | `fonts/OFL-fraunces.txt` |
| [Source Sans 3](https://github.com/adobe-fonts/source-sans) | | `fonts/source-sans-3-*.woff2` | SIL Open Font License 1.1 | `fonts/OFL-sourcesans3.txt` |

The Node tests also use packages from npm (`jsdom`, `jszip`, `mammoth`, `puppeteer-core`). They are installed by `npm install` and are not part of the site.
