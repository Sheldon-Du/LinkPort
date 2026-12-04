import { formatTikTokJob } from "./tiktok-download.js";

export const TikTokLimit = 50;

export async function runTikTokBatch(posts, handlers) {
  const ids = new Set();
  const selected = [];
  for (const post of posts) {
    if (!post?.id || ids.has(post.id)) continue;
    selected.push(post);
    ids.add(post.id);
    if (selected.length === TikTokLimit) break;
  }

  const result = { total: selected.length, queued: 0, skipped: 0, processed: 0, stop: "" };
  let errors = 0;
  for (const post of selected) {
    if (handlers.stopped()) { result.stop = "canceled"; break; }
    handlers.onPost(post, { ...result });
    let detail;
    try {
      detail = await handlers.resolve(post);
    } catch {
      result.stop = "source";
      break;
    }
    if (handlers.stopped()) { result.stop = "canceled"; break; }
    if (detail?.status === "blocked") {
      result.stop = detail.reason || "access";
      break;
    }
    if (detail?.status === "error") errors++;
    else errors = 0;
    if (errors >= 3) { result.stop = "network"; break; }
    const job = detail?.status === "ready" ? formatTikTokJob(post, detail) : null;
    let state = "skipped";
    if (job) {
      let reply;
      try { reply = await handlers.enqueue(job); }
      catch { result.stop = "bridge"; break; }
      if (reply?.ok && reply.queued === 1) {
        result.queued++;
        state = "queued";
      } else if (reply?.code === "blocked") {
        result.stop = "access";
        break;
      } else if (!["unavailable", "invalid"].includes(reply?.code)) {
        result.stop = "bridge";
        break;
      }
    }
    if (state === "skipped") result.skipped++;
    result.processed++;
    handlers.onResult(post, state, { ...result });
    if (result.processed < selected.length && !handlers.stopped()) await handlers.wait();
  }
  return result;
}
