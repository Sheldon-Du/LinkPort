import { downloadFile, filenameFromTitle, webUrl } from "./media.js";
import { inspectMp4Tracks } from "./mp4-tracks.js";
import { findCompleteDouyinDownload } from "./douyin-download.js";
import { youtubeWatchUrl } from "./youtube.js";
import { parseTikTokProfile } from "./tiktok-profile.js";

const scan = document.querySelector("#scan");
const list = document.querySelector("#media");
const status = document.querySelector("#status");
const linkportStatus = document.querySelector("#linkport-status");
function showLinkPortStatus(result) {
  linkportStatus.textContent = result?.message || "";
  linkportStatus.hidden = result?.successful !== false || !result.message;
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.lastResult) showLinkPortStatus(changes.lastResult.newValue);
});
void chrome.storage.local.get("lastResult").then(({ lastResult }) => showLinkPortStatus(lastResult)).catch(() => {});
const pageName = document.querySelector("#page-name");
const template = document.querySelector("#row");
const youtubeEntry = document.querySelector("#youtube-entry");
const youtube = document.querySelector("#youtube");
const currentSection = document.querySelector("#current-video");
const currentList = document.querySelector("#current-media");
const currentThumbnail = document.querySelector("#current-thumbnail");
const currentTitle = document.querySelector("#current-title");
const currentFallback = document.querySelector("#current-fallback");
const resolveCurrent = document.querySelector("#resolve-current");
const openPost = document.querySelector("#open-post");
const seriesEntry = document.querySelector("#series-entry");
const downloadSeries = document.querySelector("#download-series");
const tiktokAccountEntry = document.querySelector("#tiktok-account-entry");
const downloadTikTokAccount = document.querySelector("#download-tiktok-account");
const otherSection = document.querySelector("#other-videos");
const otherHeading = document.querySelector("#other-heading");
const otherList = document.querySelector("#other-media");
const sourceParam = new URLSearchParams(globalThis.location?.search).get("source");
const sourceId = sourceParam && /^\d+$/u.test(sourceParam) ? Number(sourceParam) : null;
const sourceTab = Number.isSafeInteger(sourceId) ? await chrome.tabs.get(sourceId).catch(() => null) :
  (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
if (Number.isSafeInteger(sourceId)) document.body.classList.add("download-selection");
let summary = "";
let videoUrl;
let openPostUrl;
let seriesStartPostId;
let tiktokAccount;
const mp4Checks = new Map();
const trackLabels = { complete: "含画面和声音", audio: "仅音频", video: "仅画面" };

document.querySelector("#linkport").addEventListener("click", async () => {
  const page = new URL(chrome.runtime.getURL("linkport/popup.html"));
  if (sourceTab?.id) page.searchParams.set("source", sourceTab.id);
  try {
    await chrome.tabs.create({ url: page.href });
  } catch {
    showStatus("无法打开 LinkPort 面板。", true);
  }
});

function checkTracks(url) {
  if (!mp4Checks.has(url)) {
    mp4Checks.set(url, inspectMp4Tracks(url, AbortSignal.timeout(4000)).catch(() => ""));
  }
  return mp4Checks.get(url);
}

function showStatus(message, error = false) {
  status.textContent = message;
  status.classList.toggle("error", error);
}

function formatBytes(bytes) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function addRow(item, destination = list, {
  current = false, preview = false, previewOnly = false, duration = 0, fileTitle = "", douyinCandidates
} = {}) {
  const row = template.content.firstElementChild.cloneNode(true);
  const format = item.kind === "file" ? item.extension?.toUpperCase() || "视频" : item.kind.toUpperCase();
  row.querySelector(".format").textContent = format;
  const filename = row.querySelector(".filename");
  filename.title = item.name;
  filename.textContent = item.name;
  const details = [item.host];
  if (item.width && item.height) details.push(`${item.width} × ${item.height}`);
  if (duration) {
    const seconds = Math.round(duration);
    details.push(`${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`);
  }
  if (item.bytes && item.kind === "file") details.push(formatBytes(item.bytes));
  if (item.kind === "dash") details.push("仅提供清单链接");
  const detail = row.querySelector(".details");
  const save = row.querySelector(".save");
  const linkportSave = row.querySelector(".linkport-save");
  const nameField = row.querySelector(".download-name-input");
  const extension = item.extension ? `.${item.extension}` : "";
  if (current && item.kind === "file") {
    row.querySelector(".download-name").hidden = false;
    const preset = filenameFromTitle(fileTitle, item.extension);
    nameField.value = extension ? preset.slice(0, -extension.length) : preset;
    row.querySelector(".download-name-extension").textContent = extension;
  }
  const updateTrack = track => {
    const label = trackLabels[track] || "轨道未确认";
    detail.textContent = (preview && item.kind === "file" ? [label, ...details] : details).join(" · ");
    if (item.kind === "file") {
      save.textContent = current ? "保存当前视频" : track === "audio" ? "保存音频" :
        track === "video" ? "保存画面" : preview && !track ? "保存文件" : "保存视频";
    }
  };
  const copy = row.querySelector(".copy");
  copy.hidden = previewOnly;
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(item.url);
      showStatus("已复制链接。");
    } catch {
      showStatus("浏览器未能写入剪贴板。", true);
    }
  });

  updateTrack(item.track);
  if (item.kind === "dash" || previewOnly) {
    save.remove();
  } else {
    if (item.kind === "hls") save.textContent = "打开合并页";
    async function saveFile(toLinkPort) {
      const title = nameField.value.trim() || fileTitle;
      save.disabled = true;
      linkportSave.disabled = true;
      try {
        if (item.kind === "hls") {
          const url = new URL(chrome.runtime.getURL("hls.html"));
          url.search = new URLSearchParams({ tab: sourceTab.id, id: item.id });
          await chrome.tabs.create({ url: url.href });
        } else {
          let file = item;
          if (current && item.extension === "mp4") {
            showStatus("正在检查当前视频的音轨…");
            let track;
            if (douyinCandidates) {
              const result = await findCompleteDouyinDownload(douyinCandidates, { deadline: Date.now() + 20_000 });
              if (!result.file) {
                showStatus(result.sawHtml ? "抖音返回了网页，暂未找到可保存的完整 MP4。" :
                  "暂未确认有同时包含画面和声音的完整 MP4。", true);
                return;
              }
              file = result.file;
              track = "complete";
            } else {
              track = await checkTracks(item.url);
            }
            if (track) updateTrack(track);
            if (track === "audio" || track === "video") {
              showStatus(`这条地址${trackLabels[track]}，暂未找到完整视频。`, true);
              return;
            }
          }
          if (toLinkPort) {
            const result = await chrome.runtime.sendMessage({ type: "linkport-save", job: {
              url: file.url,
              filename: title ? filenameFromTitle(title, file.extension) : file.name,
              referer: sourceTab?.url
            } });
            showStatus(result.message, !result.ok || result.needsAttention);
          } else {
            await downloadFile(file, { title });
            showStatus("下载已交给浏览器。");
          }
        }
      } catch (error) {
        if (/cancel/i.test(error.message)) showStatus(summary);
        else showStatus(`保存失败。 ${error.message}`, true);
      } finally {
        save.disabled = false;
        linkportSave.disabled = false;
      }
    }
    save.addEventListener("click", () => saveFile(false));
    if (item.kind === "file" && webUrl(item.url)) {
      linkportSave.hidden = false;
      linkportSave.addEventListener("click", () => saveFile(true));
    }
  }
  if (preview && item.kind === "file") {
    const toggle = row.querySelector(".preview-toggle");
    toggle.hidden = false;
    let video;
    toggle.addEventListener("click", () => {
      if (video) {
        video.pause();
        video.removeAttribute("src");
        video.load();
        video.remove();
        video = null;
        toggle.textContent = "预览";
        toggle.setAttribute("aria-expanded", "false");
        return;
      }
      video = document.createElement(item.track === "audio" ? "audio" : "video");
      video.className = "media-preview";
      video.controls = true;
      video.muted = item.track !== "audio";
      video.playsInline = true;
      video.addEventListener("error", () => showStatus("这条资源无法预览，请试试其他候选。", true));
      video.src = item.url;
      row.append(video);
      toggle.textContent = "收起预览";
      toggle.setAttribute("aria-expanded", "true");
      void video.play().catch(() => {});
      if (!item.track && item.extension === "mp4") {
        void checkTracks(item.url).then(track => {
          if (track) updateTrack(track);
        });
      }
    });
  }
  destination.append(row);
}

