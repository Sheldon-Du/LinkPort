import { captureResponse, classify, downloadFile, filenameFromTitle, webUrl } from "./media.js";
import { findDouyinMedia, isDouyinPage, scanDouyinPlayer } from "./douyin.js";
import { inspectDouyinSeries } from "./douyin-series-page.js";
import { findTikTokMedia, isTikTokPage, scanTikTokPost } from "./tiktok.js";
import { handleYoutubeMessage } from "./youtube-background.js";
import { downloadFromContext, downloadMenuId } from "./context-download.js";
import { rememberStatus, sendPrompt } from "./linkport/background.js";

const queue = new Map();
const retentionMs = 30 * 60 * 1000;
const maxItems = 24;

function inTab(tabId, operation) {
  const key = `media:${tabId}`;
  const task = (queue.get(tabId) || Promise.resolve()).catch(() => {}).then(() => operation(key));
  queue.set(tabId, task);
  void task.finally(() => {
    if (queue.get(tabId) === task) queue.delete(tabId);
  }).catch(() => {});
  return task;
}

function logError(error) {
  console.error("网页视频提取器", error.message);
}

function registerDownloadMenu() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: downloadMenuId,
      title: "下载链接或网页视频",
      contexts: ["page", "frame", "video", "audio", "image", "link", "selection"],
      documentUrlPatterns: ["http://*/*", "https://*/*"]
    }, () => {
      if (chrome.runtime.lastError) logError(chrome.runtime.lastError);
    });
  });
}
chrome.runtime.onInstalled.addListener(registerDownloadMenu);
chrome.runtime.onStartup.addListener(registerDownloadMenu);

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== downloadMenuId) return;
  const text = info.selectionText?.trim();
  const selected = text && /^(?:https?:\/\/|ftp:\/\/|magnet:\?)/iu.test(text) && !/\s/u.test(text) ? text : "";
  const url = selected || (info.mediaType !== "video" && (info.srcUrl || info.linkUrl));
  const referer = info.frameUrl || info.pageUrl;
  const send = entry => sendPrompt({ ...entry, referer });
  const showResult = async result => {
    await rememberStatus(result.message, result.ok && !result.needsAttention);
    if (result.ok && !result.needsAttention) return;
    const panel = new URL(chrome.runtime.getURL("linkport/popup.html"));
    if (tab?.id) panel.searchParams.set("source", tab.id);
    await chrome.tabs.create({ url: panel.href });
  };
  const operation = url ? send({ url }).then(showResult) : downloadFromContext(info, tab, listItems,
    async (file, { title } = {}) => {
      const filename = title ? filenameFromTitle(title, file.extension) : file.name;
      const result = await send({ url: file.url, filename });
      if (result.ok) await showResult(result);
      else await downloadFile(file, { title });
    });
  void operation.catch(error => {
    if (!/cancel/i.test(error.message)) logError(error);
  });
});

async function readState(key) {
  const result = await chrome.storage.session.get(key);
  const state = result[key] || { since: 0, items: [] };
  state.items = state.items.filter(item => item.seen >= Date.now() - retentionMs);
  return state;
}

async function saveState(tabId, key, state) {
  await chrome.storage.session.set({ [key]: state });
  const text = state.items.length ? String(state.items.length) : "";
  await chrome.action.setBadgeText({ tabId, text }).catch(() => {});
}

function record(state, candidate) {
  const previous = state.items.find(item => item.url === candidate.url);
  let item = { ...candidate, id: previous?.id || crypto.randomUUID() };
  if (previous) {
    if (previous.source === "network" && candidate.source === "player") {
      item = {
        ...previous, seen: candidate.seen,
        width: candidate.width || previous.width, height: candidate.height || previous.height
      };
    }
    item.bytes ||= previous.bytes;
    item.width ||= previous.width;
    item.height ||= previous.height;
  }
  state.items = [item, ...state.items.filter(entry => entry.url !== item.url)].slice(0, maxItems);
}

chrome.webRequest.onHeadersReceived.addListener(details => {
  const candidate = captureResponse(details);
  if (!candidate) return;
  void inTab(details.tabId, async key => {
    const state = await readState(key);
    if (candidate.seen < state.since) return;
    record(state, candidate);
    await saveState(details.tabId, key, state);
  }).catch(logError);
}, { urls: ["http://*/*", "https://*/*"] }, ["responseHeaders"]);

chrome.webNavigation.onCommitted.addListener(details => {
  if (details.frameId !== 0) return;
  void inTab(details.tabId, async key => {
    const state = await readState(key);
    const url = webUrl(details.url)?.href;
    state.items = state.items.filter(item => item.mainFrame && item.url === url &&
      item.seen >= details.timeStamp - 15000);
    state.since = details.timeStamp;
    state.documentId = details.documentId;
    await saveState(details.tabId, key, state);
  }).catch(logError);
});

chrome.tabs.onRemoved.addListener(tabId => {
  void inTab(tabId, key => chrome.storage.session.remove(key)).catch(logError);
});

function scanPlayers() {
  const results = [];
  for (const video of document.querySelectorAll("video")) {
    const size = { width: video.videoWidth, height: video.videoHeight };
    const current = video.currentSrc || video.src;
    const candidates = [{ url: current, primary: true, ...size }];
    for (const source of video.querySelectorAll("source[src]")) {
      candidates.push({
        url: source.src, mime: source.type,
        ...(source.src === video.currentSrc ? size : {})
      });
    }
    results.push(...candidates);
    if (results.length >= 24) break;
  }
  return results.slice(0, 24);
}

