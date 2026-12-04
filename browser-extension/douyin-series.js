import { findCompleteDouyinDownload } from "./douyin-download.js";
import { loadSeriesDirectory, rememberSeriesDirectory, saveSeriesFile } from "./douyin-series-storage.js";

const params = new URL(location.href).searchParams;
const tabId = Number(params.get("tab"));
const startingPostId = params.get("post");
const title = document.querySelector("#series-name");
const folderName = document.querySelector("#series-directory");
const status = document.querySelector("#status");
const completed = document.querySelector("#completed");
const chooseDirectory = document.querySelector("#choose-series-directory");
const stop = document.querySelector("#stop-series");
const showSource = document.querySelector("#show-source");
const stopSignal = new AbortController();
const { signal } = stopSignal;
const nextDelay = 10_000;
let rememberedDirectory;

function showStatus(message, error = false) {
  status.textContent = message;
  status.classList.toggle("error", error);
}

function wait(ms) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener("abort", abort, { once: true });
  });
}

async function request(type, options) {
  signal.throwIfAborted();
  const reply = await chrome.runtime.sendMessage({ type, tabId, ...options });
  signal.throwIfAborted();
  if (!reply?.data) throw new Error(reply?.error || "无法读取原来的抖音页面。");
  return reply.data;
}

function checkPage(options) {
  return request("douyin-series-step", { options });
}

function cleanTitle(value) {
  return String(value || "").replace(/\s+/gu, " ").trim();
}

function sameEpisode(current, expected) {
  if (!current || !expected) return false;
  if (expected.index && current.index !== expected.index) return false;
  return expected.postId ? current.postId === expected.postId :
    Boolean(expected.title && cleanTitle(current.title) === cleanTitle(expected.title));
}

async function waitForEpisode(seriesId, expected, previous) {
  const deadline = Date.now() + 18_000;
  let revealed = false;
  while (Date.now() < deadline) {
    const page = await checkPage({ action: "inspect", reveal: !revealed, pause: true,
      expectedSeriesId: seriesId, expectedPostId: expected?.postId, expectedIndex: expected?.index });
    revealed ||= page.revealAttempted === true;
    if (page.status === "ready" || page.status === "end") {
      if (seriesId && page.seriesId !== seriesId) throw new Error("已离开原来的合集。");
      if (page.current?.postId && Number.isSafeInteger(page.current.index) && page.current.index > 0 &&
        (!expected || sameEpisode(page.current, expected))) return page;
      if (!previous || !sameEpisode(page.current, previous)) throw new Error("当前打开的不是预期的一集。");
    } else if (page.status === "changed" && !previous) {
      throw new Error("抖音页面已切换，或当前作品已不是原来的一集。");
    } else if (page.status === "unavailable" && !previous) {
      throw new Error("未找到当前作品的合集列表。请在抖音侧栏打开「合集」。");
    }
    await wait(550);
  }
  throw new Error("未能确认合集中的目标作品。");
}

async function currentFile(seriesId, current, tried) {
  const deadline = Date.now() + 24_000;
  let sawHtml = false;
  for (let attempt = 0; attempt < 9 && Date.now() < deadline; attempt++) {
    const result = await request("list", { resolveDetail: attempt === 3 });
    const id = result.player?.postId;
    if (id && id !== current.postId) throw new Error("抖音页面已切换到其他作品。");
    if (id === current.postId) {
      const candidates = result.downloadCandidates || [];
      if (candidates.some(item => !tried.has(item.url))) {
        showStatus(`正在核对第 ${current.index} 集的下载地址…`);
        const check = await findCompleteDouyinDownload(candidates, { signal, deadline, tried });
        sawHtml ||= check.sawHtml;
        if (check.file) {
          const page = await checkPage({ action: "inspect", expectedSeriesId: seriesId,
            expectedPostId: current.postId, expectedIndex: current.index, pause: true });
          if (!["ready", "end"].includes(page.status) || !sameEpisode(page.current, current)) {
            throw new Error("保存前发现作品已切换或合集列表已关闭。");
          }
          return { file: check.file, title: cleanTitle(current.title) || cleanTitle(result.player.title) };
        }
      }
    }
    await wait(650);
  }
  if (sawHtml) throw new Error(`第 ${current.index} 集的地址返回了网页，未找到可保存的完整 MP4。`);
  if (tried.size) throw new Error(`未能确认第 ${current.index} 集有同时包含画面和声音的完整 MP4。`);
  throw new Error("没有找到本集的下载地址。");
}

async function saveEpisode(directory, seriesId, current) {
  const tried = new Set();
  let failure;
  for (let attempt = 0; attempt < 4; attempt++) {
    const { file, title: episodeTitle } = await currentFile(seriesId, current, tried);
    const description = episodeTitle.replace(/^第\s*\d+\s*集\s*[：:|｜—-]?\s*/u, "").trim();
    const filename = `${String(current.index).padStart(2, "0")} - ${description || current.postId}`;
    showStatus(`正在下载第 ${current.index} 集…`);
    signal.throwIfAborted();
    try {
      return await saveSeriesFile(directory, file, filename, { signal });
    } catch (error) {
      if (error.code !== "UNUSABLE_MEDIA_RESPONSE") throw error;
      failure = error;
    }
  }
  throw failure;
}

