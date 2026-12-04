const formats = new Map([
  ["video/mp4", "mp4"], ["video/webm", "webm"], ["video/quicktime", "mov"],
  ["video/x-matroska", "mkv"], ["video/x-flv", "flv"], ["video/mpeg", "mpg"],
  ["video/ogg", "ogv"], ["video/x-msvideo", "avi"], ["video/3gpp", "3gp"],
  ["video/x-m4v", "m4v"], ["video/x-ms-wmv", "wmv"]
]);
const directExtensions = new Set([...formats.values(), "mpeg", "m4v"]);
const hlsTypes = new Set([
  "application/vnd.apple.mpegurl", "application/x-mpegurl", "application/mpegurl",
  "audio/mpegurl", "audio/x-mpegurl", "video/mpegurl", "video/x-mpegurl",
  "application/octet-stream-m3u8"
]);
const dashTypes = new Set(["application/dash+xml", "video/vnd.mpeg.dash.mpd"]);
const genericTypes = new Set(["", "application/octet-stream", "binary/octet-stream", "text/plain"]);

export function webUrl(value, base) {
  if (typeof value !== "string" || !value.trim() || value.length > 8192) return null;
  try {
    const url = new URL(value, base);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
    url.hash = "";
    return url;
  } catch {
    return null;
  }
}

function decode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function safeFilename(value, extension) {
  const clean = (value || "video").replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").trim()
    .replace(/^[ .]+|[ .]+$/gu, "");
  let stem = (extension ? clean.replace(/\.[a-z\d]{1,8}$/iu, "") : clean) || "video";
  if (/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(stem)) stem = "_" + stem;
  return Array.from(stem).slice(0, 100).join("") + (extension ? "." + extension : "");
}

export function filenameFromTitle(title, extension) {
  const suffix = extension ? `.${extension}` : "";
  const stem = suffix && title.toLowerCase().endsWith(suffix) ? title.slice(0, -suffix.length) : title;
  return safeFilename(stem + suffix, extension);
}

function dispositionFilename(header = "") {
  const extended = /(?:^|;)\s*filename\*\s*=\s*UTF-8'[^']*'([^;]+)/iu.exec(header);
  if (extended) return decode(extended[1].trim());
  const basic = /(?:^|;)\s*filename\s*=\s*(?:"([^"]+)"|([^;]+))/iu.exec(header);
  return (basic?.[1] ?? basic?.[2])?.trim();
}

export function classify(value, { mime = "", disposition, fromPlayer = false } = {}) {
  const url = webUrl(value);
  if (!url) return null;
  const type = mime.split(";")[0].trim().toLowerCase();
  const leaf = decode(url.pathname.split("/").at(-1));
  const name = dispositionFilename(disposition) || leaf;
  const pathExtension = /\.([a-z\d]+)$/iu.exec(leaf)?.[1].toLowerCase();
  const extension = /\.([a-z\d]+)$/iu.exec(name)?.[1].toLowerCase() || pathExtension;

  let kind;
  let outputExtension;
  if (hlsTypes.has(type) || (extension === "m3u8" && genericTypes.has(type))) {
    kind = "hls";
    outputExtension = "m3u8";
  } else if (dashTypes.has(type) || (extension === "mpd" && genericTypes.has(type))) {
    kind = "dash";
    outputExtension = "mpd";
  } else {
    if (["m4s", "cmfv", "cmfa", "ts", "m2ts"].some(ext => ext === extension || ext === pathExtension) ||
        type === "video/mp2t" || type === "video/iso.segment") return null;
    if (formats.has(type) || ((directExtensions.has(extension) || fromPlayer) && genericTypes.has(type))) {
      kind = "file";
      outputExtension = formats.get(type) || (directExtensions.has(extension) ? extension : null);
    } else {
      return null;
    }
  }

  return {
    kind,
    url: url.href,
    host: url.host,
    name: outputExtension ? safeFilename(name, outputExtension) : (name || "视频"),
    extension: outputExtension
  };
}

export function captureResponse(details) {
  if (details.tabId < 0 || details.method !== "GET" ||
      ![200, 206, 304].includes(details.statusCode) ||
      (details.documentLifecycle && details.documentLifecycle !== "active")) return null;
  const headers = new Map((details.responseHeaders || []).map(header => [
    header.name.toLowerCase(), header.value
  ]));
  const item = classify(details.url, {
    mime: headers.get("content-type"),
    disposition: headers.get("content-disposition")
  });
  if (!item) return null;
  const size = details.statusCode === 206
    ? /\/(\d+)$/u.exec(headers.get("content-range") || "")?.[1]
    : details.statusCode === 200 ? headers.get("content-length") : undefined;
  const bytes = /^\d+$/u.test(size || "") ? Number(size) : 0;
  return {
    ...item, source: "network", bytes: Number.isSafeInteger(bytes) ? bytes : 0,
    seen: details.timeStamp, mainFrame: details.type === "main_frame"
  };
}

export function downloadFile(item, { saveAs = true, title = "" } = {}) {
  if (item.kind !== "file" || !webUrl(item.url)) throw new Error("这条资源无法直接保存。");
  const options = { url: item.url, saveAs, conflictAction: "uniquify" };
  if (title) {
    options.filename = filenameFromTitle(title, item.extension);
  } else if (item.extension) {
    options.filename = safeFilename(item.name, item.extension);
  }
  return chrome.downloads.download(options);
}