async function scanSeries(tabId, options) {
  const tab = await chrome.tabs.get(tabId);
  if (!isDouyinPage(tab.url)) return { status: "changed" };
  return (await chrome.scripting.executeScript({
    target: { tabId }, func: inspectDouyinSeries, world: "MAIN", args: [options]
  }).catch(() => []))[0]?.result ?? { status: "waiting" };
}

async function listItems(tabId, resolveDetail = false, includeSeries = false, includeAlternates = false) {
  const tab = await chrome.tabs.get(tabId);
  if (!webUrl(tab.url)) return { title: tab.title, items: [], supported: false };
  const target = { tabId, frameId: 0 };
  const documentId = (await chrome.webNavigation.getFrame(target).catch(() => null))?.documentId;
  const scannedAt = Date.now();
  const site = isDouyinPage(tab.url) ? "douyin" : isTikTokPage(tab.url) ? "tiktok" : "";
  const scan = site === "douyin" ? {
    target: { tabId }, func: scanDouyinPlayer, world: "MAIN", args: [resolveDetail]
  } : site === "tiktok" ? {
    target: { tabId }, func: scanTikTokPost
  } : {
    target: { tabId, allFrames: true }, func: scanPlayers
  };
  const [frames, collection] = await Promise.all([
    chrome.scripting.executeScript(scan).catch(() => []),
    site === "douyin" && includeSeries ? scanSeries(tabId, { action: "inspect", reveal: false }) : null
  ]);

  return inTab(tabId, async key => {
    const state = await readState(key);
    if ((state.documentId && documentId && state.documentId !== documentId) || state.since > scannedAt) {
      return { title: tab.title, pageUrl: tab.url, items: [], site, supported: true };
    }
    let updated = false;
    if (site) {
      const player = frames[0]?.result;
      const direct = site === "douyin" && player && classify(player.src, { mime: player.mime, fromPlayer: true });
      if (direct) {
        record(state, {
          ...direct, source: "player", width: player.width, height: player.height, seen: scannedAt
        });
        await saveState(tabId, key, state);
      }
      const { current, items, downloadCandidates } = site === "douyin" ? findDouyinMedia(player, state.items, includeAlternates) :
        findTikTokMedia(player, state.items);
      const seriesAvailable = collection?.available === true || collection?.status === "available" ||
        Boolean(collection?.seriesId && ["ready", "end", "waiting"].includes(collection.status));
      return {
        title: tab.title, pageUrl: tab.url, supported: true, site,
        series: seriesAvailable ? { postId: collection?.current?.postId || player?.postId } : null,
        items, downloadCandidates,
        currentId: current?.id,
        player: player && {
          title: player.title, thumbnail: player.thumbnail, duration: player.duration, postId: player.postId, src: player.src,
          width: player.width, height: player.height, downloadUnavailable: player.downloadUnavailable
        }
      };
    }
    const playerUrls = new Set();
    for (const frame of frames) {
      for (const entry of frame.result || []) {
        if (entry.primary) playerUrls.add(webUrl(entry.url)?.href || "");
        const item = classify(entry.url, { mime: entry.mime, fromPlayer: true });
        if (!item) continue;
        record(state, {
          ...item, source: "player", width: entry.width, height: entry.height, seen: scannedAt
        });
        updated = true;
      }
    }
    if (updated) await saveState(tabId, key, state);
    else await chrome.action.setBadgeText({ tabId, text: state.items.length ? String(state.items.length) : "" }).catch(() => {});
    return { title: tab.title, pageUrl: tab.url, items: state.items, supported: true, playerUrls: [...playerUrls] };
  });
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(""))) return false;
  if (message?.type === "linkport-save" &&
      sender.url.split("?")[0] === chrome.runtime.getURL("popup.html")) {
    void sendPrompt(message.job || {}).then(reply, () => reply({ ok: false, message: "无法连接 LinkPort。" }));
    return true;
  }
  let task;
  if (["youtube-state", "youtube-wait", "youtube-resolve", "youtube-download"].includes(message?.type)) {
    task = handleYoutubeMessage(message);
  } else if (!Number.isInteger(message?.tabId) || message.tabId < 0) {
    return false;
  } else if (message.type === "list") {
    const popup = sender.url.split("?")[0] === chrome.runtime.getURL("popup.html");
    task = listItems(message.tabId, message.resolveDetail === true, popup,
      popup || sender.url.split("?")[0] === chrome.runtime.getURL("douyin-series.html"));
  } else if (message.type === "douyin-series-step" &&
      sender.url.split("?")[0] === chrome.runtime.getURL("douyin-series.html")) {
    task = scanSeries(message.tabId, message.options ?? {});
  } else if (message.type === "hls-item") {
    task = inTab(message.tabId, async key => {
      const { items } = await readState(key);
      const item = items.find(row => row.kind === "hls" && row.id === message.id);
      if (!item) throw new Error("这条 HLS 记录已失效。请回到视频页面重新扫描。");
      return item;
    });
  } else {
    return false;
  }
  void task.then(data => reply({ data }), error => reply({ error: error.message }));
  return true;
});
