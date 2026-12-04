import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { copyFile, mkdir, mkdtemp, open, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const directory = path.dirname(fileURLToPath(import.meta.url));
const videoId = /^[A-Za-z0-9_-]{11}$/u;
const formatId = /^[A-Za-z0-9_.-]{1,80}$/u;
const allowedVideo = new Set(["mp4", "webm", "mkv", "mov"]);
const allowedAudio = new Set(["m4a", "mp4", "webm", "weba", "aac", "opus", "ogg", "mp3"]);
const messageLimit = 64 * 1024;
const chunkSize = 384 * 1024;

function nameStem(value) {
  const clean = Array.from(String(value || "YouTube").replace(/[<>:"/\\|?*\u0000-\u001f]/gu, "_"))
    .slice(0, 90).join("").trim().replace(/^[ .]+|[ .]+$/gu, "") || "YouTube";
  return /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(clean) ? "_" + clean : clean;
}

function formatInfo(format) {
  return { id: format.format_id, extension: format.ext };
}

function number(value) {
  return Number.isFinite(value) ? value : 0;
}

function availableFormats(info) {
  return (Array.isArray(info?.formats) ? info.formats : []).filter(row =>
    !row?.has_drm && typeof row?.format_id === "string" && formatId.test(row.format_id) &&
    typeof row.url === "string" && /^https?:/u.test(row.url));
}

function audioFormats(formats) {
  return formats.filter(row => row.vcodec === "none" && row.acodec && row.acodec !== "none" &&
    allowedAudio.has(row.ext)).reverse();
}

function audioCodecFamily(value) {
  const prefix = typeof value === "string" ? value.toLowerCase().split(/[.-]/u)[0] : "";
  return prefix === "mp4a" ? "aac" : prefix;
}

export function audioFallbacks(info, track) {
  const formats = availableFormats(info);
  const original = formats.find(row => row.format_id === track.id);
  const family = audioCodecFamily(original?.acodec);
  const candidates = audioFormats(formats).filter(row =>
    row.ext === track.extension && row.format_id !== track.id && row.url !== original?.url &&
    (!family || audioCodecFamily(row.acodec) === family));
  const language = row => typeof row?.language === "string" ? row.language.toLowerCase() : "";
  const languages = new Set(candidates.map(language).filter(Boolean));
  const preferred = language(original) || (!original && languages.size === 1 ? [...languages][0] : "");
  const compatible = candidates.filter(row => language(row) === preferred);
  const direct = row => row.protocol === "https" || row.protocol === "http";
  compatible.sort((left, right) => Number(direct(right)) - Number(direct(left)));
  const seen = new Set();
  const fallbacks = [];
  for (const row of compatible) {
    if (seen.has(row.url)) continue;
    seen.add(row.url);
    fallbacks.push({ track: "audio", ...formatInfo(row) });
    if (fallbacks.length === 3) break;
  }
  return fallbacks;
}

export function buildOptions(info) {
  const formats = availableFormats(info);
  const audio = audioFormats(formats);
  const video = formats.filter(row => row.vcodec && row.vcodec !== "none" && allowedVideo.has(row.ext) && row.height);
  const options = [];
  const heights = new Set();
  for (const row of video.sort((left, right) =>
    number(right.height) - number(left.height) || number(right.fps) - number(left.fps) ||
    number(right.tbr) - number(left.tbr))) {
    const complete = Boolean(row.acodec && row.acodec !== "none");
    const preferred = row.ext === "mp4" ? ["m4a", "mp4"] : ["webm", "weba"];
    const sound = !complete && (audio.find(item => preferred.includes(item.ext)) || audio[0]);
    const kind = complete ? "complete" : sound ? "pair" : "video";
    const key = `${row.height}:${kind}:${row.ext}`;
    if (heights.has(key)) continue;
    heights.add(key);
    const matching = sound && preferred.includes(sound.ext);
    const mergeExtension = matching && ["mp4", "webm"].includes(row.ext) ? row.ext : "mkv";
    const option = { quality: row.height, kind, video: formatInfo(row), name: nameStem(info.title) };
    if (sound) {
      option.audio = formatInfo(sound);
      option.mergeExtension = mergeExtension;
    }
    options.push(option);
    if (options.length === 16) break;
  }
  if (!options.length) throw new Error("YouTube 没有向本机返回可保存的普通视频轨道。");
  return { title: nameStem(info.title), options };
}

function run(exe, args, signal, label) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawn(exe, args, { windowsHide: true, shell: false, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let limit = false;
    const cancel = () => {
      if (!child.pid || child.exitCode !== null || child.signalCode) return;
      if (process.platform === "win32") {
        const killer = spawn(path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe"),
          ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true, stdio: "ignore" });
        killer.once("error", () => child.kill());
        killer.once("exit", code => { if (code && child.exitCode === null) child.kill(); });
      } else {
        child.kill();
      }
    };
    signal.addEventListener("abort", cancel, { once: true });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", text => {
      if (limit) return;
      stdout += text;
      if (stdout.length > 24 * 1024 * 1024) {
        limit = true;
        cancel();
      }
    });
    child.stderr.on("data", text => { stderr = (stderr + text).slice(-6000); });
    child.once("error", error => {
      signal.removeEventListener("abort", cancel);
      reject(new Error(`${label} 无法启动（${error.code || error.message}）。`));
    });
    child.once("close", code => {
      signal.removeEventListener("abort", cancel);
      if (signal.aborted) reject(signal.reason);
      else if (limit) reject(new Error(`${label} 返回了过多数据。`));
      else if (code !== 0) {
        const detail = stderr.split(/\r?\n/u).filter(Boolean).at(-1)?.replace(/https?:\/\/\S+/gu, "[链接]").slice(0, 280);
        const error = new Error(`${label}失败。${detail || ""}`);
        if (/unable to download (?:video|audio) data:[^\r\n]*HTTP Error (?:403|404|410)\b|Requested format is not available/iu.test(stderr) ||
            (/HTTP Error (?:403|404|410)\b/iu.test(stderr) && /fragment \d+ not found/iu.test(stderr))) {
          error.code = "format-unavailable";
        }
        reject(error);
      } else resolve(stdout);
    });
  });
}

