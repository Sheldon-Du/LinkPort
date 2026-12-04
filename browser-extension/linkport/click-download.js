(() => {
  const directFile = /\.(?:zip|7z|rar|tar|gz|xz|bz2|pdf|iso|msi|exe|dmg|apk|mp4|mkv|m4a|mov|webm|mp3|aac|wav|flac|docx?|xlsx?|pptx?|csv|epub|torrent)$/iu;
  let enabled = false;
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.autoTakeover) enabled = changes.autoTakeover.newValue !== false;
  });
  void chrome.storage.local.get({ autoTakeover: true }).then(value => {
    enabled = value.autoTakeover === true;
  }).catch(() => {});

  window.addEventListener("click", event => {
    if (!enabled || !event.isTrusted || !event.cancelable || event.defaultPrevented ||
        event.button !== 0 || event.ctrlKey || event.shiftKey || event.altKey || event.metaKey) return;
    const anchor = event.composedPath().find(node => node instanceof HTMLAnchorElement);
    if (!anchor?.href || anchor.relList.contains("external")) return;
    const target = anchor.target || document.querySelector("base[target]")?.target;
    if (target && !["_self", "_blank"].includes(target.toLowerCase())) return;
    const url = new URL(anchor.href);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return;
    if (!anchor.hasAttribute("download") && (!directFile.test(url.pathname) || anchor.hasAttribute("onclick"))) return;

    event.preventDefault();
    // Preserve the anchor's download attribute, referrer policy and URL if LinkPort declines.
    const fallback = anchor.cloneNode(false);
    fallback.removeAttribute("onclick");
    fallback.removeAttribute("id");
    fallback.href = url.href;
    fallback.hidden = true;
    void (async () => {
      try {
        const result = await chrome.runtime.sendMessage({
          type: "linkport-click-download",
          url: url.href,
          filename: anchor.getAttribute("download") || ""
        });
        if (result?.handled) return;
      } catch {
        // The extension may be reloading or disconnected from the desktop app.
      }
      document.documentElement.append(fallback);
      try { fallback.click(); } finally { fallback.remove(); }
    })();
  });
})();
