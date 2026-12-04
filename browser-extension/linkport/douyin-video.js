import { probeMp4Download } from "./mp4-tracks.js";

export function isDouyinPage(value) {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && /(?:^|\.)douyin\.com$/u.test(url.hostname);
  } catch {
    return false;
  }
}

function cdnVideo(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port ||
        !/(?:^|\.)douyinvod\.com$/u.test(url.hostname) ||
        /\.(?:m3u8|mpd|apk|exe|msi|dmg)(?:$|\/)/iu.test(url.pathname)) return null;
    url.hash = "";
    return url;
  } catch {
    return null;
  }
}

function assetKey(url) {
  return /^\/video\/tos\/(.+)$/u.exec(url.pathname)?.[1] || url.href;
}

export function douyinCandidates(player) {
  if (!player) return [];
  const separateTracks = new Set();
  const offered = [];
  for (const format of Array.isArray(player.formats) ? player.formats : []) {
    const url = cdnVideo(format?.url);
    if (!url) continue;
    if (format.track === "video" || format.track === "audio") separateTracks.add(assetKey(url));
    else if (format.track === "complete") offered.push(url);
  }
  const current = cdnVideo(player.src);
  const ordered = current ? [current, ...offered] : offered;
  return [...new Set(ordered.filter(url => !separateTracks.has(assetKey(url))).map(url => url.href))].slice(0, 12);
}

export async function verifiedDouyinVideo(player, referer, { probe = probeMp4Download, timeout = 14000 } = {}) {
  if (!player || !isDouyinPage(referer)) return { status: "no-video" };
  const candidates = douyinCandidates(player);
  let html = false;
  let partial = false;
  const deadline = Date.now() + timeout;
  for (const url of candidates) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const signal = AbortSignal.timeout(Math.min(remaining, 3500));
    const result = await probe(url, signal).catch(() => "unavailable");
    if (result === "complete") {
      const fallback = /^\d{10,25}$/u.test(player.postId) ? "抖音-" + player.postId : "抖音视频";
      const name = typeof player.title === "string" ? player.title.trim().slice(0, 140) : "";
      const stem = name.replace(/[<>:"/\\|?*\u0000-\u001f]/gu, "_").replace(/[ .]+$/u, "") || fallback;
      return { status: "ready", job: { url, name: name || fallback, filename: stem + ".mp4", referer } };
    }
    html ||= result === "html";
    partial ||= result === "audio" || result === "video";
  }
  return { status: html ? "html" : partial ? "partial" : candidates.length ? "unverified" : "no-direct-file" };
}
