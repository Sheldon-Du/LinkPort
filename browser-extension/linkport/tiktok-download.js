// Serialized by chrome.scripting.executeScript. Keep its helpers inside the function.
export async function resolveTikTokDownload(postUrl, expectedHandle, expectedId) {
  const accountPath = /^\/@([a-z\d._]+)\/?$/iu;
  const videoPath = /^\/@([a-z\d._]+)\/video\/(\d{10,25})\/?$/iu;
  const site = location.hostname;
  const account = accountPath.exec(location.pathname)?.[1]?.toLowerCase();
  if (location.protocol !== "https:" || !["www.tiktok.com", "tiktok.com", "m.tiktok.com"].includes(site) ||
      !account || typeof expectedHandle !== "string" || account !== expectedHandle.toLowerCase()) {
    return { status: "blocked", reason: "navigated" };
  }

  let page;
  try {
    page = new URL(postUrl, location.origin);
  } catch {
    return { status: "unavailable" };
  }
  const route = videoPath.exec(page.pathname);
  if (page.origin !== location.origin || page.username || page.password || page.search || page.hash ||
      route?.[1]?.toLowerCase() !== account || route[2] !== expectedId) {
    return { status: "unavailable" };
  }

  function readJson(html, id) {
    const pattern = new RegExp(
      `<script\\b[^>]*\\s+id\\s*=\\s*(?:"${id}"|'${id}'|${id}(?=\\s|>))[^>]*>([\\s\\S]*?)<\\/script\\s*>`, "iu");
    try {
      const text = pattern.exec(html)?.[1];
      return text ? JSON.parse(text) : null;
    } catch {
      return null;
    }
  }

  const maximum = 8 * 1024 * 1024;
  const signal = AbortSignal.timeout(8500);
  let html = "";
  try {
    const response = await fetch(page.href, { credentials: "omit", redirect: "manual", signal });
    if (response.status === 401) return { status: "blocked", reason: "login" };
    if (response.status === 429) return { status: "blocked", reason: "rate-limit" };
    if (response.status === 403 || response.status === 451) return { status: "blocked", reason: "access" };
    if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
      return { status: "blocked", reason: "redirect" };
    }
    if (response.status === 404 || response.status === 410) return { status: "unavailable" };
    if (!response.ok || !response.body) return { status: "error" };
    if (response.url && response.url !== page.href) return { status: "blocked", reason: "redirect" };
    const type = response.headers.get("content-type");
    if (type && !/^(?:text\/html|application\/xhtml\+xml)(?:\s*;|$)/iu.test(type)) return { status: "error" };
    if (Number(response.headers.get("content-length")) > maximum) {
      void response.body.cancel().catch(() => {});
      return { status: "error" };
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let bytes = 0;
    let done = false;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) {
          done = true;
          break;
        }
        bytes += next.value.byteLength;
        if (bytes > maximum) return { status: "error" };
        html += decoder.decode(next.value, { stream: true });
      }
      html += decoder.decode();
    } finally {
      if (!done) void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  } catch {
    return { status: "error" };
  }

  const title = /<title\b[^>]*>([^<]{0,200})<\/title\s*>/iu.exec(html)?.[1]?.trim() || "";
  if (/^(?:(?:log\s*in|sign\s*in)\s*(?:[|–-]|$)|登[录入]\s*(?:TikTok|[|–-]|$))/iu.test(title) ||
      /<(?:div|section)\b[^>]*\s+id\s*=\s*["']loginModalContentContainer["']/iu.test(html)) {
    return { status: "blocked", reason: "login" };
  }
  if (/^(?:verify (?:to continue|you are human)|security verification|captcha|安全验证)(?:\s*[|–-].*)?$/iu.test(title) ||
      /<(?:div|section)\b[^>]*\s+id\s*=\s*["'](?:captcha[-_]verify[-_](?:container|image)|tiktok-verify-page|ttcaptcha)["']/iu.test(html)) {
    return { status: "blocked", reason: "verification" };
  }

  const data = readJson(html, "__UNIVERSAL_DATA_FOR_REHYDRATION__");
  const detail = data?.__DEFAULT_SCOPE__?.["webapp.video-detail"]?.itemInfo?.itemStruct;
  const item = detail?.id === expectedId ? detail : readJson(html, "SIGI_STATE")?.ItemModule?.[expectedId];
  const author = typeof item?.author === "string" ? item.author : item?.author?.uniqueId ?? item?.author?.unique_id;
  if (item?.id !== expectedId || typeof author !== "string" || author.toLowerCase() !== account ||
      item.imagePost || item.isPhoto || item.itemControl?.canDownload === false || item.isDownloadable === false ||
      !item.video || typeof item.video.downloadAddr !== "string" || !item.video.downloadAddr) {
    return { status: "unavailable" };
  }
  return {
    status: "ready",
    downloadUrl: item.video.downloadAddr,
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
      .replace(/\s+/gu, " ").slice(0, 135)
      .replace(/[\ud800-\udbff]$/u, "").replace(/^[ .]+|[ .]+$/gu, "");
    if (!stem) stem = "TikTok";
    if (/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(stem)) stem = "_" + stem;
    return { url: media.href, filename: `${stem} - ${post.id}.mp4`, referer: page.href };
  } catch {
    return null;
  }
}
