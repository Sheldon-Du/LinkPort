const host = "com.linkport.bridge";

const recoveryAlarm = "recover-linkport-transfers";
const pendingPrefix = "takeover:";
const processing = new Map();
const attempted = new Map();

const preparationDeadline = 4200;
const filenameReplyDeadline = 6000;

function address(value, protocols = ["http:", "https:"]) {
  try {
    const url = new URL(value);
    return protocols.includes(url.protocol) && !url.username && !url.password && url.href.length <= 8192 ? url.href : "";
  } catch {
    return "";
  }
}

function filename(value) {
  return typeof value === "string" ? value.split(/[\\/]/u).at(-1).slice(0, 180) : "";
}

function job(result) {
  const url = address(result?.url, ["http:", "https:", "ftp:", "magnet:"]);
  const page = address(result?.referer);
  return url ? { url, filename: filename(result.filename), referer: page } : null;
}

async function native(message) {
  try {
    return await chrome.runtime.sendNativeMessage(host, message);
  } catch {
    return { ok: false, message: "无法连接 LinkPort。请在 LinkPort 打开「浏览器接入」。" };
  }
}

export async function rememberStatus(message, successful = false) {
  await chrome.storage.local.set({ lastResult: { message, successful } });
  if (!successful) {
    await chrome.action.setBadgeBackgroundColor({ color: "#a73525" });
    await chrome.action.setBadgeText({ text: "!" });
  } else {
    await chrome.action.setBadgeText({ text: "" });
  }
}

export async function sendPrompt(entry) {
  const item = job(entry);
  if (!item) return { ok: false, message: "此链接不是可直接发送的下载地址。" };
  const connection = await native({ action: "ping" });
  if (connection.savePrompt !== true || (entry.tiktok && connection.tiktokPrompt !== true)) {
    return { ok: false, message: connection.message || "请打开新版 LinkPort 并重新注册「浏览器接入」。" };
  }
  const result = await native({ action: entry.tiktok ? "enqueueTikTok" : "enqueue", ...item, prompt: true });
  return {
    ok: result.ok === true,
    needsAttention: result.needsAttention === true,
    message: result.message || (result.ok ? "请在 LinkPort 确认文件名和保存目录。" : "LinkPort 未能接收此下载。")
  };
}

chrome.runtime.onInstalled.addListener(() => void recoverPending().catch(scheduleRecovery));

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message?.type === "linkport-click-download" && sender.id === chrome.runtime.id &&
      sender.tab && !sender.tab.incognito && address(sender.url)) {
    void handleDownloadClick(message).then(reply, () => reply({ handled: false }));
    return true;
  }
  if (sender.id !== chrome.runtime.id ||
      sender.url?.split("?")[0] !== chrome.runtime.getURL("linkport/popup.html")) return false;
  if (message?.type === "check") {
    void native({ action: "ping" }).then(reply);
    return true;
  }
  if (message?.type !== "enqueueMany" || !Array.isArray(message.jobs)) return false;
  const jobs = message.jobs.slice(0, 100).map(job).filter(Boolean);
  void native({ action: "enqueueMany", jobs }).then(reply);
  return true;
});

async function completeTakeover(item, key, ticket) {
  if (item?.state === "interrupted" && item.error === "USER_CANCELED") {
    const result = await native({ action: "commit", ticket });
    if (!result.ok) {
      await scheduleRecovery();
      await rememberStatus(result.message || "下载已转交，请打开 LinkPort 检查保存窗口。");
      return;
    }
    await chrome.storage.local.remove(key);
    await rememberStatus("请在 LinkPort 确认文件名和保存目录。", true);
  } else {
    await native({ action: "release", ticket });
    await chrome.storage.local.remove(key);
  }
}

function runExclusive(id, action) {
  if (processing.has(id)) return processing.get(id);
  const result = action().finally(() => processing.delete(id));
  processing.set(id, result);
  return result;
}

function scheduleRecovery() {
  return chrome.alarms.create(recoveryAlarm, { delayInMinutes: 0.5 });
}

async function recoverPending() {
  const values = await chrome.storage.local.get(null);
  for (const [key, ticket] of Object.entries(values)) {
    if (!key.startsWith(pendingPrefix) || typeof ticket !== "string") continue;
    const id = Number(key.slice(pendingPrefix.length));
    if (!Number.isSafeInteger(id) || id < 0) continue;
    if (processing.has(id)) {
      await scheduleRecovery();
      continue;
    }
    await runExclusive(id, async () => {
      const [item] = await chrome.downloads.search({ id });
      await completeTakeover(item, key, ticket);
    });
  }
}

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === recoveryAlarm) void recoverPending().catch(scheduleRecovery);
});
chrome.runtime.onStartup.addListener(() => {
  void recoverPending().catch(scheduleRecovery);
});

function downloadable(item) {
  return item && Number.isSafeInteger(item.id) && !item.incognito && !item.byExtensionId &&
    !item.paused && item.state === "in_progress" && item.danger === "safe";
}

