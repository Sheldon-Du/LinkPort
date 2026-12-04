import { fetchPlaylist, mergePlaylist } from "./hls.js";
import { safeFilename } from "./media.js";

const params = new URLSearchParams(location.search);
const save = document.querySelector("#save");
const cancel = document.querySelector("#cancel");
const quality = document.querySelector("#quality");
const qualityControls = document.querySelector("#quality-controls");
const status = document.querySelector("#status");
const progress = document.querySelector("#progress");
let source;
let master;
let playlist;
let load;
let job;

function showStatus(message, error = false) {
  status.textContent = message;
  status.classList.toggle("error", error);
}

async function loadQuality(url) {
  load?.abort();
  const current = load = new AbortController();
  save.disabled = true;
  progress.hidden = true;
  showStatus("正在读取播放清单…");
  try {
    const parsed = await fetchPlaylist(url, current.signal);
    if (current.signal.aborted) return;
    if (parsed.variants) throw new Error("当前画质仍指向主清单，无法开始下载。");
    setPlaylist(parsed);
  } catch (error) {
    if (!current.signal.aborted) showStatus(error.message, true);
  }
}

function setPlaylist(parsed) {
  playlist = parsed;
  save.disabled = false;
  showStatus(`${playlist.segments.length} 个分片 · 输出 ${playlist.extension.toUpperCase()}`);
}

async function initialize() {
  try {
    const tabId = Number(params.get("tab"));
    const id = params.get("id");
    if (!params.has("tab") || !id) throw new Error("请从视频提取器的工具栏菜单打开此页面。");
    const reply = await chrome.runtime.sendMessage({ type: "hls-item", tabId, id });
    if (reply.error) throw new Error(reply.error);
    source = reply.data;
    document.querySelector("#source-name").textContent = `${source.name} · ${source.host}`;
    const parsed = await fetchPlaylist(source.url, new AbortController().signal);
    if (!parsed.variants) {
      setPlaylist(parsed);
      return;
    }
    master = parsed.variants;
    master.forEach((track, index) => {
      const traits = [track.resolution.replace("x", " × ")];
      if (track.bandwidth) traits.push(`${(track.bandwidth / 1000000).toFixed(2)} Mbps`);
      quality.add(new Option(traits.filter(Boolean).join(" · ") || `画质 ${index + 1}`, String(index)));
    });
    qualityControls.hidden = false;
    await loadQuality(master[0].url);
  } catch (error) {
    showStatus(error.message, true);
  }
}

quality.addEventListener("change", () => void loadQuality(master[Number(quality.value)].url));
cancel.addEventListener("click", () => job?.abort());
save.addEventListener("click", async () => {
  if (!playlist || job) return;
  if (!window.showSaveFilePicker) {
    showStatus("此浏览器未开放文件保存接口。请在桌面版 Chrome 或 Edge 中打开。", true);
    return;
  }
  const selected = playlist;
  const controller = job = new AbortController();
  let writable;
  save.disabled = true;
  quality.disabled = true;
  try {
    const file = await window.showSaveFilePicker({
      suggestedName: safeFilename(source.name, selected.extension)
    });
    writable = await file.createWritable();
    cancel.hidden = false;
    progress.value = 0;
    progress.max = selected.segments.length;
    progress.hidden = false;
    showStatus(`正在下载 0 / ${progress.max}`);
    await mergePlaylist(selected, writable, controller.signal, (done, total) => {
      progress.value = done;
      if (done === 1 || done === total || done % 4 === 0) showStatus(`正在下载 ${done} / ${total}`);
    });
    controller.signal.throwIfAborted();
    cancel.hidden = true;
    await writable.close();
    showStatus(`已保存 ${file.name}。`);
  } catch (error) {
    await writable?.abort().catch(() => {});
    progress.hidden = true;
    if (error.name === "AbortError") showStatus("已取消保存。");
    else showStatus(error.message, true);
  } finally {
    job = undefined;
    save.disabled = false;
    quality.disabled = false;
    cancel.hidden = true;
  }
});

window.addEventListener("beforeunload", event => {
  if (job) event.preventDefault();
});
void initialize();
