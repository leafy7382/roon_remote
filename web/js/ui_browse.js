import { api, cleanWorkTitle, findMovementIndex, imageUrl } from "./api.js?v=2";

const PAGE_SIZE = 72;
const BULK_PAGE_SIZE = 500;
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Strips leading track numbers ("1. ", "03. ", or multi-disc "1-1 ", "2-14 ") so our index column doesn't double-number. */
function splitTrackNumber(title) {
  const s = String(title || "");
  const single = s.match(/^(\d{1,3})\.\s+(.+)$/);
  if (single) return { num: single[1].padStart(2, "0"), cleanTitle: single[2] };
  const multi = s.match(/^(\d{1,2})-(\d{1,3})\s+(.+)$/);
  if (multi) return { num: `${multi[1]}-${multi[2].padStart(2, "0")}`, cleanTitle: multi[3] };
  return { num: null, cleanTitle: s };
}

function splitCredits(sub) {
  return String(sub || "")
    .split(/,\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Order-insensitive credit intersection across all movements of a work: hoists shared ensemble to the work header and leaves only soloist differences per movement. */
function extractWorkCredits(run) {
  const creditLists = run.map((c) => splitCredits(c.item.subtitle));
  if (!creditLists.some((l) => l.length > 0)) {
    return {
      headerSubtitle: `${run.length} movements`,
      movementSubtitles: run.map(() => ""),
    };
  }

  const lowerSets = creditLists.map((l) => new Set(l.map((x) => x.toLowerCase())));
  const commonList = [];
  const commonLower = new Set();
  for (const name of creditLists[0]) {
    const low = name.toLowerCase();
    if (!commonLower.has(low) && lowerSets.every((s) => s.has(low))) {
      commonLower.add(low);
      commonList.push(name);
    }
  }

  const headerSubtitle =
    commonList.length > 0
      ? `${run.length} movements · ${commonList.join(", ")}`
      : `${run.length} movements`;

  const movementSubtitles = creditLists.map((list) =>
    list.filter((name) => !commonLower.has(name.toLowerCase())).join(", ")
  );

  return { headerSubtitle, movementSubtitles };
}

function parseWorkCandidate(item) {
  if (item.hint !== "action_list" || !item.item_key || item.image_key) return null;
  const { num, cleanTitle } = splitTrackNumber(item.title);
  const segs = cleanTitle
    .split(/:\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (segs.length < 2) return null;

  const movIdx = findMovementIndex(segs);
  const prefix = movIdx >= 1 ? segs.slice(0, movIdx) : segs.slice(0, -1);
  const key = prefix.map((s) => s.toLowerCase()).join("\u0000");
  return { item, num, cleanTitle, segs, movIdx, prefix, key };
}

/**
 * Groups runs of >=2 consecutive classical movements sharing an identical work prefix
 * into structured Work blocks. Leaves single-movement / non-classical tracks untouched.
 */
function groupClassicalTracks(items) {
  const blocks = [];
  let workCount = 0;
  let groupedTrackCount = 0;
  let standaloneTrackCount = 0;
  let i = 0;

  while (i < items.length) {
    const first = parseWorkCandidate(items[i]);
    if (!first) {
      if (items[i].hint === "action_list" && items[i].item_key && !items[i].image_key) {
        standaloneTrackCount++;
      }
      blocks.push({ type: "item", item: items[i] });
      i++;
      continue;
    }

    const run = [first];
    let j = i + 1;
    while (j < items.length) {
      const next = parseWorkCandidate(items[j]);
      if (!next) break;
      const sameKey = next.key === first.key;
      const sameRootWork =
        first.prefix.length === 1 &&
        next.movIdx === -1 &&
        next.segs[0].toLowerCase() === first.prefix[0].toLowerCase();
      if (!sameKey && !sameRootWork) break;
      run.push(next);
      j++;
    }

    if (run.length >= 2) {
      const minLen = Math.min(...run.map((c) => c.segs.length));
      let commonK = 1;
      while (commonK < minLen - 1) {
        const ref = run[0].segs[commonK].toLowerCase();
        if (run.every((c) => c.segs[commonK].toLowerCase() === ref)) {
          commonK++;
        } else {
          break;
        }
      }

      const workTitle = cleanWorkTitle(run[0].segs.slice(0, commonK));
      const { headerSubtitle, movementSubtitles } = extractWorkCredits(run);

      const movements = run.map((c, idx) => ({
        item: c.item,
        num: c.num,
        movementTitle: c.segs.slice(commonK).join(": "),
        subtitle: movementSubtitles[idx],
      }));

      blocks.push({
        type: "work",
        workTitle,
        subtitle: headerSubtitle,
        movements,
      });
      workCount++;
      groupedTrackCount += movements.length;
      i = j;
    } else {
      standaloneTrackCount++;
      blocks.push({ type: "item", item: items[i] });
      i++;
    }
  }

  return { blocks, workCount, groupedTrackCount, standaloneTrackCount };
}

function stableRandomRank(item, seed) {
  const key = `${item.image_key || ""}\0${item.title || ""}\0${item.subtitle || ""}`;
  let h = (2166136261 ^ seed) >>> 0;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

export function createBrowseUI({ state, getActiveZone, openModal, closeModal, toast, onShowBrowseView }) {
  const viewEl = document.getElementById("view-browse");
  const railNav = document.getElementById("hierarchy-nav");
  const mobileStrip = document.getElementById("mobile-hierarchy-strip");
  const searchForm = document.getElementById("browse-search-form");
  const searchInput = document.getElementById("browse-search-input");
  const backBtn = document.getElementById("btn-browse-back");
  const refreshBtn = document.getElementById("btn-browse-refresh");
  const titleEl = document.getElementById("browse-title");
  const countEl = document.getElementById("browse-count");
  const heroEl = document.getElementById("browse-hero");
  const subbarEl = document.getElementById("browse-subbar");
  const filterInput = document.getElementById("album-filter-input");
  const filterStatus = document.getElementById("album-filter-status");
  const sortGroup = document.getElementById("album-sort-group");
  const containerEl = document.getElementById("browse-container");
  const sentinelEl = document.getElementById("browse-sentinel");

  const layoutSegmented = document.getElementById("view-layout-segmented");
  const viewAutoBtn = document.getElementById("btn-view-auto");
  const viewListBtn = document.getElementById("btn-view-list");

  const promptForm = document.getElementById("prompt-form");
  const promptTitle = document.getElementById("modal-prompt-title");
  const promptLabel = document.getElementById("prompt-label");
  const promptInput = document.getElementById("prompt-input");
  const promptSubmitBtn = document.getElementById("prompt-submit-btn");

  const actionSheetModal = document.getElementById("modal-actions");
  const actionSheetTitle = document.getElementById("modal-actions-title");
  const actionSheetSub = document.getElementById("modal-actions-sub");
  const actionSheetList = document.getElementById("modal-actions-list");

  const sessionKey = `web-${Math.random().toString(36).slice(2, 10)}`;
  let currentHierarchy = "browse";
  let currentList = null;
  let currentItems = [];
  let isNavigating = false;
  let isLoadingMore = false;
  let isActionBusy = false;
  let hasInitialized = false;
  let pendingPromptItem = null;
  let activeActionSheet = null; // { baseLevel, pushedLevel, label }
  let layoutMode = localStorage.getItem("roon_browse_layout") || "auto";

  // Album sort & instant filter state
  let albumSort = localStorage.getItem("roon_album_sort") || "title_asc";
  let randomSeed = Number(localStorage.getItem("roon_album_random_seed"));
  if (!Number.isFinite(randomSeed) || randomSeed <= 0) {
    randomSeed = ((Math.random() * 0xffffffff) >>> 0) || 1;
    localStorage.setItem("roon_album_random_seed", String(randomSeed));
  }
  let albumFilter = "";
  let allIndexLoaded = false;
  let allIndexLoading = false;
  let processedItems = null;
  let renderedCount = 0;

  // Active render mode state for incremental infinite-scroll appends
  let renderedWrap = null;
  let renderedUseGrid = false;
  let renderedShowHero = false;
  let renderedRowCounter = 0;

  function isAlbumListView() {
    return (
      state.connection?.status === "connected" &&
      currentHierarchy !== "search" &&
      currentList &&
      !currentList.image_key &&
      currentList.title === "Albums"
    );
  }

  function needsFullIndex() {
    return isAlbumListView() && (albumSort !== "title_asc" || albumFilter.length > 0);
  }

  function syncSortButtons() {
    for (const btn of sortGroup.querySelectorAll(".sort-btn")) {
      const kind = btn.dataset.sortKind;
      const isTitle = kind === "title" && (albumSort === "title_asc" || albumSort === "title_desc");
      const isArtist = kind === "artist" && (albumSort === "artist_asc" || albumSort === "artist_desc");
      const isRand = kind === "random" && albumSort === "random";
      btn.classList.toggle("active", isTitle || isArtist || isRand);
      const dir = btn.querySelector(".sort-dir");
      if (dir) {
        if (isTitle) dir.textContent = albumSort === "title_asc" ? "↑" : "↓";
        else if (isArtist) dir.textContent = albumSort === "artist_asc" ? "↑" : "↓";
        else dir.textContent = "";
      }
    }
  }
  syncSortButtons();

  function syncLayoutButtons() {
    viewAutoBtn.classList.toggle("active", layoutMode === "auto");
    viewListBtn.classList.toggle("active", layoutMode === "list");
  }
  syncLayoutButtons();

  viewAutoBtn.addEventListener("click", () => {
    layoutMode = "auto";
    localStorage.setItem("roon_browse_layout", layoutMode);
    syncLayoutButtons();
    renderList();
  });
  viewListBtn.addEventListener("click", () => {
    layoutMode = "list";
    localStorage.setItem("roon_browse_layout", layoutMode);
    syncLayoutButtons();
    renderList();
  });

  // Sort & filter controls (clicking Random reshuffles via a new seed; navigation preserves the current seed)
  sortGroup.addEventListener("click", async (e) => {
    const btn = e.target.closest(".sort-btn[data-sort-kind]");
    if (!btn) return;
    const kind = btn.dataset.sortKind;
    if (kind === "random") {
      albumSort = "random";
      let nextSeed = ((Math.random() * 0xffffffff) >>> 0) || 1;
      if (nextSeed === randomSeed) nextSeed = ((nextSeed + 1) >>> 0) || 1;
      randomSeed = nextSeed;
      localStorage.setItem("roon_album_random_seed", String(randomSeed));
    } else if (kind === "title") {
      albumSort = albumSort === "title_asc" ? "title_desc" : "title_asc";
    } else if (kind === "artist") {
      albumSort = albumSort === "artist_asc" ? "artist_desc" : "artist_asc";
    }
    localStorage.setItem("roon_album_sort", albumSort);
    syncSortButtons();
    await applyAlbumSortAndFilter();
  });

  let filterTimer = null;
  filterInput.addEventListener("input", () => {
    albumFilter = filterInput.value.trim();
    clearTimeout(filterTimer);
    filterTimer = setTimeout(() => applyAlbumSortAndFilter(), 120);
  });

  function onHierarchyClick(e) {
    const btn = e.target.closest("[data-hierarchy]");
    if (!btn) return;
    onShowBrowseView?.();
    setHierarchy(btn.dataset.hierarchy);
    navigate({ pop_all: true });
  }
  railNav?.addEventListener("click", onHierarchyClick);
  mobileStrip?.addEventListener("click", onHierarchyClick);

  backBtn.addEventListener("click", () => navigate({ pop_levels: 1 }));
  refreshBtn.addEventListener("click", () => navigate({ refresh_list: true }));

  // E-Ink book-style instant page turns
  document.getElementById("btn-eink-prev-page")?.addEventListener("click", () => {
    if (!viewEl) return;
    viewEl.scrollTop = Math.max(0, viewEl.scrollTop - Math.floor(viewEl.clientHeight * 0.85));
  });
  document.getElementById("btn-eink-next-page")?.addEventListener("click", () => {
    if (!viewEl) return;
    viewEl.scrollTop += Math.floor(viewEl.clientHeight * 0.85);
    checkNearBottom();
  });

  // Action Sheet close handlers (always restore Roon browse stack level on cancel)
  document.addEventListener("click", (e) => {
    if (e.target.closest("[data-close-action-sheet]")) {
      cancelActionSheet();
    }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && activeActionSheet) {
      cancelActionSheet();
    }
  });

  // Seamless infinite scroll
  function checkNearBottom() {
    if (!viewEl || !hasMoreItems()) return;
    if (viewEl.scrollTop + viewEl.clientHeight >= viewEl.scrollHeight - 700) {
      maybeLoadMore();
    }
  }
  viewEl?.addEventListener("scroll", checkNearBottom, { passive: true });

  const observer = new IntersectionObserver(
    (entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        maybeLoadMore();
      }
    },
    { root: viewEl, rootMargin: "0px 0px 700px 0px" }
  );
  observer.observe(sentinelEl);

  function hasMoreItems() {
    if (state.connection?.status !== "connected") return false;
    if (processedItems !== null) return renderedCount < processedItems.length;
    const total = currentList?.count ?? 0;
    return currentItems.length > 0 && currentItems.length < total;
  }

  async function maybeLoadMore() {
    if (isNavigating || isLoadingMore || allIndexLoading || !hasMoreItems()) return;
    isLoadingMore = true;
    try {
      if (processedItems !== null) {
        const nextSlice = processedItems.slice(renderedCount, renderedCount + PAGE_SIZE);
        renderedCount += nextSlice.length;
        appendItemsToDom(nextSlice);
      } else {
        await loadPage(currentItems.length, true);
      }
    } catch (err) {
      toast(err.message, true);
    } finally {
      isLoadingMore = false;
      queueMicrotask(checkNearBottom);
    }
  }

  function browsePayload(extra = {}) {
    const zone = getActiveZone();
    return {
      hierarchy: currentHierarchy,
      multi_session_key: sessionKey,
      ...(zone ? { zone_or_output_id: zone.zone_id } : {}),
      ...extra,
    };
  }

  /** Safely restores Roon's server-side browse stack to `baseLevel` without touching UI state. */
  async function restoreBrowseLevel(baseLevel, lastResp = null) {
    try {
      let curLevel = null;
      if (lastResp?.action === "list" && lastResp.list?.level != null) {
        curLevel = lastResp.list.level;
      } else {
        const probe = await api.browse(browsePayload({ refresh_list: true }));
        curLevel = probe?.list?.level ?? baseLevel;
      }
      if (curLevel > baseLevel) {
        await api.browse(browsePayload({ pop_levels: curLevel - baseLevel }));
      }
    } catch {
      // Best-effort cleanup
    }
  }

  /** Opens an item_key at `baseLevel`, automatically refreshing its key from `baseLevel` if Roon rotated keys. */
  async function openItemAtLevel(item, baseLevel) {
    try {
      return await api.browse(browsePayload({ item_key: item.item_key }));
    } catch (err) {
      const idx = currentItems.indexOf(item);
      if (idx < 0) throw err;
      const reloaded = await api.browseLoad(
        browsePayload({ level: baseLevel, offset: idx, count: 1 })
      );
      const fresh = reloaded.items?.[0];
      if (!fresh?.item_key) throw err;
      item.item_key = fresh.item_key;
      return await api.browse(browsePayload({ item_key: fresh.item_key }));
    }
  }

  /** Opens an action_list item, finds a matching action via `matcherFn`, executes it, and restores `baseLevel`. */
  async function execItemAction(item, matcherFn, baseLevel) {
    const res = await openItemAtLevel(item, baseLevel);
    if (res.action === "message") {
      return { executed: true, res };
    }
    if (res.action !== "list" || !res.list) {
      return { executed: false, res };
    }
    const loaded = await api.browseLoad(
      browsePayload({ level: res.list.level, offset: 0, count: 25 })
    );
    const actions = loaded.items || [];
    const target = matcherFn(actions);
    if (!target || !target.item_key) {
      return { executed: false, actions, res };
    }
    const execRes = await api.browse(browsePayload({ item_key: target.item_key }));
    await restoreBrowseLevel(baseLevel, execRes);
    return { executed: true, target, res: execRes };
  }

  /** Executes a 1-tap playback action ("play" or "queue") on an action_list item without leaving the page. */
  async function runQuickAction(item, intent, displayLabel) {
    if (!item?.item_key || isActionBusy || isNavigating) return;
    if (!getActiveZone()) {
      toast("Select a playback zone first", true);
      return;
    }
    isActionBusy = true;
    const baseLevel = currentList?.level ?? 0;
    const matcher =
      intent === "queue"
        ? (actions) =>
            actions.find((a) => /^queue$/i.test(a.title || "")) ||
            actions.find((a) => /^add to queue$/i.test(a.title || "")) ||
            actions.find((a) => /^add next$/i.test(a.title || ""))
        : (actions) =>
            actions.find((a) => /^play now$/i.test(a.title || "")) ||
            actions.find((a) => /^play from here$/i.test(a.title || "")) ||
            actions.find((a) => a.hint === "action");
    try {
      const result = await execItemAction(item, matcher, baseLevel);
      if (!result.executed && result.actions && result.res?.list) {
        // Fallback: show Action Sheet if expected quick action isn't offered
        isActionBusy = false;
        showActionSheetUI(
          displayLabel || item.title,
          item.subtitle,
          result.actions,
          baseLevel,
          result.res.list.level
        );
        return;
      }
      if (!result.executed) return;

      const execRes = result.res;
      if (execRes?.action === "message" && execRes.message) {
        toast(execRes.message, Boolean(execRes.is_error));
      } else {
        const cleanName = splitTrackNumber(displayLabel || item.title).cleanTitle;
        toast(intent === "queue" ? `Queued: ${cleanName}` : `Playing: ${cleanName}`);
      }
    } catch (err) {
      await restoreBrowseLevel(baseLevel);
      toast(err.message, true);
    } finally {
      isActionBusy = false;
    }
  }

  /** Plays or queues all movements of a grouped classical work in order without leaving the page. */
  async function runWorkAction(movements, intent, workTitle) {
    if (!movements?.length || isActionBusy || isNavigating) return;
    if (!getActiveZone()) {
      toast("Select a playback zone first", true);
      return;
    }
    isActionBusy = true;
    const baseLevel = currentList?.level ?? 0;
    const findPlayNow = (actions) =>
      actions.find((a) => /^play now$/i.test(a.title || "")) ||
      actions.find((a) => /^play from here$/i.test(a.title || "")) ||
      actions.find((a) => a.hint === "action");
    const findAddNext = (actions) =>
      actions.find((a) => /^add next$/i.test(a.title || "")) ||
      actions.find((a) => /^queue$/i.test(a.title || "")) ||
      actions.find((a) => /^add to queue$/i.test(a.title || ""));
    const findQueue = (actions) =>
      actions.find((a) => /^queue$/i.test(a.title || "")) ||
      actions.find((a) => /^add to queue$/i.test(a.title || "")) ||
      actions.find((a) => /^add next$/i.test(a.title || ""));

    try {
      let completed = 0;
      if (intent === "queue") {
        for (let i = 0; i < movements.length; i++) {
          const r = await execItemAction(movements[i].item, findQueue, baseLevel);
          if (!r.executed && r.res?.list) {
            await restoreBrowseLevel(baseLevel, r.res);
          }
          if (r.executed) completed++;
        }
        toast(
          completed > 0
            ? `Queued: ${workTitle} (${completed} movement${completed === 1 ? "" : "s"})`
            : `Could not queue ${workTitle}`,
          completed === 0
        );
      } else {
        // Play movement 1 immediately, then insert remaining movements in reverse via Add Next so they play in order
        const first = await execItemAction(movements[0].item, findPlayNow, baseLevel);
        if (!first.executed && first.res?.list) {
          await restoreBrowseLevel(baseLevel, first.res);
        }
        if (first.executed) completed++;

        const playedFromHere = Boolean(first.target && /^play from here$/i.test(first.target.title || ""));
        if (first.executed && !playedFromHere) {
          for (let i = movements.length - 1; i >= 1; i--) {
            const r = await execItemAction(movements[i].item, findAddNext, baseLevel);
            if (!r.executed && r.res?.list) {
              await restoreBrowseLevel(baseLevel, r.res);
            }
            if (r.executed) completed++;
          }
        }
        toast(
          completed > 0
            ? `Playing: ${workTitle} (${completed} movement${completed === 1 ? "" : "s"})`
            : `Could not play ${workTitle}`,
          completed === 0
        );
      }
    } catch (err) {
      await restoreBrowseLevel(baseLevel);
      toast(err.message, true);
    } finally {
      isActionBusy = false;
    }
  }

  /** Opens the floating Action Sheet modal for any Roon action_list without navigating away. */
  async function openActionSheet(item, overrideTitle = null, overrideSub = null) {
    if (!item?.item_key || isActionBusy || isNavigating) return;
    isActionBusy = true;
    const baseLevel = currentList?.level ?? 0;
    try {
      const res = await openItemAtLevel(item, baseLevel);
      if (res.action === "message") {
        toast(res.message || "Done", Boolean(res.is_error));
        return;
      }
      if (res.action !== "list" || !res.list) return;

      const loaded = await api.browseLoad(
        browsePayload({ level: res.list.level, offset: 0, count: 25 })
      );
      const title = overrideTitle || splitTrackNumber(item.title).cleanTitle;
      const sub = overrideSub ?? item.subtitle ?? "";
      showActionSheetUI(title, sub, loaded.items || [], baseLevel, res.list.level);
    } catch (err) {
      await restoreBrowseLevel(baseLevel);
      toast(err.message, true);
    } finally {
      isActionBusy = false;
    }
  }

  function showActionSheetUI(title, subtitle, actions, baseLevel, pushedLevel) {
    activeActionSheet = { baseLevel, pushedLevel, label: title };
    actionSheetTitle.textContent = title || "Actions";
    actionSheetSub.textContent = subtitle || "";
    actionSheetSub.classList.toggle("hidden", !subtitle);
    actionSheetList.innerHTML = "";

    for (const act of actions) {
      if (!act.item_key) continue;
      const btn = document.createElement("button");
      const isPrimary = /^play now$/i.test(act.title || "");
      btn.className = `btn action-sheet-btn ${isPrimary ? "btn-primary" : "btn-outline"}`;
      btn.textContent = act.title;
      btn.addEventListener("click", () => executeSheetAction(act));
      actionSheetList.appendChild(btn);
    }

    actionSheetModal.classList.remove("hidden");
  }

  async function executeSheetAction(act) {
    const ctx = activeActionSheet;
    if (!ctx || isActionBusy) return;
    activeActionSheet = null;
    actionSheetModal.classList.add("hidden");
    isActionBusy = true;
    try {
      const execRes = await api.browse(browsePayload({ item_key: act.item_key }));
      await restoreBrowseLevel(ctx.baseLevel, execRes);
      if (execRes.action === "message" && execRes.message) {
        toast(execRes.message, Boolean(execRes.is_error));
      } else {
        toast(`${act.title}: ${ctx.label}`);
      }
    } catch (err) {
      await restoreBrowseLevel(ctx.baseLevel);
      toast(err.message, true);
    } finally {
      isActionBusy = false;
    }
  }

  async function cancelActionSheet() {
    const ctx = activeActionSheet;
    if (!ctx) return;
    activeActionSheet = null;
    actionSheetModal.classList.add("hidden");
    await restoreBrowseLevel(ctx.baseLevel);
  }

  searchForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const query = searchInput.value.trim();
    if (!query) return;
    if (state.connection?.status !== "connected") {
      toast("Connect to a Roon Core before searching", true);
      return;
    }
    onShowBrowseView?.();
    setHierarchy("search");
    await navigate({ pop_all: true, input: query });
  });

  promptForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!pendingPromptItem) return;
    const itemKey = pendingPromptItem.item_key;
    const val = promptInput.value;
    pendingPromptItem = null;
    closeModal("modal-prompt");
    await navigate({ item_key: itemKey, input: val });
  });

  function setHierarchy(h) {
    currentHierarchy = h;
    for (const el of document.querySelectorAll("[data-hierarchy]")) {
      el.classList.toggle("active", el.dataset.hierarchy === h);
    }
  }

  async function ensureFullAlbumIndex() {
    const total = currentList?.count ?? 0;
    if (allIndexLoaded || currentItems.length >= total) {
      allIndexLoaded = true;
      return;
    }
    if (allIndexLoading) return;
    allIndexLoading = true;
    filterStatus.textContent = `Indexing ${currentItems.length}/${total}…`;
    try {
      const level = currentList?.level ?? 0;
      const targetHierarchy = currentHierarchy;
      let offset = currentItems.length;
      const combined = [...currentItems];
      while (offset < total) {
        if (currentHierarchy !== targetHierarchy || (currentList?.level ?? 0) !== level) {
          return;
        }
        const res = await api.browseLoad(
          browsePayload({ level, offset, count: BULK_PAGE_SIZE })
        );
        const chunk = res.items || [];
        if (chunk.length === 0) break;
        combined.push(...chunk);
        offset += chunk.length;
        filterStatus.textContent = `Indexing ${Math.min(offset, total)}/${total}…`;
      }
      currentItems = combined;
      allIndexLoaded = true;
    } catch (err) {
      toast(err.message, true);
    } finally {
      allIndexLoading = false;
      filterStatus.textContent = "";
    }
  }

  function sortItems(items, mode) {
    const out = [...items];
    switch (mode) {
      case "title_desc":
        out.sort((a, b) => collator.compare(b.title || "", a.title || ""));
        break;
      case "artist_asc":
        out.sort(
          (a, b) =>
            collator.compare(a.subtitle || "\uffff", b.subtitle || "\uffff") ||
            collator.compare(a.title || "", b.title || "")
        );
        break;
      case "artist_desc":
        out.sort(
          (a, b) =>
            collator.compare(b.subtitle || "", a.subtitle || "") ||
            collator.compare(a.title || "", b.title || "")
        );
        break;
      case "random": {
        const ranks = new Map();
        for (const it of out) ranks.set(it, stableRandomRank(it, randomSeed));
        out.sort(
          (a, b) => (ranks.get(a) - ranks.get(b)) || collator.compare(a.title || "", b.title || "")
        );
        break;
      }
      default:
        break;
    }
    return out;
  }

  async function applyAlbumSortAndFilter() {
    if (!isAlbumListView()) {
      processedItems = null;
      return;
    }
    if (!needsFullIndex()) {
      processedItems = null;
      filterStatus.textContent = "";
      renderList();
      return;
    }

    await ensureFullAlbumIndex();
    if (!isAlbumListView()) return;

    let list = currentItems;
    if (albumFilter) {
      const q = albumFilter.toLowerCase();
      list = list.filter(
        (it) =>
          (it.title || "").toLowerCase().includes(q) ||
          (it.subtitle || "").toLowerCase().includes(q)
      );
    }
    processedItems = sortItems(list, albumSort);
    filterStatus.textContent = albumFilter ? `${processedItems.length} / ${currentItems.length}` : "";
    renderList();
    viewEl?.scrollTo({ top: 0, behavior: "instant" });
  }

  async function navigate(opts = {}) {
    if (state.connection?.status !== "connected") return;
    if (isNavigating) return;
    if (activeActionSheet) {
      activeActionSheet = null;
      actionSheetModal.classList.add("hidden");
    }
    isNavigating = true;
    try {
      const res = await api.browse(browsePayload(opts));
      if (res.action === "message") {
        toast(res.message || "Done", Boolean(res.is_error));
      } else if (res.action === "list") {
        currentList = res.list;
        allIndexLoaded = false;
        processedItems = null;
        await loadPage(0, false);
        if (needsFullIndex()) {
          await applyAlbumSortAndFilter();
        }
        viewEl?.scrollTo({ top: 0, behavior: "instant" });
      } else if (res.action === "replace_item" || res.action === "remove_item") {
        allIndexLoaded = false;
        processedItems = null;
        await loadPage(0, false);
        if (needsFullIndex()) {
          await applyAlbumSortAndFilter();
        }
      }
    } catch (err) {
      toast(err.message, true);
    } finally {
      isNavigating = false;
    }
  }

  async function loadPage(offset, append) {
    const res = await api.browseLoad(
      browsePayload({ level: currentList?.level ?? 0, offset, count: PAGE_SIZE })
    );
    if (res.list) currentList = res.list;
    const incoming = res.items || [];
    if (append && renderedShowHero && incoming.length > 0) {
      // Re-group full album tracklist cleanly across page boundaries (e.g. large classical box sets)
      currentItems = [...currentItems, ...incoming];
      renderedCount = currentItems.length;
      renderList();
    } else if (append && renderedWrap && incoming.length > 0) {
      currentItems = [...currentItems, ...incoming];
      renderedCount = currentItems.length;
      appendItemsToDom(incoming);
    } else if (append) {
      currentItems = [...currentItems, ...incoming];
      renderedCount = currentItems.length;
    } else {
      currentItems = incoming;
      if (currentItems.length >= (currentList?.count ?? 0)) {
        allIndexLoaded = true;
      }
      renderList();
    }
  }

  function buildTrackRowElement(item, opts = {}) {
    renderedRowCounter++;
    const split = splitTrackNumber(item.title);
    const num = opts.overrideNum !== undefined ? opts.overrideNum : split.num;
    const displayTitle = opts.overrideTitle !== undefined ? opts.overrideTitle : split.cleanTitle;
    const displaySub = opts.overrideSub !== undefined ? opts.overrideSub : item.subtitle || "";
    const sheetSub = opts.sheetSub !== undefined ? opts.sheetSub : item.subtitle;

    const row = document.createElement("div");
    row.className = opts.isMovement ? "list-row track-row movement-row" : "list-row track-row";

    const playBtn = document.createElement("button");
    playBtn.className = "list-row-btn";
    playBtn.title = `Play "${displayTitle}" now`;
    playBtn.addEventListener("click", () => runQuickAction(item, "play", displayTitle));

    if (item.image_key) {
      const img = document.createElement("img");
      img.className = "row-thumb";
      img.loading = "lazy";
      img.decoding = "async";
      img.src = imageUrl(item.image_key, "thumb");
      img.alt = "";
      playBtn.appendChild(img);
    } else if (renderedShowHero || num) {
      const idxEl = document.createElement("span");
      idxEl.className = "row-idx mono";
      const numSpan = document.createElement("span");
      numSpan.className = "row-idx-num";
      numSpan.textContent = num || String(renderedRowCounter).padStart(2, "0");
      const playHint = document.createElement("span");
      playHint.className = "row-play-hint";
      playHint.textContent = "▶";
      idxEl.append(numSpan, playHint);
      playBtn.appendChild(idxEl);
    } else {
      const glyph = document.createElement("span");
      glyph.className = "row-glyph";
      glyph.textContent = "▶";
      playBtn.appendChild(glyph);
    }

    const main = document.createElement("div");
    main.className = "row-main";
    const t1 = document.createElement("div");
    t1.className = "row-title";
    t1.textContent = displayTitle;
    main.appendChild(t1);
    if (displaySub) {
      const t2 = document.createElement("div");
      t2.className = "row-sub";
      t2.textContent = displaySub;
      main.appendChild(t2);
    }
    playBtn.appendChild(main);

    const moreBtn = document.createElement("button");
    moreBtn.className = "row-more-btn";
    moreBtn.title = "More playback options";
    moreBtn.setAttribute("aria-label", `More options for ${displayTitle}`);
    moreBtn.textContent = "•••";
    moreBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      openActionSheet(item, displayTitle, sheetSub);
    });

    row.append(playBtn, moreBtn);
    return row;
  }

  function buildWorkGroupElement(block) {
    const group = document.createElement("section");
    group.className = "work-group";

    const header = document.createElement("div");
    header.className = "work-header";

    const meta = document.createElement("div");
    meta.className = "work-header-meta";

    const title = document.createElement("div");
    title.className = "work-title";
    title.textContent = block.workTitle;
    meta.appendChild(title);

    if (block.subtitle) {
      const sub = document.createElement("div");
      sub.className = "work-sub";
      sub.textContent = block.subtitle;
      meta.appendChild(sub);
    }

    const actions = document.createElement("div");
    actions.className = "work-actions";

    const playBtn = document.createElement("button");
    playBtn.className = "btn btn-primary btn-sm";
    playBtn.innerHTML = `<svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor"><path d="M8 5v14l11-7z"/></svg><span>Play Work</span>`;
    playBtn.addEventListener("click", () => runWorkAction(block.movements, "play", block.workTitle));

    const queueBtn = document.createElement("button");
    queueBtn.className = "btn btn-outline btn-sm";
    queueBtn.textContent = "+ Queue";
    queueBtn.addEventListener("click", () => runWorkAction(block.movements, "queue", block.workTitle));

    actions.append(playBtn, queueBtn);
    header.append(meta, actions);
    group.appendChild(header);

    const table = document.createElement("div");
    table.className = "browse-table work-movements";
    for (const mov of block.movements) {
      table.appendChild(
        buildTrackRowElement(mov.item, {
          isMovement: true,
          overrideNum: mov.num,
          overrideTitle: mov.movementTitle,
          overrideSub: mov.subtitle,
          sheetSub: mov.item.subtitle ? `${block.workTitle} · ${mov.item.subtitle}` : block.workTitle,
        })
      );
    }
    group.appendChild(table);
    return group;
  }

  /** Renders a single-movement work at the exact same Level-1 hierarchy as multi-movement works on mixed classical albums. */
  function buildPeerSingleWorkElement(item) {
    renderedRowCounter++;
    const { num, cleanTitle } = splitTrackNumber(item.title);
    const trackNum = num || String(renderedRowCounter).padStart(2, "0");

    const section = document.createElement("section");
    section.className = "work-peer-single";

    const row = document.createElement("div");
    row.className = "list-row track-row";

    const playBtn = document.createElement("button");
    playBtn.className = "list-row-btn";
    playBtn.title = `Play "${cleanTitle}" now`;
    playBtn.addEventListener("click", () => runQuickAction(item, "play", cleanTitle));

    const main = document.createElement("div");
    main.className = "row-main";

    const t1 = document.createElement("div");
    t1.className = "row-title";
    t1.textContent = cleanTitle;
    main.appendChild(t1);

    const t2 = document.createElement("div");
    t2.className = "row-sub";
    const numSpan = document.createElement("span");
    numSpan.className = "work-track-num";
    numSpan.textContent = trackNum;
    t2.appendChild(numSpan);
    if (item.subtitle) {
      t2.appendChild(document.createTextNode(item.subtitle));
    }
    main.appendChild(t2);
    playBtn.appendChild(main);

    const moreBtn = document.createElement("button");
    moreBtn.className = "row-more-btn";
    moreBtn.title = "More playback options";
    moreBtn.setAttribute("aria-label", `More options for ${cleanTitle}`);
    moreBtn.textContent = "•••";
    moreBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      openActionSheet(item, cleanTitle, item.subtitle);
    });

    row.append(playBtn, moreBtn);
    section.appendChild(row);
    return section;
  }

  function buildItemElement(item) {
    if (renderedUseGrid) {
      const tile = document.createElement("button");
      tile.className = "cover-tile";
      tile.addEventListener("click", () => handleItemClick(item));

      const artWrap = document.createElement("div");
      artWrap.className = "cover-img-wrap";
      const img = document.createElement("img");
      img.className = "cover-img";
      img.loading = "lazy";
      img.decoding = "async";
      img.alt = item.title;
      img.src = item.image_key ? imageUrl(item.image_key, "thumb") : "/icon.svg";
      artWrap.appendChild(img);

      const title = document.createElement("div");
      title.className = "cover-title";
      title.textContent = item.title;

      tile.append(artWrap, title);
      if (item.subtitle) {
        const sub = document.createElement("div");
        sub.className = "cover-sub";
        sub.textContent = item.subtitle;
        tile.appendChild(sub);
      }
      return tile;
    }

    const isHeader = item.hint === "header";
    if (isHeader) {
      const row = document.createElement("div");
      row.className = "list-row header-row";
      row.textContent = item.title;
      return row;
    }

    // Playable track / action_list row: 1-tap Play Now + dedicated ••• Action Sheet button
    if (item.hint === "action_list" && item.item_key) {
      return buildTrackRowElement(item);
    }

    // Standard navigable list row or direct action row
    const row = document.createElement("button");
    row.className = "list-row";
    row.addEventListener("click", () => handleItemClick(item));

    if (item.image_key) {
      const img = document.createElement("img");
      img.className = "row-thumb";
      img.loading = "lazy";
      img.decoding = "async";
      img.src = imageUrl(item.image_key, "thumb");
      img.alt = "";
      row.appendChild(img);
    } else {
      const glyph = document.createElement("span");
      glyph.className = "row-glyph";
      glyph.textContent = item.hint === "action" ? "▶" : item.input_prompt ? "⌕" : "—";
      row.appendChild(glyph);
    }

    const main = document.createElement("div");
    main.className = "row-main";
    const t1 = document.createElement("div");
    t1.className = "row-title";
    t1.textContent = item.title;
    main.appendChild(t1);
    if (item.subtitle) {
      const t2 = document.createElement("div");
      t2.className = "row-sub";
      t2.textContent = item.subtitle;
      main.appendChild(t2);
    }
    row.appendChild(main);

    const end = document.createElement("span");
    end.className = "row-end mono";
    end.textContent = item.hint === "action" ? "PLAY" : "→";
    row.appendChild(end);
    return row;
  }

  function appendItemsToDom(items) {
    if (!renderedWrap) return;
    const frag = document.createDocumentFragment();
    for (const item of items) {
      frag.appendChild(buildItemElement(item));
    }
    renderedWrap.appendChild(frag);
  }

  function renderList() {
    renderedWrap = null;
    renderedRowCounter = 0;

    if (state.connection?.status !== "connected") {
      titleEl.textContent = "Explore";
      countEl.textContent = "";
      backBtn.disabled = true;
      heroEl.classList.add("hidden");
      subbarEl.classList.add("hidden");
      layoutSegmented?.classList.add("hidden");
      containerEl.innerHTML = `<div class="empty-state">Connect to a Roon Core to explore your library.</div>`;
      return;
    }

    const list = currentList;
    const showAlbumsBar = isAlbumListView();
    subbarEl.classList.toggle("hidden", !showAlbumsBar);
    if (showAlbumsBar) {
      syncSortButtons();
      if (filterInput.value !== albumFilter) filterInput.value = albumFilter;
    }

    const activeSource = processedItems !== null ? processedItems : currentItems;
    let displayItems = processedItems !== null ? activeSource.slice(0, PAGE_SIZE) : activeSource;
    renderedCount = displayItems.length;

    // Detect leading "Play Album" / "Play Playlist" / "Play Artist" action_list item
    let primaryAction = null;
    if (
      (list?.level ?? 0) > 0 &&
      displayItems.length > 0 &&
      displayItems[0].item_key &&
      displayItems[0].hint === "action_list" &&
      !displayItems[0].image_key &&
      /^play\b/i.test(displayItems[0].title || "")
    ) {
      primaryAction = displayItems[0];
      displayItems = displayItems.slice(1);
    }

    renderedShowHero = Boolean(list && (list.level ?? 0) > 0 && (list.image_key || primaryAction));
    const effectiveCount = Math.max(0, (list?.count ?? currentItems.length) - (primaryAction ? 1 : 0));
    const classicalGroup = renderedShowHero ? groupClassicalTracks(displayItems) : null;

    titleEl.textContent =
      list?.subtitle && !renderedShowHero
        ? `${list.title} — ${list.subtitle}`
        : list?.title || "Explore";
    countEl.textContent =
      processedItems !== null && albumFilter
        ? `${processedItems.length} / ${list?.count ?? currentItems.length}`
        : effectiveCount > 0
        ? `${effectiveCount}`
        : "";
    backBtn.disabled = !list || (list.level ?? 0) === 0;

    if (renderedShowHero) {
      heroEl.innerHTML = "";
      if (list.image_key) {
        const img = document.createElement("img");
        img.className = "hero-art";
        img.src = imageUrl(list.image_key, "thumb");
        img.alt = list.title || "";
        heroEl.appendChild(img);
      }

      const meta = document.createElement("div");
      meta.className = "hero-meta";

      const kicker = document.createElement("div");
      kicker.className = "hero-kicker mono";
      if (primaryAction) {
        const noun = primaryAction.title.replace(/^play\s+/i, "").toUpperCase() || "COLLECTION";
        if (classicalGroup && classicalGroup.workCount > 0) {
          const allGrouped = classicalGroup.standaloneTrackCount === 0 && classicalGroup.groupedTrackCount === displayItems.length;
          const totalWorks = classicalGroup.workCount + classicalGroup.standaloneTrackCount;
          const unit = allGrouped
            ? `MOVEMENT${effectiveCount === 1 ? "" : "S"}`
            : `TRACK${effectiveCount === 1 ? "" : "S"}`;
          kicker.textContent = `${noun} · ${totalWorks} WORK${
            totalWorks === 1 ? "" : "S"
          } · ${effectiveCount} ${unit}`;
        } else {
          const unit =
            noun === "COMPOSER"
              ? `WORK${effectiveCount === 1 ? "" : "S"}`
              : noun === "ARTIST"
              ? `ALBUM${effectiveCount === 1 ? "" : "S"}`
              : `TRACK${effectiveCount === 1 ? "" : "S"}`;
          kicker.textContent = `${noun} · ${effectiveCount} ${unit}`;
        }
      } else {
        kicker.textContent = `${effectiveCount} ITEM${effectiveCount === 1 ? "" : "S"}`;
      }

      const h1 = document.createElement("h1");
      h1.className = "hero-title";
      h1.textContent = list.title || "";
      meta.append(kicker, h1);

      if (list.subtitle) {
        const sub = document.createElement("div");
        sub.className = "hero-sub";
        sub.textContent = list.subtitle;
        meta.appendChild(sub);
      }

      if (primaryAction) {
        const actions = document.createElement("div");
        actions.className = "hero-actions";

        const playNowBtn = document.createElement("button");
        playNowBtn.className = "btn btn-primary";
        playNowBtn.innerHTML = `<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><path d="M8 5v14l11-7z"/></svg><span>Play Now</span>`;
        playNowBtn.addEventListener("click", () => runQuickAction(primaryAction, "play", list.title));

        const queueBtn = document.createElement("button");
        queueBtn.className = "btn btn-outline";
        queueBtn.textContent = "+ Queue";
        queueBtn.addEventListener("click", () => runQuickAction(primaryAction, "queue", list.title));

        const moreBtn = document.createElement("button");
        moreBtn.className = "btn btn-outline";
        moreBtn.title = "More playback options";
        moreBtn.setAttribute("aria-label", "More playback options");
        moreBtn.textContent = "•••";
        moreBtn.addEventListener("click", () => openActionSheet(primaryAction, list.title, list.subtitle));

        actions.append(playNowBtn, queueBtn, moreBtn);
        meta.appendChild(actions);
      }

      heroEl.appendChild(meta);
      heroEl.classList.remove("hidden");
    } else {
      heroEl.classList.add("hidden");
      heroEl.innerHTML = "";
    }

    if (displayItems.length === 0) {
      layoutSegmented?.classList.add("hidden");
      containerEl.innerHTML = `<div class="empty-state">${albumFilter && showAlbumsBar ? `No albums match "${albumFilter}".` : "No items in this view."}</div>`;
      return;
    }

    const isActionList = list?.hint === "action_list";
    const imageCount = displayItems.filter((it) => Boolean(it.image_key)).length;
    const canUseGrid =
      !isActionList &&
      !renderedShowHero &&
      displayItems.length > 0 &&
      imageCount >= Math.ceil(displayItems.length * 0.6) &&
      displayItems.every((it) => it.hint !== "header");

    layoutSegmented?.classList.toggle("hidden", !canUseGrid);
    renderedUseGrid = canUseGrid && layoutMode === "auto";

    containerEl.innerHTML = "";
    if (classicalGroup && classicalGroup.workCount > 0 && !renderedUseGrid) {
      renderedWrap = document.createElement("div");
      renderedWrap.className = "browse-works";
      let pendingTable = null;
      for (const block of classicalGroup.blocks) {
        if (block.type === "work") {
          pendingTable = null;
          renderedWrap.appendChild(buildWorkGroupElement(block));
        } else if (block.item.hint === "action_list" && block.item.item_key && !block.item.image_key) {
          pendingTable = null;
          renderedWrap.appendChild(buildPeerSingleWorkElement(block.item));
        } else {
          if (!pendingTable) {
            pendingTable = document.createElement("div");
            pendingTable.className = "browse-table";
            renderedWrap.appendChild(pendingTable);
          }
          pendingTable.appendChild(buildItemElement(block.item));
        }
      }
      containerEl.appendChild(renderedWrap);
    } else {
      renderedWrap = document.createElement("div");
      renderedWrap.className = renderedUseGrid ? "browse-grid" : "browse-table";
      appendItemsToDom(displayItems);
      containerEl.appendChild(renderedWrap);
    }
    queueMicrotask(checkNearBottom);
  }

  function handleItemClick(item) {
    if (!item.item_key) return;
    if (item.input_prompt) {
      pendingPromptItem = item;
      promptTitle.textContent = item.title || "Input";
      promptLabel.textContent = (item.input_prompt.prompt || "Enter value").toUpperCase();
      promptInput.type = item.input_prompt.is_password ? "password" : "text";
      promptInput.value = item.input_prompt.value || "";
      promptSubmitBtn.textContent = item.input_prompt.action || "Submit";
      openModal("modal-prompt");
      setTimeout(() => promptInput.focus(), 30);
      return;
    }
    if (item.hint === "action_list") {
      openActionSheet(item);
      return;
    }
    navigate({ item_key: item.item_key });
  }

  function onConnectionChanged() {
    if (state.connection?.status === "connected") {
      if (!hasInitialized) {
        hasInitialized = true;
        navigate({ pop_all: true });
      }
    } else {
      hasInitialized = false;
      currentList = null;
      currentItems = [];
      processedItems = null;
      allIndexLoaded = false;
      renderList();
    }
  }

  function focusSearch() {
    onShowBrowseView?.();
    searchInput.focus();
    searchInput.select();
  }

  return { onConnectionChanged, renderList, focusSearch };
}