function showCurrentPost(site, items, currentId, player, downloadCandidates) {
  const tiktok = site === "tiktok";
  const current = items.find(item => item.id === currentId);
  const others = items.filter(item => item.id !== currentId && (!tiktok || item.kind === "file"));
  currentSection.hidden = false;
  currentFallback.hidden = Boolean(current || player?.downloadUnavailable || tiktok && !player?.postId);
  const postId = /^\d{10,25}$/u.test(player?.postId || "") ? player.postId : "";
  openPostUrl = !tiktok && postId ? `https://www.douyin.com/video/${postId}` : "";
  openPost.hidden = !openPostUrl;
  const thumbnail = player?.thumbnail || "";
  const image = thumbnail.startsWith("data:image/jpeg;base64,") ? thumbnail : webUrl(thumbnail)?.href;
  currentThumbnail.hidden = !image;
  if (image) currentThumbnail.src = image;
  else currentThumbnail.removeAttribute("src");
  currentTitle.hidden = !player?.title || Boolean(current);
  currentTitle.textContent = player?.title || "";
  const siteName = tiktok ? "TikTok" : "抖音";
  const postTitle = player?.title || (postId ? `${siteName}_${postId}` : `${siteName}视频`);
  if (current) {
    addRow({
      ...current, name: postTitle,
      width: player.width || current.width, height: player.height || current.height
    }, currentList, { current: true, preview: true, duration: player.duration, fileTitle: postTitle,
      douyinCandidates: tiktok ? undefined : downloadCandidates });
  }
  otherSection.hidden = !others.length;
  otherSection.open = !current;
  otherHeading.textContent = `其他候选（${others.length}）`;
  for (const item of others) {
    const suffix = item.track === "audio" ? " - 音频" : item.track === "video" ? " - 画面" : "";
    const fileTitle = item.track ? Array.from(postTitle).slice(0, 100 - suffix.length).join("") + suffix : "";
    addRow(item, otherList, { preview: true, previewOnly: tiktok, fileTitle });
  }
  if (current) return "";
  if (tiktok) {
    if (player?.downloadUnavailable) return "该作品未提供下载地址。可在 TikTok 分享菜单查看「保存视频」是否可用。";
    return player ? "暂未读取到 TikTok 下载地址。作品加载后再点「重新扫描」。" : "请打开具体的 TikTok 作品页。";
  }
  if (!player) return "先播放要保存的视频，再点「重新扫描」。";
  return others.length ? "已找到当前播放器，暂未确认下载地址。可预览下方候选核对画面。" :
    "已找到当前播放器，暂未确认下载地址。播放几秒后再扫描。";
}

