import { filenameFromTitle, webUrl } from "./media.js";

const databaseName = "douyin-series-settings";
const storeName = "settings";
const directoryKey = "directory";
const headerLimit = 64 * 1024;

async function directorySetting(mode, operation) {
  const database = await new Promise((resolve, reject) => {
    const open = indexedDB.open(databaseName, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(storeName);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => resolve(open.result);
  });
  try {
    return await new Promise((resolve, reject) => {
      const transaction = database.transaction(storeName, mode);
      transaction.onabort = () => reject(transaction.error || new Error("无法保存下载文件夹设置。"));
      const request = operation(transaction.objectStore(storeName));
      transaction.oncomplete = () => resolve(request.result);
    });
  } finally {
    database.close();
  }
}

export async function loadSeriesDirectory() {
  const handle = await directorySetting("readonly", store => store.get(directoryKey));
  return handle?.kind === "directory" ? handle : null;
}

export function rememberSeriesDirectory(handle) {
  return directorySetting("readwrite", store => store.put(handle, directoryKey));
}

function invalidMedia(message, code = "UNUSABLE_MEDIA_RESPONSE") {
  const error = new Error(message);
  error.code = code;
  return error;
}

function expectedLength(response, platform) {
  const mime = response.headers.get("content-type") || "";
  if (/^(?:text\/html|application\/xhtml\+xml)(?:\s*;|$)/iu.test(mime)) {
    throw invalidMedia(`${platform}返回了网页。`);
  }

  let length = response.headers.get("content-length");
  if (response.status === 206) {
    const range = /^bytes 0-(\d+)\/(\d+)$/iu.exec(response.headers.get("content-range") || "");
    if (!range || Number(range[1]) + 1 !== Number(range[2])) {
      throw invalidMedia(`${platform}只返回了视频的一部分。`);
    }
    length = range[2];
  } else if (response.status !== 200) {
    throw invalidMedia(`${platform}无法提供该视频（HTTP ${response.status}）。`);
  }
  // Fetch decodes compressed HTTP responses before delivering their bytes.
  const encoding = response.headers.get("content-encoding");
  const value = /^\d+$/u.test(length || "") ? Number(length) : 0;
  return (!encoding || encoding.toLowerCase() === "identity") && Number.isSafeInteger(value) ? value : 0;
}

function hasMp4Header(prefix, requireVideoBrand) {
  const view = new DataView(prefix.buffer, prefix.byteOffset, prefix.byteLength);
  for (let offset = 0; offset + 8 <= view.byteLength;) {
    let size = view.getUint32(offset);
    const type = String.fromCharCode(...prefix.subarray(offset + 4, offset + 8));
    let header = 8;
    if (size === 1) {
      if (offset + 16 > view.byteLength) return null;
      size = Number(view.getBigUint64(offset + 8));
      header = 16;
    }
    if (!Number.isSafeInteger(size) || size < header) return false;
    if (type === "ftyp") {
      if (size < header + 8) return false;
      if (offset + header + 8 > view.byteLength) return null;
      if (requireVideoBrand) {
        if (size % 4 !== 0) return false;
        if (offset + size > view.byteLength) return null;
        for (let brand = offset + header; brand + 4 <= offset + size; brand += brand === offset + header ? 8 : 4) {
          const name = String.fromCharCode(...prefix.subarray(brand, brand + 4));
          if (/^(?:isom|iso[2-9]|mp4[12]|avc1|M4V |MSNV|dash|cmf[cv]|hvc1|hev1)$/u.test(name)) return true;
        }
        return false;
      }
      return /^[\x20-\x7e]{4}$/u.test(String.fromCharCode(...prefix.subarray(offset + header, offset + header + 4)));
    }
    if (type !== "free" && type !== "skip" && type !== "wide") return false;
    offset += size;
  }
  return null;
}

async function reserveFilename(directory, title, signal) {
  const stem = filenameFromTitle(title, "mp4").slice(0, -4);
  const { read } = new TextEncoder().encodeInto(stem, new Uint8Array(232));
  const base = stem.slice(0, read);
  return navigator.locks.request("douyin-series-filenames", { signal }, async () => {
    for (let index = 0; index < 1000; index++) {
      signal?.throwIfAborted();
      const name = base + (index ? ` (${index})` : "") + ".mp4";
      try {
        await directory.getFileHandle(name);
      } catch (error) {
        if (error.name === "TypeMismatchError") continue;
        if (error.name !== "NotFoundError") throw error;
        const handle = await directory.getFileHandle(name, { create: true });
        const empty = await handle.getFile();
        if (empty.size === 0) return { name, handle, empty };
      }
    }
    throw new Error("同名文件过多，无法为这一集自动命名。");
  });
}

async function removeEmptyOutput(directory, output) {
  if (!output) return;
  try {
    const current = await directory.getFileHandle(output.name);
    const file = await current.getFile();
    if (await current.isSameEntry(output.handle) && !file.size && file.lastModified === output.empty.lastModified) {
      await directory.removeEntry(output.name);
    }
  } catch {
    // Preserve existing files if the browser cannot verify the empty placeholder.
  }
}

export async function saveSeriesFile(directory, file, title, { signal, platform = "抖音" } = {}) {
  signal?.throwIfAborted();
  const tiktok = platform === "TikTok";
  const platformLabel = tiktok ? "TikTok " : "抖音";
  const url = webUrl(file?.url);
  if (!url || file.extension !== "mp4") throw invalidMedia("没有可保存的 MP4 地址。");

  let response;
  try {
    response = await fetch(url.href, { signal, credentials: "omit", cache: "no-store",
      redirect: tiktok ? "manual" : "follow" });
  } catch (error) {
    signal?.throwIfAborted();
    throw invalidMedia(`无法连接${platformLabel}视频地址。`);
  }
  const reader = response.body?.getReader();
  let output;
  let writable;
  let saved = false;
  try {
    if (tiktok && ([401, 403, 429, 451].includes(response.status) ||
        response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400))) {
      throw invalidMedia("TikTok 限制了当前视频的访问。", "MEDIA_ACCESS_BLOCKED");
    }
    if (tiktok && reader && /^(?:text\/html|application\/xhtml\+xml)(?:\s*;|$)/iu
      .test(response.headers.get("content-type") || "")) {
      const { value } = await read();
      if (value && /(?:captcha|verify to continue|verification required|(?:sign|log) in to continue|请登录|请完成验证)/iu
        .test(new TextDecoder().decode(value.subarray(0, 4096)))) {
        throw invalidMedia("TikTok 要求登录或验证。", "MEDIA_ACCESS_BLOCKED");
      }
    }
    const length = expectedLength(response, platformLabel);
    if (!reader) throw invalidMedia(`${platformLabel}没有返回视频内容。`);

    async function read() {
      try {
        return await reader.read();
      } catch (error) {
        signal?.throwIfAborted();
        throw invalidMedia(`${platformLabel}视频下载中断，文件未保存。`);
      }
    }

    const prefix = new Uint8Array(headerLimit);
    const chunks = [];
    let prefixBytes = 0;
    while (prefixBytes < headerLimit) {
      const { value, done } = await read();
      if (done) break;
      chunks.push(value);
      const section = value.subarray(0, headerLimit - prefixBytes);
      prefix.set(section, prefixBytes);
      prefixBytes += section.byteLength;
      const match = hasMp4Header(prefix.subarray(0, prefixBytes), tiktok);
      if (match === false) break;
      if (match === true) {
        signal?.throwIfAborted();
        output = await reserveFilename(directory, title, signal);
        break;
      }
    }
    if (!output) throw invalidMedia(`${platformLabel}返回的内容无法识别为 MP4。`);

    writable = await output.handle.createWritable({ mode: "exclusive" });
    let size = 0;
    for (const chunk of chunks) {
      signal?.throwIfAborted();
      await writable.write(chunk);
      size += chunk.byteLength;
    }
    chunks.length = 0;
    for (;;) {
      const { value, done } = await read();
      if (done) break;
      signal?.throwIfAborted();
      await writable.write(value);
      size += value.byteLength;
    }
    if (length && size !== length) throw invalidMedia(`${platformLabel}返回的视频不完整，文件未保存。`);
    signal?.throwIfAborted();
    await writable.close();
    saved = true;
    return output.name;
  } finally {
    await reader?.cancel().catch(() => {});
    if (!saved) {
      await writable?.abort().catch(() => {});
      await removeEmptyOutput(directory, output);
    }
  }
}
