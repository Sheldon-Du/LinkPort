import { classify, webUrl } from "./media.js";

export function isDouyinPage(value) {
  const host = webUrl(value)?.hostname;
  return host === "www.douyin.com" || host === "douyin.com";
}

// Chrome executes this function in the tab, so its helpers stay inside it.
export async function scanDouyinPlayer(resolveDetail = false) {
  const activeSelector = '[data-e2e="feed-active-video"]';
  const cardSelector = activeSelector + ', [data-e2e-vid], [data-aweme-id], [data-video-id]';
  const descSelector = '[data-e2e="video-desc"], [data-e2e="feed-video-desc"]';
  const candidates = [];
  for (const video of document.querySelectorAll("video")) {
    if (!video.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
    const rect = video.getBoundingClientRect();
    const left = Math.max(0, rect.left);
    const right = Math.min(innerWidth, rect.right);
    const top = Math.max(0, rect.top);
    const bottom = Math.min(innerHeight, rect.bottom);
    const area = (right - left) * (bottom - top);
    if (right - left < 72 || bottom - top < 54 || area < rect.width * rect.height * 0.45) continue;
    const point = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
    const player = video.closest("xg-video-container, .xgplayer, .douyin-player");
    const card = video.closest(cardSelector);
    const active = video.closest(activeSelector);
    const inFront = point === video || video.parentElement?.contains(point) || player?.contains(point);
    const playing = !video.paused && !video.ended && video.readyState >= 2;
    if (!inFront && !active && !playing) continue;
    const centerDistance = Math.abs((top + bottom) / 2 - innerHeight / 2);
    candidates.push({ video, card, active, playing, inFront, centerDistance, area });
  }
  candidates.sort((a, b) =>
    Number(Boolean(b.inFront)) - Number(Boolean(a.inFront)) ||
    Number(Boolean(b.active)) - Number(Boolean(a.active)) ||
    Number(b.playing) - Number(a.playing) ||
    a.centerDistance - b.centerDistance || b.area - a.area);
  const selected = candidates[0];
  if (!selected) return null;

  const { video, card, active } = selected;
  const scope = active || card;
  const src = video.currentSrc || (video.readyState ? video.src : "");
  const mime = [...video.querySelectorAll("source[src]")].find(source => source.src === src)?.type;
  const validId = value => typeof value === "string" && /^\d{10,25}$/u.test(value) ? value : "";
  const url = new URL(location.href);
  const routeId = validId(url.searchParams.get("modal_id")) ||
    validId(/^\/video\/(\d+)\/?$/u.exec(url.pathname)?.[1]);
  const cardIds = new Set(
    [...(scope?.querySelectorAll('a[href*="/video/"]') || [])]
      .map(link => validId(/\/video\/(\d+)(?:[/?#]|$)/u.exec(link.href)?.[1])).filter(Boolean)
  );
  const taggedCard = video.closest('[data-e2e-vid], [data-aweme-id], [data-video-id]');
  const postId = validId(taggedCard?.getAttribute("data-e2e-vid")) ||
    validId(taggedCard?.getAttribute("data-aweme-id")) ||
    validId(taggedCard?.getAttribute("data-video-id")) ||
    (cardIds.size === 1 ? [...cardIds][0] : "") ||
    (candidates.length === 1 ? routeId : "");
  let title = scope?.querySelector(descSelector)?.innerText;
  if (!title && postId && postId === routeId) {
    title = document.querySelector(descSelector)?.innerText;
    if (!title && url.pathname === `/video/${postId}`) {
      title = (document.querySelector('meta[property="og:title"]')?.content || document.title)
        .replace(/\s*[-–—|｜]\s*抖音\s*$/u, "");
    }
  }
  let thumbnail = "";
  if (video.readyState >= 2 && video.videoWidth && video.videoHeight) {
    try {
      const canvas = document.createElement("canvas");
      const scale = Math.min(1, 320 / Math.max(video.videoWidth, video.videoHeight));
      canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
      canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
      canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);
      thumbnail = canvas.toDataURL("image/jpeg", 0.72);
    } catch {
      // Cross-origin players can still expose the video's poster.
    }
  }
  if (!thumbnail && /^https?:\/\//u.test(video.poster)) thumbnail = video.poster;

  // The player may use a Blob URL. Read only video data embedded by this page
  // and only when the post can be identified independently of its media URLs.
  const formats = new Map();
  if (postId) {
    function addAddress(address, track, { width, height, size, dataSize } = {}) {
      const entries = Array.isArray(address) ? address :
        address?.urlList || address?.url_list || [address];
      if (!Array.isArray(entries)) return;
      for (const entry of entries.slice(0, 8)) {
        const value = typeof entry === "string" ? entry : entry?.src;
        if (typeof value !== "string") continue;
        try {
          const url = new URL(value, location.href);
          if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) continue;
          url.hash = "";
          const previous = formats.get(url.href);
          if (previous && (previous.track !== "complete" || track === "complete")) continue;
          formats.set(url.href, { url: url.href, track, width, height, bytes: size || dataSize });
        } catch { /* Not a browser media URL. */ }
      }
    }

    const visited = new WeakSet();
    function inspectPayload(payload) {
      const stack = [payload];
      for (let remaining = 18000; stack.length && remaining > 0; remaining--) {
        const node = stack.pop();
        if (!node || typeof node !== "object" || visited.has(node)) continue;
        visited.add(node);
        const matches = [node.awemeId, node.aweme_id, node.itemId, node.item_id].includes(postId);
        if (matches && node.video) {
          const media = node.video;
          const audio = media.bitRateAudioList ?? media.bit_rate_audio ?? [];
          if (Array.isArray(audio)) {
            for (const entry of audio.slice(0, 12)) addAddress(entry, "audio", entry);
          }
          for (const address of [media.playAddr, media.play_addr, media.playAddrH265]) {
            addAddress(address, "complete", media);
          }
          const variants = media.bitRateList ?? media.bit_rate ?? [];
          if (Array.isArray(variants)) {
            for (const entry of variants.slice(0, 48)) {
              const format = String(entry?.format || entry?.videoFormat || "").toLowerCase();
              const track = format === "dash" || entry?.initRange ? "video" :
                format === "mp4" ? "complete" : "";
              if (track) addAddress(entry.playAddr ?? entry.play_addr, track, entry);
            }
          }
          title ||= node.desc || node.title;
          if (!thumbnail) {
            const cover = media.coverUrlList?.[0] || media.cover?.url_list?.[0];
            if (typeof cover === "string") thumbnail = cover;
          }
          continue;
        }
        const proto = Object.getPrototypeOf(node);
        if (proto !== Object.prototype && proto !== null && !Array.isArray(node)) continue;
        for (const value of Object.values(node)) {
          if (value && typeof value === "object") stack.push(value);
        }
      }
    }

    // Modal navigation updates React's current card without replacing the initial HTML payload.
    for (const element of new Set([scope, video.closest("[data-xgplayerid]")?.parentElement, video])) {
      if (!element) continue;
      const fiberKey = Object.keys(element).find(key => key.startsWith("__reactFiber$"));
      let fiber = fiberKey && element[fiberKey];
      for (let depth = 0; fiber && depth < 9; depth++, fiber = fiber.return) {
        inspectPayload(fiber.memoizedProps);
        if (formats.size) break;
      }
      if (formats.size) break;
    }

    function inspectDocument(doc) {
      for (const script of doc.querySelectorAll("script:not([src])")) {
        let text = script.textContent.trim();
        if (!text.includes(postId) || text.length > 2000000) continue;
        try {
          const flight = /^(?:self|window)\.__pace_f\.push\(([\s\S]*)\);?$/u.exec(text);
          if (flight) text = JSON.parse(flight[1])[1];
          else if (script.id !== "RENDER_DATA" && script.id !== "__NEXT_DATA__" &&
            script.type !== "application/json") continue;
          if (typeof text !== "string") continue;
          if (text.startsWith("%")) text = decodeURIComponent(text);
          try {
            inspectPayload(JSON.parse(text));
          } catch {
            for (const line of text.split("\n")) {
              const data = /^[0-9a-f]+:([\[{].*)$/u.exec(line)?.[1];
              if (!data?.includes(postId)) continue;
              try { inspectPayload(JSON.parse(data)); } catch { /* Not a JSON record. */ }
            }
          }
        } catch { /* The page can contain unrelated scripts or non-JSON records. */ }
        if ([...formats.values()].some(format => format.track === "complete")) break;
      }
    }

    if (![...formats.values()].some(format => format.track === "complete")) inspectDocument(document);
    if (resolveDetail && ![...formats.values()].some(format => format.track === "complete")) {
      try {
        const detail = new URL(`/video/${postId}`, location.origin);
        const response = await fetch(detail, {
          headers: { Accept: "text/html" }, redirect: "error", signal: AbortSignal.timeout(5500)
        });
        if (response.ok && response.headers.get("content-type")?.includes("text/html")) {
          inspectDocument(new DOMParser().parseFromString(await response.text(), "text/html"));
        }
      } catch { /* The visible tab can still offer the normal public detail link. */ }
      if (video.currentSrc !== src && src || !video.isConnected ||
        (active && active.getAttribute("data-e2e") !== "feed-active-video")) return null;
    }
  }

  if (!title?.trim?.() && postId) {
    const linkedPost = document.querySelector(`a[href="/video/${postId}"], a[href^="/video/${postId}?"], a[href="https://www.douyin.com/video/${postId}"]`);
    title = linkedPost?.getAttribute("aria-label") || linkedPost?.title || "";
  }
  return {
    src, mime, postId, formats: [...formats.values()],
    title: typeof title === "string" ? title.replace(/\s+/gu, " ").trim().slice(0, 220) : "",
    thumbnail, width: video.videoWidth, height: video.videoHeight,
    duration: Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0
  };
}

function assetKey(value) {
  const url = webUrl(value);
  if (!url) return "";
  const cdn = /(^|\.)douyinvod\.com$/u.test(url.hostname);
  const file = cdn && /\/video\/tos\/(.+)$/u.exec(url.pathname)?.[1];
  return file ? `douyinvod:${file}` : url.href;
}

export function findDouyinMedia(player, items, includeAlternates = false) {
  if (!player) return { items };
  const known = new Map();
  for (const format of player.formats) {
    const key = assetKey(format.url);
    if (!known.has(key) || format.track !== "complete") known.set(key, format);
  }
  const labeled = items.map(item => {
    const format = known.get(assetKey(item.url));
    return format && item.kind === "file" ? { ...item, track: format.track, extension: item.extension || "mp4" } : item;
  });
  const src = webUrl(player.src)?.href;
  const direct = src && labeled.find(item => item.url === src);
  const observed = labeled.filter(item => item.track === "complete" && item.kind === "file");
  const found = (direct?.track === "complete" && direct) || observed[0];
  if (found && !includeAlternates) return { current: found, items: labeled };

  // An ordinary MP4 listed for this exact post can be saved even when the player
  // only requested the DASH renditions that Chrome observed.
  const offered = player.formats.filter(format => {
    const url = webUrl(format.url);
    return format.track === "complete" && url?.protocol === "https:" &&
      /(^|\.)douyinvod\.com$/u.test(url.hostname) && known.get(assetKey(format.url))?.track === "complete";
  });
  const preferred = offered[0];
  const full = preferred && { ...preferred, ...classify(preferred.url, { mime: "video/mp4" }),
    id: `douyin:${player.postId}` };
  const current = found || full || (direct && !direct.track ? direct : null);
  const result = { current, items: current === full && full ? [full, ...labeled] : labeled };
  if (!includeAlternates) return result;
  const alternates = offered.map(format => classify(format.url, { mime: "video/mp4" })).filter(Boolean);
  const candidates = [current, ...observed, direct, ...alternates].filter(item =>
    item?.kind === "file" && item.extension === "mp4" && item.track !== "audio" && item.track !== "video");
  result.downloadCandidates = [...new Map(candidates.map(item => [item.url, item])).values()].slice(0, 16);
  return result;
}
