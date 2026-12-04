import { safeFilename } from "./media.js";
import { nativeVideoRequest, youtubeVideoId, youtubeWatchUrl } from "./youtube.js";

const query = new URLSearchParams(location.search);
const id = query.get("video");
const startRequested = query.get("start") === "1";
const url = youtubeWatchUrl(`https://www.youtube.com/watch?${new URLSearchParams({ v: id ?? "" })}`);
const videoLink = document.querySelector("#video-link");
const form = document.querySelector("#resolve");
const send = document.querySelector("#send");
const status = document.querySelector("#status");
const list = document.querySelector("#media");
const controls = document.querySelector("#mux-controls");
const progress = document.querySelector("#progress");
const cancel = document.querySelector("#cancel");
let expires = 0;
let muxJob;

function notice(message, error = false) {
  status.textContent = message;
  status.hidden = !message;
  status.classList.toggle("error", error);
}

function setBusy(busy) {
  send.disabled = busy || !url;
  for (const button of list.querySelectorAll("button")) button.disabled = busy;
}

async function request(type, payload = {}) {
  const response = await chrome.runtime.sendMessage({ type, url, ...payload });
  if (response?.error) throw new Error(response.error);
  if (!response?.data) throw new Error("后台暂未响应，请稍后重试。");
  return response.data;
}

function action(text, css, listener) {
  const button = document.createElement("button");
  button.className = css;
  button.type = "button";
  button.textContent = text;
  button.addEventListener("click", listener);
  return button;
}

function render(option) {
  const row = document.createElement("li");
  const label = document.createElement("strong");
  const buttons = document.createElement("div");
  const retry = document.createElement("div");
  row.className = "card resolver-result";
  buttons.className = "actions";
  retry.className = "actions";
  retry.hidden = true;
  const tracks = option.kind === "pair" ? [option.video, option.audio] : [option.video];
  const format = tracks.map(track => track.extension.toUpperCase()).join(" + ");
  const kind = option.kind === "complete" ? "完整视频" : option.kind === "video" ? "仅画面" : format;
  label.textContent = [
    option.quality ? `${option.quality}p` : "", kind, option.kind === "pair" ? "" : format
  ].filter(Boolean).join(" · ");

  async function download(track) {
    setBusy(true);
    retry.hidden = true;
    try {
      const results = await request("youtube-download", { id: option.id, track });
      const failures = results.filter(file => file.error);
      if (!failures.length) {
        const filenames = results.map(file => file.filename).join("、");
        notice(`已保存到「下载」文件夹。 ${filenames}`);
        return;
      }
      if (option.kind === "pair") {
        retry.replaceChildren(...failures.map(file => action(
          file.track === "video" ? "重试画面" : "重试音轨",
          "secondary", () => void download(file.track)
        )));
        retry.hidden = false;
      }
      const reason = failures.map(file => `${file.filename || (file.track === "audio" ? "音轨" : "画面")} · ${file.error}`).join(" / ");
      notice(`部分轨道下载失败。${reason}`, true);
    } catch (error) {
      notice(error.message, true);
    } finally {
      setBusy(false);
    }
  }

  if (option.kind === "pair") {
    buttons.append(
      action(`合成后保存 ${option.mergeExtension.toUpperCase()}`, "primary", () => void saveLocal(option)),
      action("同时下载视频和音频", "secondary", () => void download())
    );
  } else {
    buttons.append(action(option.kind === "complete" ? "保存完整视频" : "保存画面", "primary", () => void saveLocal(option)));
  }
  row.append(label, buttons, retry);
  list.append(row);
}

function applyState(state) {
  expires = state.expires || 0;
  if (state.status === "ready") {
    videoLink.textContent = state.result.title || url;
    list.replaceChildren();
    state.result.options.forEach(render);
    notice(`已找到 ${state.result.options.length} 个下载选项。`);
  } else if (state.status === "failed") {
    notice(state.error, true);
  } else if (state.status === "running") {
    notice("正在后台解析视频…");
  } else {
    notice("");
  }
}

async function initialize() {
  if (!url) {
    notice("请在 YouTube 视频页打开扩展，再选择「解析 YouTube 视频」。", true);
    return;
  }
  videoLink.textContent = url;
  if (startRequested) {
    query.delete("start");
    history.replaceState(null, "", `?${query}`);
  }
  setBusy(true);
  try {
    const state = await request("youtube-state");
    applyState(state);
    if (state.status === "running") {
      applyState(await request("youtube-wait"));
    } else if (startRequested && state.status !== "ready") {
      notice("正在后台解析视频…");
      applyState(await request("youtube-resolve"));
    }
  } catch (error) {
    notice(error.message, true);
  } finally {
    setBusy(false);
  }
}

form.addEventListener("submit", async event => {
  event.preventDefault();
  if (!url || send.disabled) return;
  setBusy(true);
  list.replaceChildren();
  notice("正在后台解析视频…");
  try {
    applyState(await request("youtube-resolve"));
  } catch (error) {
    notice(error.message, true);
  } finally {
    setBusy(false);
  }
});

async function saveLocal(option) {
  if (muxJob) return;
  if (Date.now() >= expires) {
    notice("下载链接已过期，请重新解析视频。", true);
    return;
  }
  if (!window.showSaveFilePicker) {
    notice("当前浏览器缺少文件保存接口，可点「同时下载视频和音频」。", true);
    return;
  }
  const controller = muxJob = new AbortController();
  const extension = option.mergeExtension || option.video.extension;
  const files = [{ track: "video", ...option.video }];
  if (option.kind === "pair") files.push({ track: "audio", ...option.audio });
  let writable;
  setBusy(true);
  try {
    const file = await window.showSaveFilePicker({
      suggestedName: safeFilename(`${option.name} - ${option.quality}p`, extension)
    });
    writable = await file.createWritable({ keepExistingData: false });
    controls.hidden = false;
    progress.removeAttribute("value");
    notice(files.length === 2 ? "正在本机下载画面和音轨…" : "正在本机下载视频…");
    let total = 0;
    let written = 0;
    let lastPercent = 0;
    await nativeVideoRequest({ type: "prepare", id: youtubeVideoId(url), files, extension }, {
      signal: controller.signal,
      onProgress: message => notice(message),
      onFile(size) {
        if (!Number.isSafeInteger(size) || size <= 0) throw new Error("本机助手返回了无效的文件大小。");
        total = size;
        progress.value = 0;
        notice("正在写入文件…");
      },
      async onChunk(bytes) {
        if (written + bytes.length > total) throw new Error("收到的文件数据超出预期大小。");
        await writable.write(bytes);
        written += bytes.length;
        const percent = Math.floor(written / total * 100);
        if (percent > lastPercent) {
          lastPercent = percent;
          progress.value = written / total;
          notice(`正在写入… ${percent}%`);
        }
      }
    });
    controller.signal.throwIfAborted();
    if (!total || total !== written) throw new Error("收到的文件不完整，请重试。");
    controls.hidden = true;
    await writable.close();
    notice(`已保存 ${file.name}。`);
  } catch (error) {
    await writable?.abort().catch(() => {});
    if (error.name === "AbortError") notice("已取消保存。");
    else notice(error.message, true);
  } finally {
    controls.hidden = true;
    muxJob = undefined;
    setBusy(false);
  }
}

cancel.addEventListener("click", () => muxJob?.abort());
window.addEventListener("beforeunload", event => {
  if (muxJob) event.preventDefault();
});
void initialize();
