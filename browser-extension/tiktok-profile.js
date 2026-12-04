export function parseTikTokProfile(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port ||
        !["www.tiktok.com", "tiktok.com", "m.tiktok.com"].includes(url.hostname)) return null;
    const profile = /^\/@([a-z0-9_.]{1,24})\/?$/iu.exec(url.pathname);
    return profile ? { origin: url.origin, handle: profile[1] } : null;
  } catch {
    return null;
  }
}

// Chrome serializes this function for execution in the originating profile tab.
export async function collectTikTokProfile(expectedHandle, limit = 50) {
  const cap = Math.min(50, Math.max(0, Math.floor(Number(limit) || 0)));
  const posts = new Map();
  const result = stop => ({ posts: [...posts.values()], stop });
  const hosts = ["www.tiktok.com", "tiktok.com", "m.tiktok.com"];
  const profilePattern = /^\/@([a-z0-9_.]{1,24})\/?$/iu;
  const videoPattern = /^\/@([a-z0-9_.]{1,24})\/video\/(\d{10,25})\/?$/iu;
  const handle = String(expectedHandle).toLowerCase();
  const origin = location.origin;
  if (cap === 0) return result("limit");

  const gridSelector = '[data-e2e="user-post-item-list"], #user-post-item-list, [data-testid="user-post-item-list"]';
  const cardSelector = '[data-e2e="user-post-item"], [data-testid="user-post-item"]';
  const loginSelector = '#loginModalContentContainer, #login-modal-title, [data-e2e="login-modal"]';
  const verificationSelector = '#captcha_verify_container, #captcha-verify-container, [data-e2e="captcha-modal"], iframe[src*="captcha"]';

  function onProfile() {
    const profile = profilePattern.exec(location.pathname);
    return location.protocol === "https:" && !location.port && hosts.includes(location.hostname) && location.origin === origin &&
      profile?.[1].toLowerCase() === handle;
  }

  function isRendered(node) {
    if (node.getClientRects().length === 0) return false;
    const style = getComputedStyle(node);
    return style.display !== "none" && style.visibility === "visible" &&
      !node.closest("[hidden], [aria-hidden=true]");
  }

  function blockingPrompt() {
    if ([...document.querySelectorAll(verificationSelector)].some(isRendered)) return "verification";
    if ([...document.querySelectorAll(loginSelector)].some(isRendered)) return "login";
    return "";
  }

  function visibleAnchors() {
    const grids = [...document.querySelectorAll(gridSelector)].filter(isRendered);
    const containers = grids.length ? grids : [...document.querySelectorAll(cardSelector)].filter(isRendered);
    return containers.flatMap(container => [...container.querySelectorAll("a[href]")]);
  }

  function readVideo(anchor) {
    let url;
    try { url = new URL(anchor.getAttribute("href"), location.href); }
    catch { return null; }
    if (url.protocol !== "https:" || url.username || url.password || url.port || !hosts.includes(url.hostname)) return null;
    const video = videoPattern.exec(url.pathname);
    if (video?.[1].toLowerCase() !== handle) return null;
    const id = video[2];
    const title = (anchor.getAttribute("aria-label") || anchor.getAttribute("title") ||
      anchor.querySelector("img[alt]")?.getAttribute("alt") || "").replace(/\s+/gu, " ").trim().slice(0, 150);
    return { id, url: origin + "/@" + video[1] + "/video/" + id, title };
  }

  function scrollToMore(anchor) {
    const documentScroll = document.scrollingElement || document.documentElement;
    let scroller = documentScroll;
    for (let node = anchor.parentElement; node && node !== documentScroll; node = node.parentElement) {
      if (node.scrollHeight > node.clientHeight + 1 && /^(auto|scroll|overlay)$/u.test(getComputedStyle(node).overflowY)) {
        scroller = node;
        break;
      }
    }
    scroller.scrollTo({ top: scroller.scrollHeight, behavior: "instant" });
  }

  const deadline = Date.now() + 40000;
  let changedAt = Date.now();
  let lastScroll = 0;
  let lastScrollCount = -1;
  while (Date.now() < deadline) {
    if (!onProfile()) return result("navigated");
    const prompt = blockingPrompt();
    let lastAnchor = null;
    const before = posts.size;
    for (const anchor of visibleAnchors()) {
      if (!isRendered(anchor)) continue;
      const post = readVideo(anchor);
      if (!post) continue;
      lastAnchor = anchor;
      if (!posts.has(post.id)) posts.set(post.id, post);
      if (posts.size === cap) return result(prompt === "verification" ? prompt : "limit");
    }
    if (prompt) return result(prompt);
    const now = Date.now();
    if (posts.size !== before) changedAt = now;
    if (now - changedAt >= 5500) break;
    if (lastAnchor && posts.size !== lastScrollCount && now - lastScroll >= 500) {
      lastScrollCount = posts.size;
      lastScroll = now;
      scrollToMore(lastAnchor);
    }
    await new Promise(resolve => setTimeout(resolve, 350));
  }
  return result(posts.size ? "end" : "empty");
}
