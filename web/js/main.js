import { api } from "./api.js?v=2";
import { createBrowseUI } from "./ui_browse.js?v=2";
import { createConnectUI } from "./ui_connect.js?v=2";
import { createNowPlayingUI } from "./ui_now_playing.js?v=2";
import { createQueueUI } from "./ui_queue.js?v=2";
import { createZonesUI } from "./ui_zones.js?v=2";

const state = {
  connection: { status: "unconfigured" },
  discoveredCores: [],
  zones: [],
  selectedZoneId: null,
  queueZoneId: null,
  queue: [],
  sseDisconnected: false,
};

function getActiveZone() {
  if (!state.zones || state.zones.length === 0) return null;
  if (state.selectedZoneId) {
    const found = state.zones.find((z) => z.zone_id === state.selectedZoneId);
    if (found) return found;
  }
  return state.zones.find((z) => z.state === "playing") || state.zones[0];
}

// Theme management (Dark -> Light -> E-Ink)
const THEMES = ["dark", "light", "eink"];
const themeIcon = document.getElementById("theme-icon");
const metaTheme = document.getElementById("meta-theme-color");

let uiReady = false;

function applyTheme(theme, notify = false) {
  const valid = THEMES.includes(theme) ? theme : "dark";
  document.documentElement.setAttribute("data-theme", valid);
  localStorage.setItem("roon_theme", valid);
  if (metaTheme) {
    metaTheme.setAttribute("content", valid === "dark" ? "#0c0c0d" : valid === "eink" ? "#ffffff" : "#f6f6f3");
  }
  if (themeIcon) {
    if (valid === "dark") {
      themeIcon.innerHTML = `<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32 1.41-1.41"/>`;
    } else if (valid === "light") {
      themeIcon.innerHTML = `<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/>`;
    } else {
      themeIcon.innerHTML = `<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>`;
    }
  }
  if (uiReady) {
    nowPlayingUI.render();
    zonesUI.render();
  }
  if (notify) {
    const names = { dark: "Dark", light: "Light", eink: "E-Ink Grayscale" };
    toast(`Theme: ${names[valid]}`);
  }
}

function toggleTheme() {
  const cur = document.documentElement.getAttribute("data-theme") || "dark";
  const next = THEMES[(THEMES.indexOf(cur) + 1) % THEMES.length];
  applyTheme(next, true);
}

applyTheme(document.documentElement.getAttribute("data-theme") || "dark");
document.getElementById("btn-theme-toggle")?.addEventListener("click", toggleTheme);
document.getElementById("btn-mobile-theme")?.addEventListener("click", toggleTheme);

// Toast helper
const toastContainer = document.getElementById("toast-container");
function toast(message, isError = false) {
  const el = document.createElement("div");
  el.className = "toast" + (isError ? " error" : "");
  el.textContent = message;
  toastContainer.appendChild(el);
  setTimeout(() => el.remove(), isError ? 4200 : 2600);
}

// Modal helpers
function openModal(id) {
  if (id === "modal-group") zonesUI.renderGroupModal();
  document.getElementById(id)?.classList.remove("hidden");
}
function closeModal(id) {
  document.getElementById(id)?.classList.add("hidden");
}
document.addEventListener("click", (e) => {
  const closer = e.target.closest("[data-close-modal]");
  if (closer) closeModal(closer.dataset.closeModal);
});

// Queue Drawer toggle
const queueDrawer = document.getElementById("queue-drawer");
const toggleQueueBtn = document.getElementById("btn-toggle-queue");
function setQueueOpen(open) {
  queueDrawer.classList.toggle("open", open);
  toggleQueueBtn.classList.toggle("active", open);
}
toggleQueueBtn.addEventListener("click", () => setQueueOpen(!queueDrawer.classList.contains("open")));
document.getElementById("btn-close-queue").addEventListener("click", () => setQueueOpen(false));

// Canvas view switching (Browse vs Zones on mobile)
function showCanvasView(name) {
  for (const v of document.querySelectorAll(".canvas-view")) {
    v.classList.toggle("active", v.id === `view-${name}`);
  }
  for (const b of document.querySelectorAll(".mobile-nav-btn")) {
    b.classList.toggle("active", b.dataset.mobileView === name);
  }
}

for (const btn of document.querySelectorAll(".mobile-nav-btn")) {
  btn.addEventListener("click", () => {
    const target = btn.dataset.mobileView;
    if (target === "stage") {
      nowPlayingUI.openStage();
      return;
    }
    if (target === "queue") {
      setQueueOpen(true);
      for (const b of document.querySelectorAll(".mobile-nav-btn")) {
        b.classList.toggle("active", b.dataset.mobileView === "queue");
      }
      return;
    }
    setQueueOpen(false);
    showCanvasView(target);
  });
}

// Shared zone selection helper
async function selectZone(id) {
  try {
    await api.selectZone(id);
    state.selectedZoneId = id;
    nowPlayingUI.render();
    zonesUI.render();
    queueUI.render();
  } catch (err) {
    toast(err.message, true);
  }
}

