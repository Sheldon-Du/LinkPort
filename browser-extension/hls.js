import { webUrl } from "./media.js";

const maxManifestBytes = 2 * 1024 * 1024;
const maxSegments = 20000;

function resolveUrl(reference, base) {
  const url = webUrl(reference, base);
  if (!url) throw new Error("清单里包含无效的媒体地址。");
  return url.href;
}

function attributes(value) {
  const entries = {};
  for (const match of value.matchAll(/(?:^|,)\s*([A-Z0-9-]+)=("[^"]*"|[^,]*)/gu)) {
    entries[match[1]] = match[2].replace(/^"|"$/gu, "").trim();
  }
  return entries;
}

function byteRange(value, url, previous) {
  if (!value) return null;
  const match = /^(\d+)(?:@(\d+))?$/u.exec(value);
  if (!match) throw new Error("清单里的字节范围无效。");
  const length = Number(match[1]);
  const start = match[2] !== undefined ? Number(match[2]) :
    previous?.url === url ? previous.range?.end + 1 : NaN;
  const end = start + length - 1;
  if (length < 1 || !Number.isSafeInteger(end) || !Number.isSafeInteger(start)) {
    throw new Error("清单里的字节范围缺少有效偏移。");
  }
  return { start, end };
}

function sameResource(first, second) {
  return first.url === second.url && first.range?.start === second.range?.start &&
    first.range?.end === second.range?.end;
}

export function parsePlaylist(text, base) {
  const lines = text.replace(/^\uFEFF/u, "").split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
  if (lines[0] !== "#EXTM3U") throw new Error("服务器没有返回有效的 HLS 清单。");

  const externalAudio = new Set();
  const variants = [];
  const segments = [];
  let variant = null;
  let map = null;
  let pendingRange = null;
  let pendingSegment = false;
  let ended = false;

  for (const line of lines.slice(1)) {
    if (line.startsWith("#")) {
      const divider = line.indexOf(":");
      const tag = divider === -1 ? line : line.slice(0, divider);
      const value = divider === -1 ? "" : line.slice(divider + 1);
      switch (tag) {
        case "#EXT-X-KEY":
        case "#EXT-X-SESSION-KEY":
          if (attributes(value).METHOD !== "NONE") throw new Error("这条 HLS 流包含加密，无法合并。");
          break;
        case "#EXT-X-STREAM-INF":
          variant = attributes(value);
          break;
        case "#EXT-X-MEDIA": {
          const { TYPE, URI, "GROUP-ID": group } = attributes(value);
          if (TYPE === "AUDIO" && URI) externalAudio.add(group);
          break;
        }
        case "#EXT-X-MAP": {
          const { URI, BYTERANGE } = attributes(value);
          const url = resolveUrl(URI, base);
          const next = { url, range: byteRange(BYTERANGE, url, null) };
          if ((map && !sameResource(map, next)) || (!map && segments.length)) {
            throw new Error("此点播的初始化分片发生变化，无法无损拼接。");
          }
          map = next;
          break;
        }
        case "#EXTINF":
          pendingSegment = true;
          break;
        case "#EXT-X-BYTERANGE":
          pendingRange = value;
          break;
        case "#EXT-X-ENDLIST":
          ended = true;
          break;
        case "#EXT-X-DISCONTINUITY":
        case "#EXT-X-GAP":
        case "#EXT-X-SKIP":
          throw new Error("清单包含分片缺口或时间线跳变，无法直接拼接。");
        case "#EXT-X-DEFINE":
          throw new Error("此清单使用了暂未支持的 HLS 变量。");
      }
      continue;
    }

    const url = resolveUrl(line, base);
    if (variant) {
      variants.push({ url, attributes: variant });
      variant = null;
    } else if (pendingSegment && !ended) {
      const range = byteRange(pendingRange, url, segments.at(-1));
      segments.push({ url, range });
      pendingRange = null;
      pendingSegment = false;
      if (segments.length > maxSegments) throw new Error("此清单的分片数量超过处理上限。");
    } else {
      throw new Error("HLS 清单中的媒体地址缺少对应的条目。");
    }
  }

  if (variant || pendingSegment || pendingRange) throw new Error("HLS 清单不完整。");
  if (variants.length && !segments.length) {
    const tracks = variants.filter(({ attributes: data }) => {
      const audioOnly = data.CODECS && data.CODECS.split(",").every(codec =>
        /^(mp4a|ac-3|ec-3|opus|flac|alac)/iu.test(codec.trim()));
      return !externalAudio.has(data.AUDIO) && !data.VIDEO && !audioOnly;
    }).map(({ url, attributes: data }) => ({
      url, resolution: data.RESOLUTION || "", bandwidth: Number(data.BANDWIDTH) || 0
    })).sort((a, b) => b.bandwidth - a.bandwidth);
    if (!tracks.length) throw new Error("此清单使用独立音视频轨，无法直接合并。");
    return { variants: tracks };
  }
  if (variants.length) throw new Error("清单混合了主清单和媒体清单条目。");
  if (!ended) throw new Error("这是直播或尚未结束的清单。只支持完整 HLS 点播。");
  if (!segments.length) throw new Error("HLS 清单没有可用分片。");
  return { segments, map, extension: map ? "mp4" : "ts" };
}

async function downloadResponse(resource, userSignal) {
  const headers = resource.range
    ? { Range: `bytes=${resource.range.start}-${resource.range.end}` }
    : undefined;
  const signal = AbortSignal.any([userSignal, AbortSignal.timeout(60000)]);
  const response = await fetch(resource.url, { headers, signal, credentials: "omit" });
  if (response.status !== (resource.range ? 206 : 200) || !response.body) {
    await response.body?.cancel();
    throw new Error(`资源请求失败（HTTP ${response.status}）。`);
  }
  if (resource.range) {
    const range = /^bytes (\d+)-(\d+)\/(?:\d+|\*)$/iu.exec(response.headers.get("content-range") || "");
    if (!range || +range[1] !== resource.range.start || +range[2] !== resource.range.end) {
      await response.body.cancel();
      throw new Error("服务器返回的字节范围与清单不一致。");
    }
  }
  return response;
}

export async function fetchPlaylist(url, signal) {
  const response = await downloadResponse({ url }, signal);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > maxManifestBytes) throw new Error("HLS 清单超过 2 MB。");
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return parsePlaylist(chunks.join(""), response.url);
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function appendResource(resource, writable, format, signal) {
  const response = await downloadResponse(resource, signal);
  const reader = response.body.getReader();
  const prefix = new Uint8Array(format === "ts" ? 188 : 8);
  let buffered = 0;
  let written = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const needed = Math.min(prefix.length - buffered, value.length);
      if (needed) {
        prefix.set(value.subarray(0, needed), buffered);
        buffered += needed;
        if (buffered < prefix.length) continue;
        const box = String.fromCharCode(...prefix.subarray(4, 8));
        const valid = format === "ts" ? prefix[0] === 0x47 :
          format === "init" ? ["ftyp", "moov"].includes(box) :
            ["styp", "sidx", "moof", "emsg", "prft", "free"].includes(box);
        if (!valid) throw new Error("分片不是受支持的 MPEG-TS 或 fMP4 格式。");
        await writable.write(prefix);
        written += prefix.length;
      }
      if (needed < value.length) {
        await writable.write(value.subarray(needed));
        written += value.length - needed;
      }
    }
    if (!written || (format === "ts" && written % 188 !== 0) ||
        (resource.range && written !== resource.range.end - resource.range.start + 1)) {
      throw new Error("分片数据不完整。");
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export async function mergePlaylist(playlist, writable, signal, progress) {
  if (playlist.map) await appendResource(playlist.map, writable, "init", signal);
  for (const [index, segment] of playlist.segments.entries()) {
    signal.throwIfAborted();
    try {
      await appendResource(segment, writable, playlist.extension, signal);
    } catch (error) {
      if (signal.aborted) throw error;
      throw new Error(`分片 ${index + 1} 下载失败。${error.message}`);
    }
    progress(index + 1, playlist.segments.length);
  }
}
