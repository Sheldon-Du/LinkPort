import { loadSeriesDirectory, rememberSeriesDirectory, saveSeriesFile } from "./douyin-series-storage.js";
import { collectTikTokProfile, parseTikTokProfile } from "./tiktok-profile.js";
import { createTikTokPostReader } from "./tiktok-post-tab.js";
import { runTikTokBatch, TikTokBatchLimit } from "./tiktok-batch-run.js";

const params = new URL(location.href).searchParams;
const tabId = Number(params.get("tab"));
const profile = parseTikTokProfile(params.get("profile"));
const account = document.querySelector("#batch-account");
const folderName = document.querySelector("#batch-directory");
const status = document.querySelector("#status");
const progress = document.querySelector("#batch-progress");
const counts = document.querySelector("#batch-counts");
const results = document.querySelector("#batch-results");
const chooseDirectory = document.querySelector("#choose-batch-directory");
const stop = document.querySelector("#stop-batch");
const showSource = document.querySelector("#show-source");
const controller = new AbortController();
const { signal } = controller;
const startedKey = "tiktok-batch-started";
let rememberedDirectory;
let postReader;
let currentCounts = { processed: 0, saved: 0, skipped: 0 };

const stopReasons = {
  canceled: "下载已停止。",
  login: "TikTok 要求登录，下载已停止。",
  verification: "TikTok 要求验证，下载已停止。",
  access: "TikTok 限制了访问，下载已停止。",
  redirect: "TikTok 跳转到了其他页面，下载已停止。",
  "rate-limit": "TikTok 暂时限制了请求频率，下载已停止。",
  navigated: "TikTok 标签页已切换，下载已停止。",
  "detail-tab-closed": "作品标签页已关闭，下载已停止。",
  source: "无法访问 TikTok 标签页，下载已停止。",
  "repeated-page-errors": "连续三条作品未能读到有效信息，已停止本批。"
};

const skipReasons = {
  "invalid-post": "作品地址不正确",
  "missing-post": "作品已不可见",
  "missing-detail": "未读到作品数据",
  "post-mismatch": "页面作品与列表不匹配",
  "author-missing": "作品页面没有作者信息",
  "author-mismatch": "作品作者与账号不匹配",
  "photo-post": "这是一条图片作品",
  "download-disabled": "作者关闭了下载",
  "no-download-address": "TikTok 未提供下载地址",
  "invalid-download-address": "下载地址无法验证",
  "invalid-media": "下载地址未返回可保存的 MP4",
  "unexpected-response": "作品页返回了异常内容",
  "response-too-large": "作品页数据超出读取范围",
  timeout: "作品页加载超时",
  "read-timeout": "作品页加载超时",
  "network-error": "读取作品页时连接失败"
};

function showStatus(message, error = false) {
  status.textContent = message;
  status.classList.toggle("error", error);
}

function outcomeSummary(state) {
  return `已保存 ${state.saved} 条，跳过 ${state.skipped} 条。`;
}

function updateCounts(state) {
  currentCounts = state;
  progress.hidden = counts.hidden = false;
  progress.max = Math.max(1, state.total);
  progress.value = state.processed;
  counts.textContent = `已处理 ${state.processed} / ${state.total} 条 · 已保存 ${state.saved} 条 · 跳过 ${state.skipped} 条`;
}

function recordResult(post, filename, state, reason) {
  const row = document.createElement("li");
  row.textContent = filename || `已跳过（${skipReasons[reason] || reason || "作品未提供可下载文件"}） · ${post.title || `作品 ${post.id}`}`;
  results.append(row);
  updateCounts(state);
}

async function readSource(func, args) {
  signal.throwIfAborted();
  const [frame] = await chrome.scripting.executeScript({ target: { tabId }, func, args });
  signal.throwIfAborted();
  return frame?.result;
}

function waitBetweenPosts() {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, 700);
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener("abort", abort, { once: true });
  });
}

async function downloadAccount(directory) {
  let scan;
  try {
    scan = await readSource(collectTikTokProfile, [profile.handle, TikTokBatchLimit]);
  } catch {
    signal.throwIfAborted();
    showStatus(stopReasons.source, true);
    return;
  }
  if (["verification", "navigated"].includes(scan?.stop)) {
    showStatus(stopReasons[scan.stop], true);
    return;
  }
  if (!Array.isArray(scan?.posts) || !scan.posts.length) {
    showStatus(scan?.stop === "login" ? stopReasons.login : "未找到此账号可处理的公开视频。");
    return;
  }

  const reader = createTikTokPostReader({ signal });
  postReader = reader;
  let finished;
  try {
    finished = await runTikTokBatch(scan.posts, {
      signal,
      resolve: post => reader.read(post, profile.handle),
      save: (job, index, total) => {
        showStatus(`正在保存第 ${index} / ${total} 条作品…`);
        return saveSeriesFile(directory, { url: job.url, extension: "mp4" }, job.filename.slice(0, -4), { signal, platform: "TikTok" });
      },
      wait: waitBetweenPosts,
      onPost: state => {
        showStatus(`正在打开第 ${state.processed + 1} / ${state.total} 条作品…`);
        updateCounts(state);
      },
      onResult: recordResult
    });
  } finally {
    await reader.close().catch(() => {});
    postReader = null;
  }

  if (finished.stop) {
    showStatus(`${stopReasons[finished.stop] || stopReasons.access} ${outcomeSummary(finished)}`, finished.stop !== "canceled");
  } else {
    const summary = `本次处理完成。${outcomeSummary(finished)}`;
    showStatus(scan.stop === "login" ? `${summary} TikTok 提示登录，已停止继续翻页。` : summary, finished.saved === 0);
  }
}

