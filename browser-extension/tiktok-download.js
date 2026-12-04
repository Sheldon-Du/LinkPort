// Serialized by chrome.scripting.executeScript. Keep its helpers inside the function.
export function inspectTikTokDownloadPage(expectedHandle, expectedId) {
  const videoPath = /^\/@([a-z\d._]+)\/video\/(\d{10,25})\/?$/iu;
  const site = location.hostname;
  if (location.protocol !== "https:" || location.port || !["www.tiktok.com", "tiktok.com", "m.tiktok.com"].includes(site)) {
    return { status: "blocked", reason: "navigated" };
  }

  function visible(selector) {
    return [...document.querySelectorAll(selector)].some(node => {
      if (!node.getClientRects().length || node.closest("[hidden], [aria-hidden=true]")) return false;
      const style = getComputedStyle(node);
      return style.visibility === "visible" && style.display !== "none";
    });
  }

  const title = document.title.trim();
  if (/^\/login(?:\/|$)/iu.test(location.pathname) ||
      /^(?:(?:log\s*in|sign\s*in)\s*(?:[|–-]|$)|登[录入]\s*(?:TikTok|[|–-]|$))/iu.test(title) ||
      visible('#loginModalContentContainer, #login-modal-title, [data-e2e="login-modal"]')) {
    return { status: "blocked", reason: "login" };
  }
  if (/^(?:verify (?:to continue|you are human)|security verification|captcha|安全验证)(?:\s*[|–-].*)?$/iu.test(title) ||
      visible('#captcha_verify_container, #captcha-verify-container, [data-e2e="captcha-modal"], iframe[src*="captcha"]')) {
    return { status: "blocked", reason: "verification" };
  }
  if (/^(?:429(?:\s|$)|too many requests)/iu.test(title)) {
    return { status: "blocked", reason: "rate-limit" };
  }

  const route = videoPath.exec(location.pathname);
  const account = route?.[1].toLowerCase();
  if (!account || typeof expectedHandle !== "string" || account !== expectedHandle.toLowerCase() || route[2] !== expectedId) {
    return { status: "blocked", reason: "navigated" };
  }

  function readJson(id) {
    try {
      const text = document.getElementById(id)?.textContent;
      return text ? JSON.parse(text) : null;
    } catch {
      return null;
    }
  }

  const data = readJson("__UNIVERSAL_DATA_FOR_REHYDRATION__");
  const detailScope = data?.__DEFAULT_SCOPE__?.["webapp.video-detail"];
  const detail = detailScope?.itemInfo?.itemStruct;
  const item = detail?.id === expectedId ? detail : [
    readJson("SIGI_STATE"), readJson("sigi-persisted-data")
  ].map(state => state?.ItemModule?.[expectedId]).find(post => post?.id === expectedId);
  if (!item) {
    const loading = /^(?:please wait|just a moment)[.\s…!]*$/iu;
    if (loading.test(title) || loading.test(document.body?.innerText?.trim() || "") ||
        (document.getElementById("cs") && document.getElementById("wci"))) {
      return { status: "pending", reason: "initial-verification" };
    }
    if (/^(?:404\b|video (?:not available|unavailable)|视频不可用)/iu.test(title) ||
        /(?:not found|has been deleted)/iu.test(detailScope?.statusMsg || "")) {
      return { status: "unavailable", reason: "missing-post" };
    }
    return { status: "pending", reason: detail ? "post-mismatch" : "missing-detail" };
  }
  const author = item.authorInfo?.uniqueId ?? item.authorInfo?.unique_id ??
    (typeof item.author === "string" ? item.author : item.author?.uniqueId ?? item.author?.unique_id);
  if (typeof author !== "string" || !author) return { status: "unavailable", reason: "author-missing" };
  if (author.toLowerCase() !== account) return { status: "unavailable", reason: "author-mismatch" };
  if (item.imagePost || item.isPhoto) return { status: "unavailable", reason: "photo-post" };
  const blocked = [item.itemControl?.canDownload, item.isDownloadable, item.video?.download?.canDownload]
    .some(value => value === false || value === 0 || value === "false");
  if (blocked) return { status: "unavailable", reason: "download-disabled" };
  if (!item.video && item.isContentClassified === true) return { status: "blocked", reason: "login" };
  const address = [item.video?.downloadAddr, item.video?.download?.url]
    .find(value => typeof value === "string" && value.trim());
  if (!address) return { status: "unavailable", reason: "no-download-address" };
  const downloadUrl = address.trim();
  return {
    status: "ready",
    downloadUrl: downloadUrl.startsWith("//") ? "https:" + downloadUrl : downloadUrl,
    title: typeof item.desc === "string" ? item.desc.slice(0, 512) : ""
  };
}

export function formatTikTokJob(post, result) {
  if (result?.status !== "ready" || typeof result.downloadUrl !== "string" ||
      !/^\d{10,25}$/u.test(post?.id || "") ||
      result.downloadUrl.length > 8192 || /[\u0000-\u001f\u007f]/u.test(result.downloadUrl)) return null;
  try {
    const page = new URL(post.url);
    const media = new URL(result.downloadUrl);
    if (page.protocol !== "https:" || page.username || page.password || page.port || page.search || page.hash ||
        !["www.tiktok.com", "tiktok.com", "m.tiktok.com"].includes(page.hostname) ||
        !new RegExp(`^/@[a-z\\d._]+/video/${post.id}/?$`, "iu").test(page.pathname) ||
        media.protocol !== "https:" || media.username || media.password || media.port || media.hash ||
        !/(?:^|\.)(?:tiktok\.com|tiktokcdn(?:-us|-eu)?\.com|tiktokv\.com)$/u.test(media.hostname) ||
        /\.(?:m3u8|mpd|m4a|aac|mp3|apk|exe|msi|dmg|html?)(?:$|\/)/iu.test(decodeURIComponent(media.pathname))) return null;

    const title = typeof result.title === "string" && result.title.trim() ? result.title : post.title;
    let stem = String(title || "TikTok")
      .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/gu, "_")
      .replace(/[\u202a-\u202e\u2066-\u2069]/gu, "")
      .replace(/\s+/gu, " ").replace(/^[ .]+|[ .]+$/gu, "");
    if (!stem) stem = "TikTok";
    if (/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(stem)) stem = "_" + stem;
    // Leave room for the post ID in both filename limits applied by the shared saver.
    const suffix = ` - ${post.id}`;
    const points = Array.from(stem).slice(0, 100 - suffix.length).join("");
    const { read } = new TextEncoder().encodeInto(points, new Uint8Array(232 - suffix.length));
    const trimmed = points.slice(0, read).replace(/[ .]+$/gu, "");
    return { url: media.href, filename: `${trimmed || "TikTok"}${suffix}.mp4`, referer: page.href };
  } catch {
    return null;
  }
}
