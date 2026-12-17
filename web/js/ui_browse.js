import { api, imageUrl } from "./api.js?v=2";

const PAGE_SIZE = 72;
const BULK_PAGE_SIZE = 500;
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function createBrowseUI({ state, getActiveZone, openModal, closeModal, toast, onShowBrowseView }) {
  const viewEl = document.getElementById("view-browse");
  const railNav = document.getElementById("hierarchy-nav");
  const mobileStrip = document.getElementById("mobile-hierarchy-strip");
  const searchForm = document.getElementById("browse-search-form");
  const searchInput = document.getElementById("browse-search-input");
  const backBtn = document.getElementById("btn-browse-back");
  const homeBtn = document.getElementById("btn-browse-home");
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

  const viewAutoBtn = document.getElementById("btn-view-auto");
  const viewListBtn = document.getElementById("btn-view-list");

  const promptForm = document.getElementById("prompt-form");
  const promptTitle = document.getElementById("modal-prompt-title");
  const promptLabel = document.getElementById("prompt-label");
  const promptInput = document.getElementById("prompt-input");
  const promptSubmitBtn = document.getElementById("prompt-submit-btn");

  const sessionKey = `web-${Math.random().toString(36).slice(2, 10)}`;
  let currentHierarchy = "browse";
  let currentList = null;
  let currentItems = [];
  let isNavigating = false;
  let isLoadingMore = false;
  let hasInitialized = false;
  let pendingPromptItem = null;
  let layoutMode = localStorage.getItem("roon_browse_layout") || "auto";

  // Album sort & instant filter state
  let albumSort = localStorage.getItem("roon_album_sort") || "title_asc";
  let albumFilter = "";
  let allIndexLoaded = false;
  let allIndexLoading = false;
  let processedItems = null; // non-null when client-side sorted/filtered over the full list
  let renderedCount = 0;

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

  // Active render mode state for incremental infinite-scroll appends
  let renderedWrap = null;
  let renderedUseGrid = false;
  let renderedShowHero = false;
  let renderedRowCounter = 0;

  function isAlbumListView() {
    return (
      state.connection?.status === "connected" &&
      currentList &&
      !currentList.image_key &&
      currentList.title === "Albums"
    );
  }

  function needsFullIndex() {
    return isAlbumListView() && (albumSort !== "title_asc" || albumFilter.length > 0);
  }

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

  // Sort & filter controls (clicking Random always reshuffles; clicking Title/Artist flips direction)
  sortGroup.addEventListener("click", async (e) => {
    const btn = e.target.closest(".sort-btn[data-sort-kind]");
    if (!btn) return;
    const kind = btn.dataset.sortKind;
    if (kind === "random") {
      albumSort = "random";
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
  homeBtn.addEventListener("click", () => navigate({ pop_all: true }));
  refreshBtn.addEventListener("click", () => navigate({ refresh_list: true }));

  // E-Ink book-style instant page turns (zero smooth-scroll ghosting)
  document.getElementById("btn-eink-prev-page")?.addEventListener("click", () => {
    if (!viewEl) return;
    viewEl.scrollTop = Math.max(0, viewEl.scrollTop - Math.floor(viewEl.clientHeight * 0.85));
  });
  document.getElementById("btn-eink-next-page")?.addEventListener("click", () => {
    if (!viewEl) return;
    viewEl.scrollTop += Math.floor(viewEl.clientHeight * 0.85);
    checkNearBottom();
  });

  // Seamless infinite scroll (passive scroll listener + IntersectionObserver, 700px preload margin)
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
    if (processedItems !== null) {
      return renderedCount < processedItems.length;
    }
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
    try {
      const top = await api.browse(browsePayload({ pop_all: true }));
      if (top.action === "list") {
        const loaded = await api.browseLoad(
          browsePayload({ level: top.list?.level ?? 0, offset: 0, count: 20 })
        );
        const promptItem = (loaded.items || []).find((it) => it.input_prompt);
        if (promptItem && promptItem.item_key) {
          await navigate({ item_key: promptItem.item_key, input: query });
        } else {
          currentList = loaded.list || top.list;
          currentItems = loaded.items || [];
          allIndexLoaded = true;
          processedItems = null;
          renderList();
        }
      }
    } catch (err) {
      toast(err.message, true);
    }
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
      case "random":
        for (let i = out.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [out[i], out[j]] = [out[j], out[i]];
        }
        break;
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
    if (append && renderedWrap && incoming.length > 0) {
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
    const row = document.createElement(isHeader ? "div" : "button");
    row.className = "list-row" + (isHeader ? " header-row" : "");
    if (!isHeader) {
      renderedRowCounter++;
      row.addEventListener("click", () => handleItemClick(item));

      if (renderedShowHero && !item.image_key) {
        const idxEl = document.createElement("span");
        idxEl.className = "row-idx mono";
        idxEl.textContent = String(renderedRowCounter).padStart(2, "0");
        row.appendChild(idxEl);
      } else if (item.image_key) {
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

    if (!isHeader) {
      const end = document.createElement("span");
      end.className = "row-end mono";
      end.textContent = item.hint === "action" ? "PLAY" : item.hint === "action_list" ? "•••" : "→";
      row.appendChild(end);
    }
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
      containerEl.innerHTML = `<div class="empty-state">Connect to a Roon Core to explore your library.</div>`;
      return;
    }

    const list = currentList;
    titleEl.textContent = list?.title || "Explore";
    const showAlbumsBar = isAlbumListView();
    subbarEl.classList.toggle("hidden", !showAlbumsBar);
    if (showAlbumsBar) {
      syncSortButtons();
      if (filterInput.value !== albumFilter) filterInput.value = albumFilter;
    }

    const activeSource = processedItems !== null ? processedItems : currentItems;
    countEl.textContent =
      processedItems !== null && albumFilter
        ? `${processedItems.length} / ${list?.count ?? currentItems.length}`
        : list && list.count > 0
        ? `${list.count}`
        : "";
    backBtn.disabled = !list || (list.level ?? 0) === 0;

    let displayItems = processedItems !== null ? activeSource.slice(0, PAGE_SIZE) : activeSource;
    renderedCount = displayItems.length;

    renderedShowHero = Boolean(list && list.image_key && (list.level ?? 0) > 0);
    if (renderedShowHero) {
      let primaryAction = null;
      if (
        displayItems.length > 0 &&
        displayItems[0].item_key &&
        !displayItems[0].image_key &&
        /^play\b/i.test(displayItems[0].title || "")
      ) {
        primaryAction = displayItems[0];
        displayItems = displayItems.slice(1);
      }

      heroEl.innerHTML = "";
      const img = document.createElement("img");
      img.className = "hero-art";
      img.src = imageUrl(list.image_key, "thumb");
      img.alt = list.title || "";

      const meta = document.createElement("div");
      meta.className = "hero-meta";

      const kicker = document.createElement("div");
      kicker.className = "hero-kicker mono";
      kicker.textContent = list.hint === "action_list" ? "ACTIONS" : `${list.count} ITEM${list.count === 1 ? "" : "S"}`;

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
        const playBtn = document.createElement("button");
        playBtn.className = "btn btn-primary";
        playBtn.innerHTML = `<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><path d="M8 5v14l11-7z"/></svg><span></span>`;
        playBtn.querySelector("span").textContent = primaryAction.title;
        playBtn.addEventListener("click", () => handleItemClick(primaryAction));
        actions.appendChild(playBtn);
        meta.appendChild(actions);
      }

      heroEl.append(img, meta);
      heroEl.classList.remove("hidden");
    } else {
      heroEl.classList.add("hidden");
      heroEl.innerHTML = "";
    }

    if (displayItems.length === 0) {
      containerEl.innerHTML = `<div class="empty-state">${albumFilter && showAlbumsBar ? `No albums match "${albumFilter}".` : "No items in this view."}</div>`;
      return;
    }

    const isActionList = list?.hint === "action_list";
    const imageCount = displayItems.filter((it) => Boolean(it.image_key)).length;
    renderedUseGrid =
      layoutMode === "auto" &&
      !isActionList &&
      !renderedShowHero &&
      displayItems.length > 0 &&
      imageCount >= Math.ceil(displayItems.length * 0.6) &&
      displayItems.every((it) => it.hint !== "header");

    containerEl.innerHTML = "";
    renderedWrap = document.createElement("div");
    renderedWrap.className = renderedUseGrid ? "browse-grid" : "browse-table";
    appendItemsToDom(displayItems);
    containerEl.appendChild(renderedWrap);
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