function downloadAddress(value) {
  const web = address(value);
  if (!web) return "";
  const url = new URL(web);
  url.hash = "";
  return url.href;
}

function suggestedFilename(value) {
  const name = filename(value);
  return /\.crdownload$/iu.test(name) ? "" : name;
}

async function prepare(job) {
  let timer;
  const request = native({ ...job, action: "prepare", prompt: true });
  const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(null), preparationDeadline); });
  const result = await Promise.race([request, timeout]);
  clearTimeout(timer);
  if (result === null) {
    // An out-of-time host reply can still contain a reservation. Cancel nothing
    // in the browser, and free that reservation when the host has answered.
    void request.then(late => late?.ticket && native({ action: "release", ticket: late.ticket }));
    return null;
  }
  return result;
}

async function handleDownloadClick(message) {
  const url = downloadAddress(message.url);
  if (!url || !(await chrome.storage.local.get({ autoTakeover: true })).autoTakeover) return { handled: false };
  const result = await prepare({ url, filename: suggestedFilename(message.filename), size: 0, mime: "" });
  if (!result?.ticket) return { handled: false };
  if (!result.ok || !result.canTakeOver || result.savePrompt !== true ||
      !(await chrome.storage.local.get({ autoTakeover: true })).autoTakeover) {
    await native({ action: "release", ticket: result.ticket });
    return { handled: false };
  }
  const committed = await native({ action: "commit", ticket: result.ticket });
  if (committed.ok || committed.queued === 1) {
    await rememberStatus(committed.message || "请在 LinkPort 确认文件名和保存目录。", committed.ok).catch(() => {});
    return { handled: true };
  }
  // A failed reply can follow a successful move. Retry the same ticket before falling back.
  const retried = await native({ action: "commit", ticket: result.ticket });
  return { handled: retried.ok || retried.queued === 1 };
}

async function handoff(item, deadline = Infinity) {
  if (!downloadable(item)) return;
  const initial = downloadAddress(item.url);
  const url = downloadAddress(item.finalUrl || item.url);
  if (!url || !initial) return;
  const key = pendingPrefix + item.id;
  const settings = await chrome.storage.local.get({ autoTakeover: true, [key]: null });
  if (!settings.autoTakeover || settings[key]) return;

  const name = suggestedFilename(item.filename);
  const size = Math.max(0, item.totalBytes || 0);
  const mime = item.mime || "";
  const fingerprint = JSON.stringify([url, name, size, mime]);
  if (attempted.get(item.id) === fingerprint) return;
  if (attempted.size >= 256) attempted.delete(attempted.keys().next().value);
  attempted.set(item.id, fingerprint);
  const result = await prepare({ url, filename: name, size, mime });
  const ticket = result?.ticket;
  if (!ticket) return;

  let cancelStarted = false;
  let pendingStored = false;
  try {
    if (!result.ok || !result.canTakeOver || result.savePrompt !== true) return;
    const [current] = await chrome.downloads.search({ id: item.id });
    if (!downloadable(current) ||
        (current.finalUrl ? downloadAddress(current.finalUrl) !== url : downloadAddress(current.url) !== initial) ||
        (size > 0 && current.totalBytes > 0 && current.totalBytes !== size) ||
        !(await chrome.storage.local.get({ autoTakeover: true })).autoTakeover) return;

    await chrome.storage.local.set({ [key]: ticket });
    pendingStored = true;
    await scheduleRecovery();
    if (performance.now() >= deadline) return;
    cancelStarted = true;
    await chrome.downloads.cancel(item.id);
    const [updated] = await chrome.downloads.search({ id: item.id });
    // A browser may still report its final rename as in_progress. Keep the
    // saved reservation until recovery can observe an unambiguous outcome.
    if (updated?.state !== "in_progress") await completeTakeover(updated, key, ticket);
  } finally {
    if (!cancelStarted) {
      await native({ action: "release", ticket });
      if (pendingStored) await chrome.storage.local.remove(key);
    }
  }
}

// The browser waits for suggest() before it completes the download. Keep the
// original name and always finish this callback, including when the host fails.
chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  if (!downloadable(item)) {
    suggest();
    return false;
  }
  const deadline = performance.now() + filenameReplyDeadline;
  let replied = false;
  const reply = () => {
    if (replied) return;
    replied = true;
    clearTimeout(timer);
    suggest();
  };
  const timer = setTimeout(reply, filenameReplyDeadline);
  void runExclusive(item.id, () => handoff(item, deadline)).catch(scheduleRecovery).finally(reply);
  return true;
});

chrome.downloads.onChanged.addListener(delta => {
  // A filename or safety verdict may arrive after the initial event.
  if (!(delta.filename?.current || delta.danger?.current === "safe") || processing.has(delta.id)) return;
  void runExclusive(delta.id, async () => {
    const [item] = await chrome.downloads.search({ id: delta.id });
    if (suggestedFilename(item?.filename)) await handoff(item);
  }).catch(scheduleRecovery);
});
