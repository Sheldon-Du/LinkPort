import { classify, downloadFile, webUrl } from "./media.js";
import { findCompleteDouyinDownload } from "./douyin-download.js";
import { probeMp4Download } from "./mp4-tracks.js";
import { isDouyinPage } from "./douyin.js";
import { isTikTokPage } from "./tiktok.js";
import { youtubeWatchUrl } from "./youtube.js";

export const downloadMenuId = "video-extractor-download-current";

function openPage(path, params) {
  const url = new URL(chrome.runtime.getURL(path));
  url.search = new URLSearchParams(params);
  return chrome.tabs.create({ url: url.href });
}

function playerAddress(value) {
  return webUrl(value)?.href || (typeof value === "string" && value.startsWith("blob:") ? value : "");
}

async function verifyFile(value) {
  const url = webUrl(value);
  if (!url) return null;
  const signal = AbortSignal.timeout(4500);
  try {
    const response = await fetch(url.href, { credentials: "omit", redirect: "error", signal,
      headers: { Range: "bytes=0-511" } });
    const reader = response.body?.getReader();
    if (!reader) return null;
    try {
      if (response.status !== 200 && (response.status !== 206 ||
          !/^bytes 0-\d+\/(?:\d+|\*)$/iu.test(response.headers.get("content-range") || ""))) return null;
      const mime = (response.headers.get("content-type") || "").trim().toLowerCase();
      const disposition = response.headers.get("content-disposition") || "";
      const sample = new Uint8Array(64);
      let count = 0;
      while (count < sample.length) {
        const { value: bytes, done } = await reader.read();
        if (done) break;
        const part = bytes.subarray(0, sample.length - count);
        sample.set(part, count);
        count += part.length;
      }
      if (!count) return null;
      const text = new TextDecoder().decode(sample.subarray(0, count));
      if (/^\s*<(?:!doctype|html\b|head\b|body\b|script\b|title\b|\?xml)/iu.test(text) ||
          /^(?:text\/|application\/(?:xhtml\+xml|json)(?:[;\s]|$))/iu.test(mime)) return null;
      const item = classify(url.href, { mime, disposition });
      if (item?.kind === "file" && mime.startsWith("video/")) return item;
      if (mime && !/^(?:application|binary)\/octet-stream(?:[;\s]|$)/u.test(mime)) return null;

      const ascii = start => String.fromCharCode(...sample.subarray(start, start + 4));
      if (count >= 12 && ascii(4) === "ftyp" && !/^(?:avif|avis|heic|heix|mif1|M4A )$/u.test(ascii(8))) {
        return classify(url.href, { mime: "video/mp4", disposition });
      }
      if (count >= 4 && sample[0] === 0x1a && sample[1] === 0x45 && sample[2] === 0xdf && sample[3] === 0xa3) {
        return classify(url.href, { mime: item?.extension === "mkv" ? "video/x-matroska" : "video/webm", disposition });
      }
      if (count >= 12 && ascii(0) === "RIFF" && ascii(8) === "AVI ") {
        return classify(url.href, { mime: "video/x-msvideo", disposition });
      }
      return null;
    } finally {
      void reader.cancel().catch(() => {});
    }
  } catch {
    return null;
  }
}

export async function downloadFromContext(info, tab, listItems, save = downloadFile, { onNeedsSelection } = {}) {
  const page = webUrl(info.pageUrl || tab?.url);
  if (!page || !Number.isSafeInteger(tab?.id) || tab.id < 0) return;
  const tabId = tab.id;
  const clickedVideo = info.mediaType === "video";
  const clickedSource = clickedVideo ? playerAddress(info.srcUrl) : "";
  const frame = webUrl(info.frameUrl);
  const frameId = info.frameId;
  const isCurrent = async () => {
    const current = await chrome.tabs.get(tabId).catch(() => null);
    if (webUrl(current?.url)?.href !== page.href) return false;
    if (!frame || !Number.isSafeInteger(frameId) || frameId <= 0) return true;
    const inner = await chrome.webNavigation.getFrame({ tabId, frameId }).catch(() => null);
    return webUrl(inner?.url)?.href === frame.href;
  };
  const open = async (path, params) => {
    if (!await isCurrent()) return;
    if (onNeedsSelection) await onNeedsSelection();
    else await openPage(path, params);
  };
  const choose = () => open("popup.html", { source: tabId });

  if (!await isCurrent()) return;
  const watch = youtubeWatchUrl(page.href);
  if (watch) return open("youtube.html", { video: new URL(watch).searchParams.get("v"), start: 1 });

  const douyinPage = isDouyinPage(page.href);
  if (frame && frame.href !== page.href && (!clickedVideo || douyinPage || isTikTokPage(page.href) ||
      isDouyinPage(frame.href) || isTikTokPage(frame.href))) return choose();
  const result = await listItems(tabId, douyinPage, false, true);
  if (webUrl(result?.pageUrl)?.href !== page.href || !await isCurrent()) return;

  if (result.site) {
    const { player } = result;
    if (clickedVideo && (!clickedSource || clickedSource !== playerAddress(player?.src))) return choose();
    const title = player?.title || (player?.postId ? (result.site === "tiktok" ? "TikTok_" : "抖音_") + player.postId : "");
    if (result.site === "douyin") {
      const { file } = await findCompleteDouyinDownload(result.downloadCandidates || [], { deadline: Date.now() + 9000 });
      if (!file) return choose();
      if (await isCurrent()) await save(file, { title });
      return;
    }
    if (result.site === "tiktok") {
      const current = result.items.find(item => item.id === result.currentId);
      if (!current || !webUrl(current.url)) return choose();
      const tracks = await probeMp4Download(current.url, AbortSignal.timeout(6000)).catch(() => "");
      if (tracks !== "complete") return choose();
      if (await isCurrent()) await save(current, { title });
      return;
    }
    return choose();
  }

  const playerUrls = result.playerUrls || [];
  const target = clickedVideo ? webUrl(clickedSource)?.href : playerUrls.length === 1 ? playerUrls[0] : "";
  if (!target) return choose();
  const item = result.items.find(candidate => candidate.url === target);
  if (item?.kind === "hls" && item.id) {
    await open("hls.html", { tab: tabId, id: item.id });
    return;
  }
  if (item?.kind === "dash") return choose();
  const file = await verifyFile(target);
  if (!file) return choose();
  if (await isCurrent()) await save(file);
}