function offerDirectory() {
  chooseDirectory.hidden = false;
  chooseDirectory.textContent = rememberedDirectory ? "授权文件夹并开始" : "选择文件夹并开始";
}

async function start(directory) {
  chooseDirectory.hidden = true;
  folderName.hidden = false;
  folderName.textContent = `保存到「${directory.name}」`;
  stop.disabled = false;
  showStatus("正在扫描账号作品…");
  try {
    await navigator.locks.request(`tiktok-batch:${profile.handle.toLowerCase()}`, { ifAvailable: true }, async lock => {
      if (!lock) throw new Error("此账号已有一个下载任务。");
      sessionStorage.setItem(startedKey, "1");
      await downloadAccount(directory);
    });
  } catch (error) {
    if (signal.aborted) showStatus(`${stopReasons.canceled} ${outcomeSummary(currentCounts)}`);
    else if (error.name === "NotAllowedError" || error.name === "NotFoundError") {
      showStatus(`无法写入此文件夹。${outcomeSummary(currentCounts)}`, true);
      if (!currentCounts.saved) {
        sessionStorage.removeItem(startedKey);
        rememberedDirectory = null;
        folderName.hidden = true;
        offerDirectory();
      }
    } else showStatus(`下载已停止。${outcomeSummary(currentCounts)} ${error.message}`, true);
  } finally {
    stop.disabled = true;
  }
}

stop.addEventListener("click", () => {
  stop.disabled = true;
  showStatus("正在停止下载…");
  controller.abort();
});
window.addEventListener("pagehide", () => {
  controller.abort();
  void postReader?.close().catch(() => {});
}, { once: true });
showSource.addEventListener("click", () => {
  void chrome.tabs.update(tabId, { active: true }).catch(() => showStatus("原来的 TikTok 标签页已关闭。", true));
});

chooseDirectory.addEventListener("click", async () => {
  chooseDirectory.disabled = true;
  try {
    let directory = rememberedDirectory;
    if (directory) {
      if (await directory.requestPermission({ mode: "readwrite" }) !== "granted") {
        rememberedDirectory = null;
        offerDirectory();
        showStatus("未取得之前的文件夹权限。可以选择另一个保存文件夹。");
        return;
      }
    } else {
      directory = await window.showDirectoryPicker({ id: "tiktok-batch", startIn: "downloads", mode: "readwrite" });
      await rememberSeriesDirectory(directory).catch(() => {});
    }
    results.replaceChildren();
    progress.hidden = counts.hidden = true;
    currentCounts = { processed: 0, saved: 0, skipped: 0 };
    await start(directory);
  } catch (error) {
    if (error.name === "AbortError") showStatus("选好保存文件夹后会自动开始下载。");
    else showStatus(`无法选择保存文件夹。 ${error.message}`, true);
  } finally {
    chooseDirectory.disabled = false;
  }
});

if (!profile || !Number.isSafeInteger(tabId) || tabId <= 0) {
  showSource.disabled = true;
  showStatus("请在 TikTok 账号主页打开视频提取扩展。", true);
} else {
  account.textContent = `@${profile.handle} · 每批最多 ${TikTokBatchLimit} 条`;
  if (sessionStorage.getItem(startedKey)) {
    showStatus("此进度页已有任务记录。请回到账号主页重新开始。");
  } else {
    rememberedDirectory = await loadSeriesDirectory().catch(() => null);
    const permission = await rememberedDirectory?.queryPermission({ mode: "readwrite" }).catch(() => "");
    if (permission === "granted") await start(rememberedDirectory);
    else if (typeof window.showDirectoryPicker === "function") {
      showStatus(rememberedDirectory ? `请授权之前选好的「${rememberedDirectory.name}」文件夹。` : "选择一次保存文件夹，之后会自动保存每条作品。");
      offerDirectory();
    } else showStatus("当前浏览器无法选择保存文件夹。请用桌面版 Chrome 或 Edge。", true);
  }
}
