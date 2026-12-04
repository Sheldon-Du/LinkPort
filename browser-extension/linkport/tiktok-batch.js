import { collectTikTokProfile, parseTikTokProfile } from "./tiktok-profile.js";
import { resolveTikTokDownload } from "./tiktok-download.js";
import { runTikTokBatch, TikTokLimit } from "./tiktok-batch-run.js";

const bridge = "com.linkport.bridge";
const query = new URLSearchParams(location.search);
const sourceTab = Number(query.get("tab"));
const profile = parseTikTokProfile(query.get("profile"));
const status = document.querySelector("#status");
const account = document.querySelector("#account");
const counts = document.querySelector("#counts");
const progress = document.querySelector("#progress");
const activity = document.querySelector("#activity");
const stop = document.querySelector("#stop");
let stopped = false;

const reasons = {
  canceled: "已停止后续任务。",
  login: "TikTok 要求登录，已停止继续处理。",
  verification: "TikTok 要求验证，已停止继续处理。",
  access: "TikTok 限制了访问，已停止继续处理。",
  redirect: "TikTok 重定向了作品页，已停止继续处理。",
  "rate-limit": "TikTok 暂时限制了请求频率，已停止继续处理。",
  source: "无法访问原账号页。请保持原标签页打开。",
  navigated: "原账号页已离开，已停止继续处理。",
  bridge: "本机连接中断。已加入队列的任务仍可在 LinkPort 查看。",
  network: "连续多条作品无法读取，已停止继续处理。"
};

stop.addEventListener("click", () => {
  stopped = true;
  stop.disabled = true;
  status.textContent = "正在停止后续任务…";
});

async function reveal() {
  try {
    const page = await chrome.tabs.getCurrent();
    const [active] = await chrome.tabs.query({ active: true, windowId: page.windowId });
    if (active?.id === sourceTab) await chrome.tabs.update(page.id, { active: true });
  } catch { /* The progress tab remains available even if activation fails. */ }
}

async function readSource(func, args) {
  const [frame] = await chrome.scripting.executeScript({ target: { tabId: sourceTab }, func, args });
  return frame?.result;
}

function updateCounts(state) {
  progress.max = Math.max(1, state.total);
  progress.value = state.processed;
  counts.textContent = `已处理 ${state.processed} / ${state.total} 条 · 已入队 ${state.queued} 条 · 跳过 ${state.skipped} 条`;
}

function render(post, state) {
  const row = document.createElement("li");
  const title = document.createElement("span");
  const outcome = document.createElement("span");
  row.dataset.state = state;
  title.textContent = post.title || `作品 ${post.id}`;
  title.title = title.textContent;
  outcome.textContent = state === "queued" ? "已加入队列" : "未能入队";
  row.append(title, outcome);
  activity.append(row);
}

async function start() {
  if (!profile || !Number.isSafeInteger(sourceTab) || sourceTab <= 0) {
    status.textContent = "请在 TikTok 账号主页打开 LinkPort 扩展。";
    return;
  }
  account.textContent = `@${profile.handle} · 每次最多 ${TikTokLimit} 条`;
  if (sessionStorage.getItem("started")) {
    status.textContent = "请从账号主页重新开始。刷新进度页不会重复提交任务。";
    return;
  }
  try {
    const desktop = await chrome.runtime.sendNativeMessage(bridge, { action: "ping" });
    if (!desktop?.ok || desktop.tiktokBatch !== true) {
      status.textContent = "请升级 LinkPort，并在桌面端检查「浏览器接入」。";
      return;
    }
  } catch {
    status.textContent = "无法连接 LinkPort。请在桌面端检查「浏览器接入」。";
    return;
  }
  await navigator.locks.request(`linkport-tiktok:${profile.handle.toLowerCase()}`, { ifAvailable: true }, async lock => {
    if (!lock) {
      status.textContent = "已有一个窗口正在处理此账号。";
      return;
    }
    sessionStorage.setItem("started", "1");
    let scan;
    try { scan = await readSource(collectTikTokProfile, [profile.handle, TikTokLimit]); }
    catch { status.textContent = reasons.source; return; }
    await reveal();
    if (stopped) { status.textContent = reasons.canceled; return; }
    if (scan?.stop === "verification" || scan?.stop === "navigated") {
      status.textContent = reasons[scan.stop];
      return;
    }
    if (!Array.isArray(scan?.posts) || scan.posts.length === 0) {
      status.textContent = scan?.stop === "login" ? reasons.login : "未在此账号主页找到可处理的公开视频。";
      return;
    }
    const finished = await runTikTokBatch(scan.posts, {
      stopped: () => stopped,
      resolve: post => readSource(resolveTikTokDownload, [post.url, profile.handle, post.id]),
      enqueue: job => chrome.runtime.sendNativeMessage(bridge, { action: "enqueueTikTok", ...job }),
      wait: () => new Promise(resolve => setTimeout(resolve, 700)),
      onPost: (post, state) => {
        status.textContent = `正在处理第 ${state.processed + 1} / ${state.total} 条…`;
        updateCounts(state);
      },
      onResult: (post, state, totals) => {
        render(post, state);
        updateCounts(totals);
      }
    });
    const done = `已将 ${finished.queued} 条作品加入 LinkPort 下载队列。`;
    status.textContent = finished.stop ? `${reasons[finished.stop] || reasons.access} ${done}` :
      scan.stop === "login" ? `${done} 账号列表要求登录，已处理登录提示前的作品。` : done;
  });
}

start().catch(() => {
  status.textContent = "无法继续批量处理。已加入的任务可在 LinkPort 中查看。";
}).finally(async () => {
  stop.disabled = true;
  await reveal();
});
