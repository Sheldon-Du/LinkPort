import { scanDouyinPlayer } from "./douyin-player.js";
import { isDouyinPage, verifiedDouyinVideo } from "./douyin-video.js";
import { parseTikTokProfile } from "./tiktok-profile.js";

const auto = document.querySelector("#auto");
const scan = document.querySelector("#scan");
const send = document.querySelector("#send");
const links = document.querySelector("#links");
const connection = document.querySelector("#connection");
const status = document.querySelector("#status");
const tiktokActions = document.querySelector("#tiktok-actions");
const tiktokBatch = document.querySelector("#tiktok-batch");
const original = new URLSearchParams(location.search).get("source");
async function sourceTab() {
  if (original && /^\d+$/u.test(original)) return chrome.tabs.get(Number(original));
  return (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
}

export function readPageLinks() {
  if (/(?:^|\.)douyin\.com$/iu.test(location.hostname)) return { douyin: location.href };
  const results = [];
  const seen = new Set();
  const file = /\.(?:pdf|zip|7z|rar|tar|gz|msi|exe|dmg|iso|torrent|mp4|webm|mkv|mp3|m4a|wav|flac|srt|docx?|xlsx?|pptx?|csv|epub)$/iu;
  for (const anchor of document.querySelectorAll("a[href], area[href]")) {
    try {
      const href = anchor.getAttribute("href").trim();
      if (!href || href.startsWith("#")) continue;
      const url = new URL(href, document.baseURI);
      url.hash = "";
      if (url.username || url.password || seen.has(url.href)) continue;
      const rawName = url.pathname.split("/").at(-1);
      let leaf = rawName;
      try { leaf = decodeURIComponent(rawName); } catch { /* Keep the encoded display name. */ }
      if (url.protocol !== "magnet:" &&
        (!["http:", "https:", "ftp:"].includes(url.protocol) ||
          (!anchor.hasAttribute("download") && !file.test(leaf)))) continue;
      seen.add(url.href);
      const filename = anchor.getAttribute("download") || "";
      const name = (anchor.innerText || anchor.getAttribute("aria-label") || "").trim().slice(0, 150) ||
        filename || (url.protocol === "magnet:" ? "磁力链接" : leaf);
      results.push({ url: url.href, name, filename, referer: location.href });
      if (results.length === 100) break;
    } catch {
      continue;
    }
  }
  return results;
}

function render(rows, currentVideo = false) {
  links.replaceChildren();
  for (const entry of rows) {
    const row = document.createElement("li");
    const label = document.createElement("label");
    const check = document.createElement("input");
    check.type = "checkbox";
    check.checked = currentVideo;
    const title = document.createElement("span");
    title.textContent = entry.name;
    title.title = entry.name;
    label.append(check, title);
    row.append(label);
    links.append(row);
  }
  send.hidden = !rows.length;
  send.textContent = currentVideo ? "发送到 LinkPort" : "发送所选";
  send.onclick = async () => {
    const jobs = rows.filter((_, index) => links.children[index].querySelector("input").checked);
    if (!jobs.length) {
      status.textContent = "请勾选需要发送的链接。";
      return;
    }
    send.disabled = true;
    try {
      const result = await chrome.runtime.sendMessage({ type: "enqueueMany", jobs });
      status.textContent = result.ok ?
        (currentVideo ? "当前视频已发送。" : "已发送 " + result.queued + " 条任务。") + (result.message || "") :
        result.message;
    } catch {
      status.textContent = "发送失败。请确认浏览器伴侣已连接。";
    } finally {
      send.disabled = false;
    }
  };
}

auto.addEventListener("change", () => {
  void chrome.storage.local.set({ autoTakeover: auto.checked });
});

scan.addEventListener("click", async () => {
  scan.disabled = true;
  render([]);
  try {
    const tab = await sourceTab();
    if (!tab || !tab.id) throw new Error("missing active tab");
    let referer = isDouyinPage(tab.url) ? tab.url : "";
    let rows = [];
    if (!referer) {
      const [frame] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: readPageLinks });
      const result = frame?.result;
      if (isDouyinPage(result?.douyin)) referer = result.douyin;
      else if (Array.isArray(result)) rows = result;
    }
    if (referer) {
      scan.textContent = "识别当前抖音视频";
      status.textContent = "正在识别当前播放器并校验视频…";
      const [frame] = await chrome.scripting.executeScript({
        target: { tabId: tab.id }, world: "MAIN", func: scanDouyinPlayer, args: [true]
      });
      const result = await verifiedDouyinVideo(frame?.result, referer);
      if (result.status === "ready") {
        render([result.job], true);
        status.textContent = "已识别当前视频，含画面和声音。";
      } else {
        status.textContent = {
          "no-video": "未找到正在显示的抖音视频。请打开视频并播放后重试。",
          "no-direct-file": "当前播放器未提供可下载的完整 MP4。",
          "html": "视频地址返回了网页，未添加下载任务。",
          "partial": "仅找到单独的画面或声音，未添加下载任务。",
          "unverified": "无法验证当前视频的完整 MP4。刷新视频后可重试。"
        }[result.status];
      }
      return;
    }
    render(rows);
    status.textContent = rows.length ? `找到 ${rows.length} 条链接。` : "此页没有常见文件链接。";
  } catch {
    status.textContent = "无法读取当前页面。";
  } finally {
    scan.disabled = false;
  }
});

try {
  const tab = await sourceTab();
  if (isDouyinPage(tab?.url)) scan.textContent = "识别当前抖音视频";
  const profile = parseTikTokProfile(tab?.url);
  if (profile && Number.isSafeInteger(tab.id)) {
    tiktokActions.hidden = false;
    tiktokBatch.onclick = async () => {
      tiktokBatch.disabled = true;
      const page = new URL(chrome.runtime.getURL("linkport/tiktok-batch.html"));
      page.searchParams.set("tab", tab.id);
      page.searchParams.set("profile", profile.origin + "/@" + profile.handle);
      try {
        await chrome.tabs.create({ url: page.href, active: false });
        status.textContent = "正在扫描账号作品，随后会打开进度页。";
      } catch {
        status.textContent = "无法打开批量下载进度页。";
        tiktokBatch.disabled = false;
      }
    };
  }
  const saved = await chrome.storage.local.get({ autoTakeover: true, lastResult: null });
  auto.checked = Boolean(saved.autoTakeover);
  status.textContent = saved.lastResult?.message || "";
  const result = await chrome.runtime.sendMessage({ type: "check" });
  connection.textContent = !result.ok ? "请在 LinkPort 打开「浏览器接入」" :
    result.savePrompt === true ? "浏览器伴侣已连接" : "请升级 LinkPort 桌面端并重新注册浏览器接入";
  auto.disabled = !result.ok || result.savePrompt !== true;
  if (profile) {
    tiktokBatch.disabled = result.tiktokBatch !== true;
    if (result.ok && tiktokBatch.disabled) tiktokBatch.title = "请升级 LinkPort 及本机浏览器连接。";
  }
} catch {
  connection.textContent = "未能连接桌面端";
}