currentThumbnail.addEventListener("error", () => { currentThumbnail.hidden = true; });
otherSection.addEventListener("toggle", () => {
  if (!otherSection.open) otherList.querySelectorAll("video, audio").forEach(media => media.pause());
});

async function refresh(saveCurrent = false) {
  scan.disabled = true;
  resolveCurrent.disabled = true;
  seriesEntry.hidden = true;
  tiktokAccountEntry.hidden = true;
  tiktokAccount = null;
  youtubeEntry.hidden = true;
  showStatus(saveCurrent ? "正在解析当前作品…" : "正在扫描当前标签页…");
  try {
    if (!sourceTab) throw new Error("无法读取源网页。请回到视频页面重新扫描。");
    const reply = await chrome.runtime.sendMessage({
      type: "list", tabId: sourceTab.id, resolveDetail: saveCurrent
    });
    if (reply.error) throw new Error(reply.error);
    const { title, pageUrl, items, supported, site, currentId, player, series, downloadCandidates } = reply.data;
    seriesStartPostId = series?.postId;
    pageName.textContent = title || "";
    videoUrl = youtubeWatchUrl(pageUrl);
    youtubeEntry.hidden = !videoUrl;
    list.replaceChildren();
    currentList.replaceChildren();
    otherList.replaceChildren();
    currentSection.hidden = true;
    otherSection.hidden = true;
    tiktokAccount = parseTikTokProfile(pageUrl);
    if (tiktokAccount) {
      tiktokAccountEntry.hidden = false;
      showStatus(`可批量保存 @${tiktokAccount.handle} 主页上的视频。`);
      return;
    }
    if (!site) items.forEach(item => addRow(item));
    summary = site ? showCurrentPost(site, items, currentId, player, downloadCandidates) :
      items.length ? `发现 ${items.length} 条资源` :
      videoUrl ? "未发现可直接保存的视频。可使用下方的 YouTube 解析入口。" :
        supported ? "播放网页中的视频后，再点重新扫描。" : "请在普通 HTTP 或 HTTPS 网页上使用。";
    seriesEntry.hidden = site !== "douyin" || !series;
    showStatus(saveCurrent && site === "douyin" && !currentId && openPostUrl
      ? "还没找到这个作品的完整视频，可以打开独立作品页再试。" : summary);
    if (saveCurrent && site && currentId) currentList.querySelector(".save")?.click();
  } catch (error) {
    showStatus(error.message, true);
  } finally {
    scan.disabled = false;
    resolveCurrent.disabled = false;
  }
}