async function run(directory) {
  let page = await waitForEpisode(null, startingPostId ? { postId: startingPostId } : null);
  const seriesId = page.seriesId;
  if (!seriesId) throw new Error("无法确认当前合集的身份。");
  title.textContent = page.title || "抖音合集";
  const visited = new Set();

  while (true) {
    const { current } = page;
    if (visited.has(current.postId)) throw new Error("检测到重复作品，已暂停。");
    showStatus(`正在解析第 ${current.index} 集…`);
    const savedName = await saveEpisode(directory, seriesId, current);
    visited.add(current.postId);
    const row = document.createElement("li");
    row.textContent = savedName;
    completed.append(row);

    if (page.status === "end") {
      showStatus(`下载完成，共保存 ${completed.childElementCount} 集。`);
      return;
    }
    const next = page.next;
    if (!next || next.index !== current.index + 1 || (next.postId && visited.has(next.postId))) {
      throw new Error("无法安全确认下一集。");
    }
    showStatus(`第 ${current.index} 集下载完成，10 秒后打开下一集…`);
    await wait(nextDelay);
    const step = await checkPage({ action: "next", expectedSeriesId: seriesId,
      expectedPostId: current.postId, expectedIndex: current.index,
      expectedNextPostId: next.postId, expectedNextIndex: next.index, expectedNextTitle: next.title });
    if (!["clicked", "waiting"].includes(step.status)) throw new Error("合集或当前作品已变化，无法点击下一集。");
    showStatus(`正在打开第 ${next.index} 集…`);
    page = await waitForEpisode(seriesId, next, current);
  }
}

function offerDirectory() {
  chooseDirectory.hidden = false;
  chooseDirectory.textContent = rememberedDirectory ? "授权文件夹并开始" : "选择文件夹并开始";
}

stop.addEventListener("click", () => {
  stop.disabled = true;
  stopSignal.abort();
});
showSource.addEventListener("click", () => {
  void chrome.tabs.update(tabId, { active: true }).catch(() => showStatus("原来的抖音标签页已关闭。", true));
});

async function start(directory) {
  chooseDirectory.hidden = true;
  folderName.hidden = false;
  folderName.textContent = `保存到「${directory.name}」`;
  stop.disabled = false;
  showStatus("正在检查当前作品和合集…");
  try {
    await navigator.locks.request(`douyin-series:${tabId}`, { ifAvailable: true }, async lock => {
      if (!lock) throw new Error("此抖音标签页已有合集下载任务。");
      sessionStorage.setItem("series-started", "1");
      await run(directory);
    });
  } catch (error) {
    if (signal.aborted) showStatus(`已停止，已保存 ${completed.childElementCount} 集。`);
    else if (error.name === "NotAllowedError" || error.name === "NotFoundError") {
      showStatus("无法写入这个文件夹。请选择一个可写入的文件夹。", true);
      if (!completed.childElementCount) {
        sessionStorage.removeItem("series-started");
        rememberedDirectory = null;
        folderName.hidden = true;
        offerDirectory();
      }
    } else showStatus(`已停止。 ${error.message}`, true);
  } finally {
    stop.disabled = true;
  }
}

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
      directory = await window.showDirectoryPicker({ id: "douyin-series", startIn: "downloads", mode: "readwrite" });
      await rememberSeriesDirectory(directory).catch(() => {});
    }
    await start(directory);
  } catch (error) {
    if (error.name === "AbortError") showStatus("请选择保存文件夹，选好后会自动开始下载。");
    else showStatus(`无法选择保存文件夹。 ${error.message}`, true);
  } finally {
    chooseDirectory.disabled = false;
  }
});

if (!params.has("tab") || !Number.isInteger(tabId) || tabId < 0) {
  showStatus("找不到抖音标签页。", true);
} else if (sessionStorage.getItem("series-started")) {
  showStatus("这次下载任务已结束。请从抖音合集重新开始。", true);
} else {
  rememberedDirectory = await loadSeriesDirectory().catch(() => null);
  const permission = await rememberedDirectory?.queryPermission({ mode: "readwrite" }).catch(() => "");
  if (permission === "granted") {
    await start(rememberedDirectory);
  } else if (typeof window.showDirectoryPicker === "function") {
    showStatus(rememberedDirectory
      ? `请授权之前选好的「${rememberedDirectory.name}」文件夹。`
      : "请选择一次保存文件夹，之后会自动命名并保存每一集。");
    offerDirectory();
  } else {
    showStatus("当前浏览器无法选择保存文件夹。请用桌面版 Chrome 或 Edge。", true);
  }
}