function watchUrl(id) {
  if (typeof id !== "string" || !videoId.test(id)) throw new Error("无效的 YouTube 视频编号。");
  return `https://www.youtube.com/watch?v=${id}`;
}

function validFile(track) {
  const extensions = track?.track === "audio" ? allowedAudio : allowedVideo;
  if (!["video", "audio"].includes(track?.track) || typeof track.id !== "string" || !formatId.test(track.id) ||
      !extensions.has(track.extension)) throw new Error("无效的媒体档位。");
  return track;
}

function common(config) {
  return [
    "--ignore-config", "--no-plugin-dirs", "--no-playlist", "--no-cache-dir", "--no-progress",
    "--no-js-runtimes", "--js-runtimes", `node:${process.execPath}`,
    "--socket-timeout", "20", "--retries", "2", "--ffmpeg-location", config.ffmpeg
  ];
}

async function extractInfo(config, url, signal) {
  const data = await run(config.ytdlp, [
    ...common(config), "--skip-download", "--dump-single-json", "--", url
  ], AbortSignal.any([signal, AbortSignal.timeout(100000)]), "本机解析");
  return JSON.parse(data);
}

async function downloadAttempt(config, url, track, stage, signal, attempt) {
  const base = `${track.track}-${attempt}`;
  const template = path.join(stage, `${base}.%(ext)s`);
  const stdout = await run(config.ytdlp, [
    ...common(config), "--quiet", "--no-simulate", "--no-overwrites", "--abort-on-unavailable-fragments",
    "-f", track.id, "-o", template, "--print", "after_move:filepath", "--", url
  ], signal, track.track === "audio" ? "音频下载" : "视频下载");
  const file = path.resolve(stdout.trim().split(/\r?\n/u).at(-1) || "");
  if (path.dirname(file) !== stage || !path.basename(file).startsWith(base + ".") ||
      !(await stat(file)).size) throw new Error("下载工具没有返回完整文件。");
  return file;
}

async function fetchTrack(config, url, track, stage, signal, send) {
  try {
    return await downloadAttempt(config, url, track, stage, signal, 0);
  } catch (error) {
    if (track.track !== "audio" || error.code !== "format-unavailable") throw error;
  }
  send({ type: "progress", message: "当前音轨不可用，正在查找同一视频的兼容音轨…" });
  const info = await extractInfo(config, url, signal);
  const candidates = audioFallbacks(info, track);
  for (const [index, candidate] of candidates.entries()) {
    try {
      return await downloadAttempt(config, url, candidate, stage, signal, index + 1);
    } catch (error) {
      if (error.code !== "format-unavailable") throw error;
    }
  }
  throw new Error(candidates.length ?
    `当前音轨和另外 ${candidates.length} 条兼容音轨均不可用。如果列表提供「保存完整视频」，可直接保存带声音的版本。` :
    "当前音轨不可用，且未找到兼容音轨。如果列表提供「保存完整视频」，可直接保存带声音的版本。");
}

