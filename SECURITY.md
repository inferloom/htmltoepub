# Security policy

## Reporting a problem

Report security and privacy problems privately on GitHub: open the **Security** tab of this repository and choose **Report a vulnerability**, or go straight to <https://github.com/inferloom/htmltoepub/security/advisories/new>. Please do not open a public issue for them.

Reports we especially want:

- anything that sends a user's files, pasted HTML or book details off their device, or stores them in the browser, against the promises in the [README](README.md#privacy-what-the-site-promises-and-how-to-check-it);
- script that runs from a crafted input (an HTML, DOCX or TXT file, a file name, a title or a document property), either on the site or inside the EPUB it produces;
- a problem in JSZip, Mammoth or Readability as they are shipped in `vendor/`.

Please include the page, the browser, and a file or steps that reproduce the problem.

## What is covered

The live site <https://htmltoepubconverter.com/> and the `main` branch of this repository. There are no releases or older versions to patch.

`server.py` and `index.url-proxy.html` are local development tools and are not deployed.
