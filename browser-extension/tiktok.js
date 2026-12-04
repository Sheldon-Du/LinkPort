import { classify, webUrl } from "./media.js";

export function isTikTokPage(value) {
  const host = webUrl(value)?.hostname;
  return host === "tiktok.com" || host === "www.tiktok.com" || host === "m.tiktok.com";
}

// Chrome serializes this function to run on the visible TikTok tab.
export function scanTikTokPost() {
  if (!["tiktok.com", "www.tiktok.com", "m.tiktok.com"].includes(location.hostname)) return null;
  const route = /^\/@[^/]+\/video\/(\d{10,25})\/?$/u.exec(location.pathname);
  if (!route) return null;
  const postId = route[1];
  function readJson(id) {
    try {
      const script = document.getElementById(id);
      return script && JSON.parse(script.textContent);
    } catch {
      return null;
    }
  }
  const data = readJson("__UNIVERSAL_DATA_FOR_REHYDRATION__");
  const detail = data?.__DEFAULT_SCOPE__?.["webapp.video-detail"]?.itemInfo?.itemStruct;
  const item = detail?.id === postId ? detail : readJson("SIGI_STATE")?.ItemModule?.[postId];
  const video = item?.video;
  const elements = document.querySelectorAll("video");
  const player = document.querySelector("#media-card-0 video") || (elements.length === 1 ? elements[0] : null);
  const allowed = item?.itemControl?.canDownload !== false && item?.isDownloadable !== false;
  const downloadUrl = allowed && typeof video?.downloadAddr === "string" ? video.downloadAddr : "";
  return {
    postId, src: player?.currentSrc || player?.src, downloadUrl, downloadUnavailable: Boolean(item && !downloadUrl),
    title: typeof item?.desc === "string" ? item.desc.replace(/\s+/gu, " ").trim() : "",
    thumbnail: typeof video?.cover === "string" ? video.cover : "",
    duration: Number(video?.duration) || 0,
    width: Number(video?.width) || 0, height: Number(video?.height) || 0
  };
}

export function findTikTokMedia(player, items) {
  const url = webUrl(player?.downloadUrl);
  const tiktokCdn = url?.protocol === "https:" &&
    /(^|\.)(?:tiktok\.com|tiktokcdn(?:-us|-eu)?\.com|tiktokv\.com)$/u.test(url.hostname);
  if (!tiktokCdn) return { items: [] };

  const download = classify(url.href, { mime: "video/mp4" });
  if (download?.kind !== "file") return { items: [] };
  const current = { ...download, id: `tiktok:${player.postId}`, track: "complete" };
  const observed = items.find(item => item.url === url.href);
  if (observed) current.bytes = observed.bytes;
  return { current, items: [current, ...items.filter(item => item.url !== url.href)] };
}
