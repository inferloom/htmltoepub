/**
 * Footer feedback link. The address is put together here, so it is not in
 * any page's HTML for simple address harvesters. Without JavaScript the link
 * stays hidden. Mail to this address is forwarded by Cloudflare Email Routing.
 */
(() => {
  const address = ["feedback", ["htmltoepubconverter", "com"].join(".")].join("@");
  const zh = (document.documentElement.lang || "").toLowerCase().startsWith("zh");
  const page = (document.querySelector("h1") || {}).textContent || document.title;
  const subject = (zh ? "网站反馈：" : "Feedback: ") + page.trim();
  for (const link of document.querySelectorAll("a[data-feedback]")) {
    link.href = `mailto:${address}?subject=${encodeURIComponent(subject)}`;
    link.textContent = (zh ? "意见反馈：" : "Feedback: ") + address;
    link.hidden = false;
  }
})();
