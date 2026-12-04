import { webUrl } from "./media.js";

const youtubeHosts = new Set(["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com"]);
const videoId = /^[A-Za-z0-9_-]{11}$/u;

export function youtubeWatchUrl(value) {
  const url = webUrl(value);
  if (!url || url.port) return null;
  let id;
  if (url.hostname === "youtu.be") {
    id = /^\/([^/]+)\/?$/u.exec(url.pathname)?.[1];
  } else if (youtubeHosts.has(url.hostname)) {
    id = url.pathname === "/watch" ? url.searchParams.get("v") :
      /^\/(?:shorts|live)\/([^/]+)\/?$/u.exec(url.pathname)?.[1];
  }
  return id && videoId.test(id) ? `https://www.youtube.com/watch?v=${id}` : null;
}

export function youtubeVideoId(url) {
  return new URL(url).searchParams.get("v");
}

export function nativeVideoRequest(message, { signal, onProgress, onFile, onChunk } = {}) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const port = chrome.runtime.connectNative("com.webvideoextractor.local");
    let finished = false;

    function finish(error, data) {
      if (finished) return;
      finished = true;
      signal?.removeEventListener("abort", abort);
      port.disconnect();
      if (error) reject(error);
      else resolve(data);
    }

    const abort = () => finish(signal.reason);
    signal?.addEventListener("abort", abort, { once: true });
    port.onDisconnect.addListener(() => {
      const last = chrome.runtime.lastError?.message || "";
      if (/not found|access.*forbidden|native messaging host.*exited/iu.test(last)) {
        finish(new Error("本机助手未就绪。请在新版扩展文件夹运行安装脚本。Mac 使用 .command，Windows 使用 .cmd。"));
      } else {
        finish(new Error("本机助手连接已中断。可重新运行安装脚本检查组件。"));
      }
    });
    port.onMessage.addListener(data => {
      if (finished) return;
      void (async () => {
        if (data.type === "progress") onProgress?.(data.message);
        else if (data.type === "error") finish(new Error(data.error || "本机处理失败。"));
        else if (data.type === "done") finish(null, data.data);
        else if (data.type === "file" && onFile && onChunk) {
          onFile(data.size);
          port.postMessage({ type: "read" });
        } else if (data.type === "chunk" && onChunk) {
          const bytes = typeof Uint8Array.fromBase64 === "function"
            ? Uint8Array.fromBase64(data.base64)
            : Uint8Array.from(atob(data.base64), character => character.charCodeAt(0));
          await onChunk(bytes);
          if (!finished) port.postMessage({ type: "read" });
        } else {
          finish(new Error("本机助手返回了无法识别的数据。"));
        }
      })().catch(error => finish(error));
    });
    try {
      port.postMessage(message);
    } catch (error) {
      finish(error);
    }
  });
}
