import { probeMp4Download } from "./mp4-tracks.js";

export async function findCompleteDouyinDownload(candidates, { signal, deadline, tried = new Set() }) {
  let sawHtml = false;
  for (const file of candidates) {
    if (Date.now() >= deadline) break;
    if (tried.has(file.url)) continue;
    tried.add(file.url);
    const timeout = Math.max(1, Math.min(3500, deadline - Date.now()));
    const checks = AbortSignal.timeout(timeout);
    const result = await probeMp4Download(file.url, signal ? AbortSignal.any([signal, checks]) : checks)
      .catch(() => "unavailable");
    signal?.throwIfAborted();
    if (result === "complete") return { file, sawHtml };
    sawHtml ||= result === "html";
  }
  return { sawHtml };
}
