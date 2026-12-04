import { formatTikTokJob } from "./tiktok-download.js";

export const TikTokBatchLimit = 50;

const unreadableDetails = new Set([
  "missing-detail", "post-mismatch", "author-missing", "author-mismatch",
  "timeout", "read-timeout", "network-error", "unexpected-response"
]);

export async function runTikTokBatch(posts, { signal, resolve, save, wait, onPost, onResult }) {
  const selected = new Map();
  for (const post of posts) {
    if (typeof post?.id !== "string" || !/^\d{10,25}$/u.test(post.id) || selected.has(post.id)) continue;
    selected.set(post.id, post);
    if (selected.size === TikTokBatchLimit) break;
  }

  const state = { total: selected.size, processed: 0, saved: 0, skipped: 0, stop: "" };
  let consecutiveReadFailures = 0;
  for (const post of selected.values()) {
    if (signal?.aborted) break;
    onPost({ ...state });

    let detail;
    try {
      detail = await resolve(post);
    } catch {
      state.stop = "source";
      break;
    }
    if (signal?.aborted) break;
    if (detail?.status === "blocked") {
      state.stop = detail.reason || "access";
      break;
    }

    const job = formatTikTokJob(post, detail);
    let filename = "";
    let reason = detail?.status === "ready" ? "invalid-download-address" :
      detail?.reason || (detail?.status === "unavailable" ? "no-download-address" : "missing-detail");
    const readFailed = detail?.status === "error" || unreadableDetails.has(reason);
    consecutiveReadFailures = readFailed ? consecutiveReadFailures + 1 : 0;
    if (job) {
      try {
        filename = await save(job, state.processed + 1, state.total);
      } catch (error) {
        if (signal?.aborted) break;
        if (error.code === "MEDIA_ACCESS_BLOCKED") {
          state.stop = error.reason || "access";
          break;
        }
        if (error.code !== "UNUSABLE_MEDIA_RESPONSE") throw error;
        reason = error.message || "invalid-media";
      }
      if (!filename && reason === "invalid-download-address") reason = "invalid-media";
    }
    if (filename) state.saved++;
    else state.skipped++;
    state.processed++;
    onResult(post, filename, { ...state }, filename ? "" : reason);
    if (consecutiveReadFailures >= 3 && state.processed < state.total) {
      state.stop = "repeated-page-errors";
      break;
    }

    if (state.processed < state.total && !signal?.aborted) {
      try { await wait(); }
      catch (error) { if (!signal?.aborted) throw error; }
    }
  }

  if (signal?.aborted) state.stop = "canceled";
  return state;
}
