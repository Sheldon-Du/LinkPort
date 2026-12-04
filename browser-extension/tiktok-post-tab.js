import { inspectTikTokDownloadPage } from "./tiktok-download.js";

const hosts = new Set(["www.tiktok.com", "tiktok.com", "m.tiktok.com"]);
const postPath = /^\/@([a-z0-9_.]{1,24})\/video\/(\d{10,25})\/?$/iu;

function siteUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.port && !url.username && !url.password && hosts.has(url.hostname)
      ? url : null;
  } catch {
    return null;
  }
}

function isPost(url, post) {
  const match = url && postPath.exec(url.pathname);
  return Boolean(post && match && match[1].toLowerCase() === post.handle && match[2] === post.id);
}

function readTarget(post, handle) {
  const url = siteUrl(post?.url);
  if (!url || url.search || url.hash || typeof handle !== "string" || typeof post.id !== "string") return null;
  const target = { url: url.href, handle: handle.toLowerCase(), id: post.id };
  return isPost(url, target) ? target : null;
}

function redirectReason(url) {
  const path = siteUrl(url)?.pathname || "";
  if (/^\/(?:login|signup)(?:\/|$)/iu.test(path)) return "login";
  if (/^\/(?:verify|captcha|challenge)(?:\/|$)/iu.test(path)) return "verification";
  return "redirect";
}

function blocked(reason) {
  return { status: "blocked", reason };
}

function abortable(operation, signal) {
  return new Promise((resolve, reject) => {
    function abort() {
      signal.removeEventListener("abort", abort);
      reject(signal.reason);
    }
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve(operation).then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
  });
}

function wait(duration, signal) {
  return new Promise((resolve, reject) => {
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, duration);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}

export function createTikTokPostReader({ signal, browser = chrome, timeoutMs = 15_000, pollMs = 350 } = {}) {
  let workerId;
  let opening;
  let expected;
  let prior;
  let committed = false;
  let closePromise;
  const lifetime = new AbortController();

  function owns(tab) {
    if (tab.active || (tab.pendingUrl && !isPost(siteUrl(tab.pendingUrl), expected))) return false;
    if (isPost(siteUrl(tab.url), expected)) return true;
    if (!committed && isPost(siteUrl(tab.url), prior)) return true;
    return !committed && (!tab.url || tab.url === "about:blank") &&
      isPost(siteUrl(tab.pendingUrl), expected);
  }

  async function closeOwnedTab() {
    if (workerId === undefined) return;
    const deadline = AbortSignal.timeout(1500);
    try {
      const tab = await abortable(browser.tabs.get(workerId), deadline);
      if (owns(tab)) await abortable(browser.tabs.remove(workerId), deadline);
    } catch {
      // It may already have been closed or left the extension's navigation.
    }
  }

  function close() {
    if (closePromise) return closePromise;
    lifetime.abort();
    if (workerId === undefined && opening) {
      void opening.then(closeOwnedTab, () => {});
      closePromise = Promise.resolve();
    } else {
      closePromise = closeOwnedTab();
    }
    return closePromise;
  }

  async function read(post, handle) {
    signal?.throwIfAborted();
    if (lifetime.signal.aborted) return blocked("detail-tab-closed");
    const target = readTarget(post, handle);
    if (!target) return { status: "unavailable", reason: "invalid-post" };

    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), timeoutMs);
    const budget = AbortSignal.any([deadline.signal, lifetime.signal, ...(signal ? [signal] : [])]);
    let pendingReason = "";
    try {
      if (workerId === undefined) {
        if (!opening) {
          expected = target;
          opening = browser.tabs.create({ url: target.url, active: false }).then(tab => {
            if (!Number.isInteger(tab?.id) || tab.id < 0) throw new Error("Missing detail tab");
            workerId = tab.id;
            return tab;
          });
        }
        await abortable(opening, budget);
      }
      if (expected !== target) {
        const current = await abortable(browser.tabs.get(workerId), budget);
        if (!owns(current)) return blocked("navigated");
        prior = expected;
        expected = target;
        committed = false;
        await abortable(browser.tabs.update(workerId, { url: target.url }), budget);
      }

      while (!budget.aborted) {
        const tab = await abortable(browser.tabs.get(workerId), budget);
        if (tab.active) return blocked("navigated");
        if (tab.pendingUrl && !isPost(siteUrl(tab.pendingUrl), target)) {
          return blocked(redirectReason(tab.pendingUrl));
        }
        if (!isPost(siteUrl(tab.url), target)) {
          const stale = isPost(siteUrl(tab.url), prior);
          if (committed || (!stale && tab.url && tab.url !== "about:blank")) return blocked(redirectReason(tab.url));
        } else {
          committed = true;
          let frames;
          try {
            frames = await abortable(browser.scripting.executeScript({
              target: { tabId: workerId },
              injectImmediately: true,
              func: inspectTikTokDownloadPage,
              args: [target.handle, target.id]
            }), budget);
          } catch {
            budget.throwIfAborted();
            // An in-progress commit can retire the frame between the two API calls.
          }
          const result = frames?.[0]?.result;
          if (result?.status === "pending") {
            pendingReason = result.reason || "";
          } else if (result?.status === "blocked" && result.reason === "navigated") {
            // Tab metadata can commit before the old document is retired.
            // Recheck the browser URL before interpreting this as navigation away.
            pendingReason = "post-mismatch";
          } else if (["ready", "unavailable", "blocked"].includes(result?.status)) {
            return result;
          }
        }
        await wait(pollMs, budget);
      }
    } catch {
      signal?.throwIfAborted();
      if (!deadline.signal.aborted) return blocked(workerId === undefined ? "source" : "detail-tab-closed");
    } finally {
      clearTimeout(timer);
    }
    if (pendingReason === "initial-verification") return blocked("verification");
    return { status: "error", reason: pendingReason || "timeout" };
  }

  return { read, close };
}
