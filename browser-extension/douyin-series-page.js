// Runs in the Douyin tab via chrome.scripting. Keep the DOM helpers local.
export async function inspectDouyinSeries({
  action = "inspect", reveal = true, pause = false, expectedSeriesId, expectedPostId, expectedIndex,
  expectedNextPostId, expectedNextIndex, expectedNextTitle
} = {}) {
  if (!["douyin.com", "www.douyin.com"].includes(location.hostname)) return { status: "unavailable" };

  const seriesRoute = /^\/(?:collection|mix)\/(\d{8,25})(?:\/(\d{1,6}))?\/?$/u;
  const postRoute = /^\/video\/(\d{10,25})\/?$/u;
  const activeSelector = '[data-e2e="feed-active-video"]';
  const listSelector = '#related-card-list-container.mixDetail, [data-e2e="collection-list"], [data-e2e="mix-list"], [data-e2e="feed-mix-list"], [data-series-list]';
  const collectionHeading = /^合集\s*(?:[·：:]\s*)?(.+)$/u;
  const episodeHeading = /^第\s*(\d{1,6})\s*[集期话]\s*(?:[|｜:：—-]\s*)?(.*)$/u;
  const clean = value => typeof value === "string" ? value.replace(/\s+/gu, " ").trim() : "";
  const text = node => clean(node?.innerText ?? node?.textContent);
  const titleKey = value => clean(value).replace(episodeHeading, "$2").replace(/\s/gu, "");
  const postIdValue = value => typeof value === "string" && /^\d{10,25}$/u.test(value) ? value : "";
  const seriesIdValue = value => typeof value === "string" && /^\d{8,25}$/u.test(value) ? value : "";
  const visible = node => Boolean(node?.getClientRects().length &&
    node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }));
  const nativeClick = node => {
    const target = node.getAttribute("target");
    if (target && target !== "_self") node.setAttribute("target", "_self");
    try {
      node.click();
    } finally {
      if (target && target !== "_self") node.setAttribute("target", target);
    }
  };

  function routeOf(anchor) {
    const href = anchor?.getAttribute("href");
    if (!href) return null;
    try {
      const url = new URL(href, location.href);
      return url.origin === location.origin ? url : null;
    } catch {
      return null;
    }
  }

  function postOf(node) {
    return postIdValue(node?.getAttribute("data-e2e-vid")) ||
      postIdValue(node?.getAttribute("data-aweme-id")) ||
      postIdValue(node?.getAttribute("data-video-id")) ||
      postIdValue(node?.id?.match(/^(?:video|aweme)[_-](\d{10,25})$/u)?.[1]);
  }

  function seriesOf(node) {
    return seriesIdValue(node?.getAttribute("data-mix-id")) ||
      seriesIdValue(node?.getAttribute("data-mix")) ||
      seriesIdValue(node?.getAttribute("data-collection-id")) ||
      seriesIdValue(node?.getAttribute("data-series-id"));
  }

  function collectionData() {
    const route = seriesRoute.exec(location.pathname);
    const modal = postIdValue(new URL(location.href).searchParams.get("modal_id"));
    const direct = postRoute.exec(location.pathname)?.[1];
    const activeCards = [...document.querySelectorAll(activeSelector)].filter(visible);
    const activeCard = activeCards.length === 1 ? activeCards[0] : null;
    const activePost = postOf(activeCard);
    if (activeCards.length > 1 || activePost && (modal || direct) && activePost !== (modal || direct)) {
      return { status: "waiting" };
    }

    const activeSeries = seriesOf(activeCard);
    const playingId = activePost || modal || direct;
    const routeIndex = route?.[2] ? Number(route[2]) : 0;
    const inActiveSlide = node => {
      const slide = node.closest('[data-e2e="feed-video"], [data-e2e="feed-active-video"]');
      return !slide || slide === activeCard;
    };
    const sections = new Set([...document.querySelectorAll(listSelector)]
      .filter(node => visible(node) && inActiveSlide(node)));
    const slideScope = activeCard?.closest("#slidelist");
    const preloaded = [...(slideScope?.querySelectorAll('[data-e2e="feed-video"][data-e2e-vid]') || [])]
      .map(node => ({
        postId: postOf(node),
        title: titleKey(text(node.querySelector('[data-e2e="video-desc"],[data-e2e="feed-video-desc"]')))
      }))
      .filter(item => item.title && item.postId && item.postId !== playingId);
    const headings = document.querySelectorAll("h1,h2,h3,h4,[role=heading]");
    for (const heading of headings) {
      if (!visible(heading) || !inActiveSlide(heading) || !collectionHeading.test(text(heading))) continue;
      if (sections.has(heading.closest(listSelector))) continue;
      for (let root = heading.parentElement, depth = 0; root && depth < 6 && root !== document.body;
        root = root.parentElement, depth++) {
        if (root.querySelectorAll("h3,h4,a[href], [data-episode-index]").length &&
          [...root.querySelectorAll("h3,h4,a[href], [data-episode-index]")].some(row => episodeHeading.test(text(row)))) {
          sections.add(root);
          break;
        }
      }
    }

    function episodeRows(section) {
      const rows = [];
      for (const node of section.querySelectorAll("h3,h4,[role=heading],[data-episode-index],a[href]")) {
        if (!visible(node)) continue;
        const heading = node.matches("h3,h4,[role=heading]") ? node : node.querySelector("h3,h4,[role=heading]");
        const label = text(heading || node);
        if (collectionHeading.test(label)) continue;
        const episode = episodeHeading.exec(label);
        const numbered = Number(node.getAttribute("data-episode-index")) || Number(episode?.[1]) || 0;
        const link = node.closest("a[href]") ?? node.querySelector("a[href]");
        if (link && !section.contains(link)) continue;
        const linkRoute = routeOf(link);
        if (link && !linkRoute) continue;
        const clipRoute = linkRoute && seriesRoute.exec(linkRoute.pathname);
        const index = numbered || Number(clipRoute?.[2]) || 0;
        if (!Number.isInteger(index) || index < 1 || index > 1e6) continue;
        if (clipRoute?.[2] && Number(clipRoute[2]) !== index) continue;
        const clickable = link || node.closest('[role="button"],button,li,[data-episode-index]');
        if (!clickable || !section.contains(clickable) || clickable === section) continue;
        const selection = clickable.querySelector(".video-playing-item");
        const selected = visible(selection) || clickable.getAttribute("aria-current") === "true";
        const title = clean(episode?.[2] || label);
        const sameTitle = new Set(preloaded.filter(item => item.title === titleKey(title)).map(item => item.postId));
        const id = postOf(clickable) || postOf(node) || (linkRoute && postRoute.exec(linkRoute.pathname)?.[1]) ||
          (selected && playingId) || (sameTitle.size === 1 && [...sameTitle][0]) || "";
        const rootIsOfficial = section.matches("#related-card-list-container.mixDetail") &&
          Boolean(clickable.closest("li.related-list-item-in-small-card"));
        if (!id && !clipRoute && !rootIsOfficial) continue;
        const seriesId = clipRoute?.[1] || seriesOf(clickable) || "";
        rows.push({ index, postId: id, title, seriesId, clickable, selected, clickTarget: link || heading || node });
      }
      return rows;
    }

    const choices = [];
    for (const section of sections) {
      const heading = [...section.querySelectorAll("h1,h2,h3,h4,[role=heading],.mix-detail-container a[href]")]
        .find(node => collectionHeading.test(text(node)));
      const rows = episodeRows(section);
      if (!rows.length) continue;
      const linkIds = new Set(rows.map(item => item.seriesId).filter(Boolean));
      if (linkIds.size > 1) continue;
      const headerLinks = new Set([...section.querySelectorAll(".mix-detail-container a[href]")]
        .map(link => routeOf(link)).filter(Boolean).map(url => seriesRoute.exec(url.pathname)?.[1]).filter(Boolean));
      if (headerLinks.size > 1) continue;
      const declaredIds = new Set([route?.[1], activeSeries, seriesOf(section),
        seriesOf(heading?.closest(".mix-detail-container")), ...headerLinks, ...linkIds].filter(Boolean));
      if (declaredIds.size !== 1) continue;
      const [seriesId] = declaredIds;
      const byIndex = new Map();
      let ambiguous = false;
      for (const row of rows) {
        const previous = byIndex.get(row.index);
        if (previous?.postId && row.postId && previous.postId !== row.postId) ambiguous = true;
        if (!previous || !previous.postId && row.postId || row.title.length > previous.title.length) {
          byIndex.set(row.index, { ...row, postId: row.postId || previous?.postId || "",
            selected: row.selected || previous?.selected });
        }
      }
      if (ambiguous) continue;
      const entries = [...byIndex.values()];
      const selected = entries.filter(row => row.selected);
      if (selected.length > 1 || (routeIndex && selected.length && selected[0].index !== routeIndex)) continue;
      const current = routeIndex ? byIndex.get(routeIndex) : selected[0] ||
        entries.find(row => playingId && row.postId === playingId);
      if (!current || playingId && current.postId && playingId !== current.postId) continue;
      const currentId = current.postId || playingId;
      const header = text(heading).match(collectionHeading)?.[1] || clean(section.getAttribute("aria-label"));
      const count = Number(section.getAttribute("data-episode-count")) ||
        Number(text(section).match(/(?:共\s*|全\s*|更新至\s*第\s*)(\d{1,6})\s*集/u)?.[1]) || 0;
      const more = [...section.querySelectorAll("button,[role=button]")].find(node =>
        visible(node) && /^(?:点击)?(?:加载|查看)更多$/u.test(text(node)));
      const exhausted = section.getAttribute("data-has-more") === "false" ||
        [...section.querySelectorAll("span,p,[role=status]")].some(node => visible(node) &&
          /^(?:(?:暂时|已经)?没有更多(?:作品|视频)?了?|暂无更多(?:作品|视频)|已经到底了)$/u.test(text(node)));
      const next = byIndex.get(current.index + 1);
      choices.push({ seriesId, title: clean(header), current: { ...current, postId: currentId }, next,
        lastListed: Math.max(...byIndex.keys()), count, more, exhausted, activeCard });
    }

    const signature = choice =>
      [choice.seriesId, choice.current.index, choice.current.postId, choice.next?.postId, choice.next?.index].join("/");
    if (new Set(choices.map(signature)).size > 1) return { status: "unavailable" };
    const choice = choices[0];
    if (choice) return { choice };

    // A folded collection toggle has to belong to the active video. Section titles,
    // descriptions and generic feed navigation are deliberately excluded.
    const foldedTab = activeCard?.querySelector("#relatedVideoCard #semiTabcompilation_card");
    const officialToggle = visible(foldedTab) && /^合集(?:\s*\d+)?$/u.test(text(foldedTab)) &&
      foldedTab.getAttribute("aria-selected") !== "true";
    const trigger = officialToggle ? foldedTab : activeCard && [...activeCard.querySelectorAll(
      '[data-e2e="feed-mix"], [data-e2e="feed-mix-button"], [data-e2e="video-collection"], button, [role="button"]'
    )].find(node => visible(node) && /^合集\s*[：:·]/u.test(text(node)) &&
      !node.closest('a[href]') && !node.querySelector('a[href]') && node.getAttribute("aria-expanded") !== "true");
    return { trigger, route };
  }

  const state = collectionData();
  if (!state.choice && state.trigger) {
    if (!(reveal && action === "inspect")) return { status: "available", available: true };
    state.trigger.click();
    return { status: "waiting", revealAttempted: true };
  }
  if (!state.choice) return { status: state.status || (state.route ? "waiting" : "unavailable") };

  const choice = state.choice;
  const episode = value => ({ postId: value.postId, index: value.index, title: value.title });
  const result = { seriesId: choice.seriesId, title: choice.title, current: episode(choice.current),
    total: choice.count || undefined };
  if (choice.next) result.next = episode(choice.next);
  if (expectedSeriesId && choice.seriesId !== expectedSeriesId ||
      expectedPostId && result.current.postId && result.current.postId !== expectedPostId ||
      expectedIndex && result.current.index !== expectedIndex) {
    return { ...result, status: "changed" };
  }
  if (!result.current.postId) return { ...result, status: "waiting" };
  if (pause && action === "inspect") choice.activeCard?.querySelector("video")?.pause();
  if (choice.next?.postId || choice.next?.title) {
    if (action !== "next") return { ...result, status: "ready" };
    const expectedNext = expectedNextPostId ? expectedNextPostId === result.next.postId :
      expectedNextIndex === result.next.index && Boolean(expectedNextTitle) &&
      titleKey(expectedNextTitle) === titleKey(result.next.title);
    if (expectedSeriesId !== result.seriesId || expectedPostId !== result.current.postId ||
        !expectedNext || (expectedNextIndex && expectedNextIndex !== result.next.index) ||
        result.next.postId === result.current.postId ||
        choice.next.clickable.matches(":disabled,[aria-disabled=true]")) {
      return { ...result, status: "changed" };
    }
    nativeClick(choice.next.clickTarget);
    return { ...result, status: "clicked" };
  }
  if (action === "next") return { ...result, status: "changed" };
  if (choice.more && !choice.next) {
    if (reveal && !choice.more.matches(":disabled,[aria-disabled=true],[aria-busy=true]")) {
      choice.more.click();
      return { ...result, status: "waiting", revealAttempted: true };
    }
    return { ...result, status: reveal ? "waiting" : "available" };
  }
  if (!choice.next && choice.lastListed === result.current.index &&
      (choice.count === result.current.index || !choice.count && choice.exhausted)) {
    return { ...result, status: "end" };
  }
  return { ...result, status: "waiting" };
}