async function copyToDownloads(file, folder, stem, signal) {
  await mkdir(folder, { recursive: true });
  const extension = path.extname(file);
  for (let n = 0; n < 500; n++) {
    signal.throwIfAborted();
    const filename = stem + (n ? ` (${n})` : "") + extension;
    try {
      await copyFile(file, path.join(folder, filename), constants.COPYFILE_EXCL);
      return filename;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
  throw new Error("同名下载文件过多。");
}

async function handle(config, message, context) {
  const { signal, send } = context;
  const url = watchUrl(message.id);
  if (message.type === "resolve") {
    return buildOptions(await extractInfo(config, url, signal));
  }

  if (!["download", "prepare"].includes(message.type) || !Array.isArray(message.files) ||
      message.files.length < 1 || message.files.length > 2) throw new Error("无效的下载任务。");
  const files = message.files.map(validFile);
  if (new Set(files.map(file => file.track)).size !== files.length) throw new Error("重复的媒体轨道。");
  const folder = process.env.WEB_VIDEO_EXTRACTOR_DOWNLOADS;
  if (message.type === "download" && (!folder || !path.isAbsolute(folder))) {
    throw new Error("无法定位下载文件夹。");
  }
  context.stage = await mkdtemp(path.join(tmpdir(), "web-video-extractor-"));
  const tasks = files.map(file => fetchTrack(config, url, file, context.stage, signal, send));
  if (message.type === "download") {
    const results = await Promise.allSettled(tasks.map((task, index) => task.then(file =>
      copyToDownloads(file, folder, nameStem(`${message.name || "YouTube"} - ${files[index].track === "audio" ? "音轨" : "画面"}`), signal))));
    return results.map((result, index) => result.status === "fulfilled" ?
      { track: files[index].track, filename: result.value } :
      { track: files[index].track, error: result.reason?.message || "下载失败。" });
  }
  const downloaded = await Promise.allSettled(tasks);
  const failed = downloaded.find(result => result.status === "rejected");
  if (failed) throw failed.reason;
  const paths = Object.fromEntries(files.map((file, index) => [file.track, downloaded[index].value]));
  if (paths.video && paths.audio) {
    const extension = message.extension;
    if (!["mp4", "webm", "mkv"].includes(extension)) throw new Error("不支持该合成格式。");
    send({ type: "progress", message: "正在本机合成音视频…" });
    const output = path.join(context.stage, `merged.${extension}`);
    await run(config.ffmpeg, [
      "-nostdin", "-hide_banner", "-loglevel", "error", "-i", paths.video, "-i", paths.audio,
      "-map", "0:v:0", "-map", "1:a:0", "-c", "copy",
      ...(extension === "mp4" ? ["-movflags", "+faststart"] : []), output
    ], signal, "音视频合成");
    context.file = await open(output, "r");
  } else {
    const original = paths.video || paths.audio;
    if (path.extname(original).slice(1) !== message.extension) {
      throw new Error("本次下载的文件格式已变化，请重新解析。");
    }
    context.file = await open(original, "r");
  }
  const file = await context.file.stat();
  if (!file.size) throw new Error("生成的文件为空。");
  send({ type: "file", size: file.size });
  return undefined;
}

function main(config) {
  const input = process.stdin;
  const controller = new AbortController();
  const context = {
    signal: controller.signal,
    stage: null,
    file: null,
    send(message) {
      if (controller.signal.aborted) return;
      const payload = Buffer.from(JSON.stringify(message), "utf8");
      const prefix = Buffer.alloc(4);
      prefix.writeUInt32LE(payload.length);
      process.stdout.write(Buffer.concat([prefix, payload]));
    }
  };
  let pending = Buffer.alloc(0);
  let job;
  let busy = false;
  let ended = false;

  async function cleanup() {
    if (context.file) await context.file.close().catch(() => {});
    if (context.stage && path.dirname(context.stage) === tmpdir() &&
        path.basename(context.stage).startsWith("web-video-extractor-")) {
      await rm(context.stage, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    }
  }

  function finish(message) {
    if (ended) return;
    ended = true;
    context.send(message);
    input.pause();
    void cleanup().finally(() => process.stdout.end());
  }

  async function dispatch(message) {
    if (context.file && message?.type === "read") {
      const buffer = Buffer.allocUnsafe(chunkSize);
      const { bytesRead } = await context.file.read(buffer, 0, buffer.length, null);
      if (!bytesRead) finish({ type: "done" });
      else context.send({ type: "chunk", base64: buffer.subarray(0, bytesRead).toString("base64") });
    } else if (!job) {
      job = handle(config, message || {}, context);
      const result = await job;
      if (result !== undefined) finish({ type: "done", data: result });
    }
  }

  input.on("data", chunk => {
    if (ended) return;
    pending = Buffer.concat([pending, chunk]);
    if (pending.length < 4) return;
    const length = pending.readUInt32LE(0);
    if (length === 0 || length > messageLimit || busy || pending.length > length + 4) {
      controller.abort();
      input.pause();
      void Promise.resolve(job).catch(() => {}).finally(() => cleanup()).finally(() => process.stdout.end());
      return;
    }
    if (pending.length < length + 4) return;
    const raw = pending.subarray(4);
    pending = Buffer.alloc(0);
    busy = true;
    Promise.resolve().then(() => dispatch(JSON.parse(raw.toString("utf8")))).catch(error =>
      finish({ type: "error", error: error.message })).finally(() => { busy = false; });
  });
  input.on("end", () => {
    if (ended) return;
    ended = true;
    controller.abort();
    void Promise.resolve(job).catch(() => {}).finally(() => cleanup()).finally(() => process.stdout.end());
  });
  process.stdout.on("error", () => { controller.abort(); });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const config = JSON.parse(await readFile(path.join(directory, "config.json"), "utf8"));
  if (process.argv[2] !== config.origin || !path.isAbsolute(config.ytdlp) || !path.isAbsolute(config.ffmpeg)) {
    throw new Error("本机助手配置无效。");
  }
  main(config);
}
