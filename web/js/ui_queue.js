import { api, formatTime, imageUrl, splitClassicalNowPlaying } from "./api.js?v=2";

export function createQueueUI({ state, getActiveZone, toast }) {
  const drawerList = document.getElementById("queue-list");
  const stageList = document.getElementById("stage-queue-list");
  const metaEl = document.getElementById("queue-meta");
  const badgeEl = document.getElementById("queue-count-badge");
  const stageCountMobile = document.getElementById("stage-queue-count");
  const stageCountDesktop = document.getElementById("stage-queue-count-desktop");

  function buildQueueFragment(zone, items) {
    const frag = document.createDocumentFragment();
    items.forEach((item, idx) => {
      const btn = document.createElement("button");
      btn.className = "queue-row" + (idx === 0 ? " is-first" : "");
      btn.title = "Play from here";
      btn.addEventListener("click", async () => {
        try {
          await api.playFromHere(zone.zone_id, item.queue_item_id);
        } catch (err) {
          toast(err.message, true);
        }
      });

      if (item.image_key) {
        const img = document.createElement("img");
        img.className = "row-thumb";
        img.loading = "lazy";
        img.decoding = "async";
        img.src = imageUrl(item.image_key, "thumb");
        img.alt = "";
        btn.appendChild(img);
      } else {
        const ph = document.createElement("span");
        ph.className = "row-glyph";
        ph.textContent = "♪";
        btn.appendChild(ph);
      }

      const main = document.createElement("div");
      main.className = "row-main";
      const rawTitle = item.three_line?.line1 || item.two_line?.line1 || item.one_line?.line1 || "Track";
      const classical = splitClassicalNowPlaying(rawTitle);
      const artist = item.three_line?.line2 || item.two_line?.line2 || "";
      const album = item.three_line?.line3 || "";

      const t1 = document.createElement("div");
      t1.className = "row-title";
      t1.textContent = classical ? classical.movement : rawTitle;
      const t2 = document.createElement("div");
      t2.className = "row-sub";
      t2.textContent = classical
        ? artist
          ? `${classical.work} · ${artist}`
          : classical.work
        : album
        ? `${artist} · ${album}`
        : artist;
      main.append(t1, t2);

      const dur = document.createElement("span");
      dur.className = "queue-dur mono";
      dur.textContent = item.length ? formatTime(item.length) : "";

      btn.append(main, dur);
      frag.appendChild(btn);
    });
    return frag;
  }

  function render() {
    const zone = getActiveZone();
    const items = state.queue || [];

    const countLabel = items.length > 0 ? (items.length > 99 ? "99+" : String(items.length)) : "";
    if (countLabel) {
      badgeEl.textContent = countLabel;
      badgeEl.classList.remove("hidden");
    } else {
      badgeEl.classList.add("hidden");
    }
    if (stageCountMobile) stageCountMobile.textContent = countLabel ? `(${countLabel})` : "";
    if (stageCountDesktop) stageCountDesktop.textContent = countLabel ? `(${countLabel})` : "";

    if (!zone) {
      metaEl.textContent = "No zone selected";
      drawerList.innerHTML = `<div class="empty-state">Select a zone to view its queue.</div>`;
      if (stageList) stageList.innerHTML = `<div class="empty-state">Queue is empty.</div>`;
      return;
    }

    metaEl.textContent = `${zone.display_name} · ${items.length} track${items.length === 1 ? "" : "s"}`;
    if (items.length === 0) {
      drawerList.innerHTML = `<div class="empty-state">Queue is empty.</div>`;
      if (stageList) stageList.innerHTML = `<div class="empty-state">Queue is empty.</div>`;
      return;
    }

    drawerList.innerHTML = "";
    drawerList.appendChild(buildQueueFragment(zone, items));

    if (stageList) {
      stageList.innerHTML = "";
      stageList.appendChild(buildQueueFragment(zone, items));
    }
  }

  return { render };
}
