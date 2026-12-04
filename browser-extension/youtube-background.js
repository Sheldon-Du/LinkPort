import { nativeVideoRequest, youtubeVideoId, youtubeWatchUrl } from "./youtube.js";

const session = chrome.storage.session;
const cachePrefix = "youtube:local:";
const cacheDuration = 25 * 60 * 1000;
const pending = new Map();

function cacheKey(url) {
  return cachePrefix + youtubeVideoId(url);
}

function ready(record) {
  return record?.status === "ready" && record.expires > Date.now();
}

async function getState(url) {
  const key = cacheKey(url);
  const record = (await session.get(key))[key];
  if (ready(record)) return record;
  if (pending.has(url)) return { status: "running" };
  if (record?.status === "failed") return record;
  return { status: "idle" };
}

async function trimCache() {
  const records = Object.entries(await session.get(null)).filter(([key, value]) =>
    key.startsWith(cachePrefix) && !pending.has(value.url));
  const old = records.sort((first, second) => second[1].created - first[1].created)
    .filter(([, value], index) => value.created < Date.now() - cacheDuration || index >= 16)
    .map(([key]) => key);
  if (old.length) await session.remove(old);
}

function startResolution(url) {
  if (pending.has(url)) return pending.get(url);
  const task = (async () => {
    const key = cacheKey(url);
    const previous = (await session.get(key))[key];
    if (ready(previous)) return previous;
    const created = Date.now();
    await trimCache();
    let record;
    try {
      const result = await nativeVideoRequest({ type: "resolve", id: youtubeVideoId(url) });
      for (const option of result.options) option.id = crypto.randomUUID();
      record = { url, created, status: "ready", expires: Date.now() + cacheDuration, result };
    } catch (error) {
      record = { url, created, status: "failed", error: error.message };
    }
    await session.set({ [key]: record });
    return record;
  })();
  pending.set(url, task);
  void task.finally(() => pending.delete(url)).catch(() => {});
  return task;
}

async function startDownloads(url, id, track) {
  const record = await getState(url);
  const option = record.result?.options.find(item => item.id === id);
  if (!option) throw new Error("解析结果已过期，请重新解析视频。");
  const tracks = option.kind === "pair" ? ["video", "audio"] : ["video"];
  const files = tracks.filter(name => !track || track === name).map(name => ({ track: name, ...option[name] }));
  if (!files.length) throw new Error("未找到要下载的轨道。");
  return nativeVideoRequest({
    type: "download", id: youtubeVideoId(url), files, name: `${option.name} - ${option.quality}p`
  });
}

export async function handleYoutubeMessage(message) {
  const url = youtubeWatchUrl(message.url);
  if (!url) throw new Error("未找到 YouTube 视频地址。");
  if (message.type === "youtube-state") return getState(url);
  if (message.type === "youtube-wait") return pending.get(url) || getState(url);
  if (message.type === "youtube-resolve") return startResolution(url);
  return startDownloads(url, message.id, message.track);
}