youtube.addEventListener("click", async () => {
  if (!videoUrl) return;
  try {
    const page = new URL(chrome.runtime.getURL("youtube.html"));
    page.searchParams.set("video", new URL(videoUrl).searchParams.get("v"));
    page.searchParams.set("start", "1");
    await chrome.tabs.create({ url: page.href });
  } catch (error) {
    showStatus(error.message, true);
  }
});
scan.addEventListener("click", () => void refresh());
resolveCurrent.addEventListener("click", () => void refresh(true));
openPost.addEventListener("click", () => {
  if (openPostUrl) void chrome.tabs.create({ url: openPostUrl });
});
downloadSeries.addEventListener("click", async () => {
  if (!sourceTab || seriesEntry.hidden) return;
  downloadSeries.disabled = true;
  try {
    const page = new URL(chrome.runtime.getURL("douyin-series.html"));
    page.searchParams.set("tab", String(sourceTab.id));
    if (seriesStartPostId) page.searchParams.set("post", seriesStartPostId);
    await chrome.tabs.create({ url: page.href });
  } catch (error) {
    showStatus(`无法打开系列下载。 ${error.message}`, true);
  } finally {
    downloadSeries.disabled = false;
  }
});
downloadTikTokAccount.addEventListener("click", async () => {
  if (!Number.isSafeInteger(sourceTab?.id) || !tiktokAccount) return;
  downloadTikTokAccount.disabled = true;
  try {
    const page = new URL(chrome.runtime.getURL("tiktok-batch.html"));
    page.searchParams.set("tab", String(sourceTab.id));
    page.searchParams.set("profile", tiktokAccount.origin + "/@" + tiktokAccount.handle);
    await chrome.tabs.create({ url: page.href });
  } catch (error) {
    showStatus(`无法打开账号批量下载。 ${error.message}`, true);
  } finally {
    downloadTikTokAccount.disabled = false;
  }
});
void refresh();