// Sub-modules
const connectUI = createConnectUI({ state, openModal, closeModal, toast });
const queueUI = createQueueUI({ state, getActiveZone, toast });
const zonesUI = createZonesUI({ state, getActiveZone, openModal, closeModal, toast, selectZone });
const nowPlayingUI = createNowPlayingUI({ state, getActiveZone, toast, openModal, selectZone });
const browseUI = createBrowseUI({
  state,
  getActiveZone,
  openModal,
  closeModal,
  toast,
  onShowBrowseView: () => showCanvasView("browse"),
});
uiReady = true;

document.getElementById("btn-rail-search")?.addEventListener("click", () => browseUI.focusSearch());

function renderAll() {
  connectUI.render();
  zonesUI.render();
  nowPlayingUI.render();
  queueUI.render();
}

// SSE Event Handling
function handleServerEvent(ev) {
  switch (ev.type) {
    case "snapshot":
      state.connection = ev.connection;
      state.discoveredCores = ev.discovered_cores || [];
      state.zones = ev.zones || [];
      state.selectedZoneId = ev.selected_zone_id || state.selectedZoneId;
      state.queueZoneId = ev.queue_zone_id;
      state.queue = ev.queue || [];
      renderAll();
      browseUI.onConnectionChanged();
      break;
    case "connection":
      state.connection = ev.connection;
      connectUI.render();
      browseUI.onConnectionChanged();
      break;
    case "discovered":
      state.discoveredCores = ev.cores || [];
      connectUI.render();
      break;
    case "zones":
      state.zones = ev.zones || [];
      zonesUI.render();
      nowPlayingUI.render();
      queueUI.render();
      break;
    case "seek":
      for (const upd of ev.updates || []) {
        const z = state.zones.find((item) => item.zone_id === upd.zone_id);
        if (z) {
          z.queue_time_remaining = upd.queue_time_remaining;
          if (z.now_playing) z.now_playing.seek_position = upd.seek_position;
        }
      }
      nowPlayingUI.updateSeekOnly(getActiveZone());
      break;
    case "queue":
      state.queueZoneId = ev.zone_id;
      state.queue = ev.items || [];
      queueUI.render();
      break;
  }
}

function connectEventStream() {
  const es = new EventSource("/api/events");
  es.onopen = () => {
    if (state.sseDisconnected) {
      state.sseDisconnected = false;
      connectUI.render();
    }
  };
  es.onmessage = (msg) => {
    try {
      handleServerEvent(JSON.parse(msg.data));
    } catch {}
  };
  es.onerror = () => {
    state.sseDisconnected = true;
    connectUI.render();
  };
}

// MediaSession API (ChromeOS hardware media keys)
if ("mediaSession" in navigator) {
  const bind = (action, handler) => {
    try { navigator.mediaSession.setActionHandler(action, handler); } catch {}
  };
  bind("play", () => nowPlayingUI.sendControl("play"));
  bind("pause", () => nowPlayingUI.sendControl("pause"));
  bind("stop", () => nowPlayingUI.sendControl("stop"));
  bind("previoustrack", () => nowPlayingUI.sendControl("previous"));
  bind("nexttrack", () => nowPlayingUI.sendControl("next"));
  bind("seekto", (details) => {
    const z = getActiveZone();
    if (z && details.seekTime != null) {
      api.seek(z.zone_id, details.seekTime, "absolute").catch(() => {});
    }
  });
}

// Keyboard shortcuts
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    for (const m of document.querySelectorAll(".modal:not(.hidden)")) {
      m.classList.add("hidden");
    }
    document.getElementById("mixer-popover")?.classList.add("hidden");
    if (nowPlayingUI.isStageOpen()) nowPlayingUI.closeStage();
    return;
  }

  const tag = document.activeElement?.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;

  const z = getActiveZone();
  if (e.code === "Space") {
    e.preventDefault();
    nowPlayingUI.sendControl("playpause");
  } else if (e.key === "ArrowRight" && z?.is_seek_allowed) {
    e.preventDefault();
    api.seek(z.zone_id, 10, "relative").catch(() => {});
  } else if (e.key === "ArrowLeft" && z?.is_seek_allowed) {
    e.preventDefault();
    api.seek(z.zone_id, -10, "relative").catch(() => {});
  } else if (e.key === "N" && e.shiftKey) {
    e.preventDefault();
    nowPlayingUI.sendControl("next");
  } else if (e.key === "P" && e.shiftKey) {
    e.preventDefault();
    nowPlayingUI.sendControl("previous");
  } else if (e.key === "/") {
    e.preventDefault();
    browseUI.focusSearch();
  } else if (e.key.toLowerCase() === "q") {
    e.preventDefault();
    setQueueOpen(!queueDrawer.classList.contains("open"));
  } else if (e.key.toLowerCase() === "f") {
    e.preventDefault();
    if (nowPlayingUI.isStageOpen()) nowPlayingUI.closeStage();
    else nowPlayingUI.openStage();
  } else if (e.key.toLowerCase() === "t") {
    e.preventDefault();
    toggleTheme();
  } else if (e.key.toLowerCase() === "m" && z?.outputs?.[0]?.volume) {
    e.preventDefault();
    const out = z.outputs[0];
    api.mute(out.output_id, !out.volume.is_muted).catch(() => {});
  }
});

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}

connectEventStream();
