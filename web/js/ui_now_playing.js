import { api, createOutputSliderRow, formatTime, formatVolume, imageUrl, isEinkTheme, splitClassicalNowPlaying, stepOutputVolume } from "./api.js?v=2";

export function createNowPlayingUI({ state, getActiveZone, toast, openModal, selectZone }) {
  // Dock elements
  const dockArtWrap = document.getElementById("dock-art-wrap");
  const dockTitle = document.getElementById("dock-title");
  const dockSub = document.getElementById("dock-subtitle");
  const dockScrubFill = document.getElementById("dock-scrubber-fill");
  const dockSeek = document.getElementById("dock-seek-slider");
  const dockElapsed = document.getElementById("dock-elapsed");
  const dockTotal = document.getElementById("dock-total");
  const dockPlayIcon = document.getElementById("dock-play-icon");
  const dockZoneName = document.getElementById("dock-zone-name");
  const dockEqBars = document.getElementById("dock-eq-bars");
  const dockInlineVol = document.getElementById("dock-inline-volume");

  // Popover mixer
  const mixerBtn = document.getElementById("btn-mixer-popover");
  const mixerPopover = document.getElementById("mixer-popover");

  // Stage elements
  const stageOverlay = document.getElementById("stage-overlay");
  const stageAmbient = document.getElementById("stage-ambient");
  const stageZoneName = document.getElementById("stage-zone-name");
  const stageArtFrame = document.getElementById("stage-art-frame");
  const stageTitle = document.getElementById("stage-title");
  const stageMovement = document.getElementById("stage-movement");
  const stageArtist = document.getElementById("stage-artist");
  const stageAlbum = document.getElementById("stage-album");
  const stageScrubFill = document.getElementById("stage-scrubber-fill");
  const stageSeek = document.getElementById("stage-seek-slider");
  const stageElapsed = document.getElementById("stage-elapsed");
  const stageTotal = document.getElementById("stage-total");
  const stagePlayIcon = document.getElementById("stage-play-icon");
  const stageVolumes = document.getElementById("stage-volumes");
  const stageQueuePanel = document.getElementById("stage-queue-panel");
  const stageQueueBtn = document.getElementById("btn-stage-queue-toggle");
  const stageTabSwitch = document.getElementById("stage-tab-switch");

  let isDraggingSeek = false;
  let draggingOutputId = null;
  let lastArtKey = "__init__";
  let lastEinkSeekPaint = 0;
  let volThrottle = null;

  // Stage open / close / tab switch
  function setStageTab(tab) {
    stageOverlay.dataset.stageTab = tab;
    for (const btn of stageTabSwitch?.querySelectorAll("[data-stage-tab]") || []) {
      btn.classList.toggle("active", btn.dataset.stageTab === tab);
    }
  }

  function openStage(tab = "playing") {
    setStageTab(tab);
    stageOverlay.classList.remove("hidden");
    lastEinkSeekPaint = 0;
    render();
  }
  function closeStage() {
    stageOverlay.classList.add("hidden");
  }
  function isStageOpen() {
    return !stageOverlay.classList.contains("hidden");
  }

  document.getElementById("dock-track-trigger").addEventListener("click", () => openStage("playing"));
  document.getElementById("btn-open-stage").addEventListener("click", () => openStage("playing"));
  document.getElementById("btn-close-stage").addEventListener("click", closeStage);
  stageQueueBtn.addEventListener("click", () => {
    const isOpen = stageQueuePanel.classList.toggle("open");
    stageQueueBtn.classList.toggle("active", isOpen);
  });
  stageTabSwitch?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-stage-tab]");
    if (btn) setStageTab(btn.dataset.stageTab);
  });

  // Mixer popover toggle
  mixerBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const opening = mixerPopover.classList.contains("hidden");
    mixerPopover.classList.toggle("hidden", !opening);
    if (opening) renderMixerPopover(getActiveZone());
  });
  document.addEventListener("click", (e) => {
    if (!mixerPopover.classList.contains("hidden") && !mixerPopover.contains(e.target) && e.target !== mixerBtn) {
      mixerPopover.classList.add("hidden");
    }
  });

  // Seek binding helper (shared between dock scrubber and stage scrubber)
  function bindSeekSlider(slider, fillEl, elapsedEl) {
    slider.addEventListener("pointerdown", () => { isDraggingSeek = true; });
    slider.addEventListener("input", () => {
      const val = Number(slider.value);
      const max = Math.max(Number(slider.max) || 1, 1);
      fillEl.style.width = `${Math.min(100, (val / max) * 100)}%`;
      elapsedEl.textContent = formatTime(val);
    });
    const commit = async () => {
      isDraggingSeek = false;
      const z = getActiveZone();
      if (!z) return;
      try {
        await api.seek(z.zone_id, Number(slider.value), "absolute");
      } catch (err) {
        toast(err.message, true);
      }
    };
    slider.addEventListener("change", commit);
    slider.addEventListener("pointerup", () => { isDraggingSeek = false; });
  }
  bindSeekSlider(dockSeek, dockScrubFill, dockElapsed);
  bindSeekSlider(stageSeek, stageScrubFill, stageElapsed);

  async function sendControl(control) {
    const z = getActiveZone();
    if (!z) return;
    try {
      await api.control(z.zone_id, control);
    } catch (err) {
      toast(err.message, true);
    }
  }

  async function toggleSetting(kind) {
    const z = getActiveZone();
    if (!z || !z.settings) return;
    try {
      if (kind === "shuffle") await api.settings(z.zone_id, { shuffle: !z.settings.shuffle });
      else if (kind === "radio") await api.settings(z.zone_id, { auto_radio: !z.settings.auto_radio });
      else if (kind === "loop") {
        const next = { disabled: "loop", loop: "loop_one", loop_one: "disabled" }[z.settings.loop] || "loop";
        await api.settings(z.zone_id, { loop: next });
      }
    } catch (err) {
      toast(err.message, true);
    }
  }

  // Bind transport buttons (both dock and stage)
  for (const prefix of ["dock", "stage"]) {
    document.getElementById(`${prefix}-btn-prev`)?.addEventListener("click", () => sendControl("previous"));
    document.getElementById(`${prefix}-btn-playpause`)?.addEventListener("click", () => sendControl("playpause"));
    document.getElementById(`${prefix}-btn-next`)?.addEventListener("click", () => sendControl("next"));
    document.getElementById(`${prefix}-btn-shuffle`)?.addEventListener("click", () => toggleSetting("shuffle"));
    document.getElementById(`${prefix}-btn-loop`)?.addEventListener("click", () => toggleSetting("loop"));
    document.getElementById(`${prefix}-btn-radio`)?.addEventListener("click", () => toggleSetting("radio"));
  }
  document.getElementById("stage-btn-back15")?.addEventListener("click", () => {
    const z = getActiveZone();
    if (z?.is_seek_allowed) api.seek(z.zone_id, -15, "relative").catch((e) => toast(e.message, true));
  });
  document.getElementById("stage-btn-fwd15")?.addEventListener("click", () => {
    const z = getActiveZone();
    if (z?.is_seek_allowed) api.seek(z.zone_id, 15, "relative").catch((e) => toast(e.message, true));
  });

  function renderInlineVolume(zone) {
    const primary = zone?.outputs?.[0];
    if (!primary || !primary.volume || primary.volume.type === "incremental") {
      dockInlineVol.innerHTML = "";
      dockInlineVol.dataset.outKey = "";
      return;
    }

    const eink = isEinkTheme();
    const outKey = `${primary.output_id}|${eink ? "eink" : "std"}`;
    if (dockInlineVol.dataset.outKey !== outKey) {
      dockInlineVol.dataset.outKey = outKey;
      dockInlineVol.innerHTML = "";

      const muteBtn = document.createElement("button");
      muteBtn.className = "tool-btn vol-mute-btn";
      muteBtn.title = "Mute / Unmute (M)";
      muteBtn.innerHTML = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>`;
      muteBtn.addEventListener("click", () => {
        const cur = getActiveZone()?.outputs?.find((o) => o.output_id === primary.output_id);
        if (cur?.volume) api.mute(cur.output_id, !cur.volume.is_muted).catch((e) => toast(e.message, true));
      });

      const readout = document.createElement("span");
      readout.className = "vol-num mono";

      if (eink) {
        const dn = document.createElement("button");
        dn.className = "vol-step-btn";
        dn.textContent = "−";
        dn.title = "Volume down";
        dn.addEventListener("click", () => {
          const cur = getActiveZone()?.outputs?.find((o) => o.output_id === primary.output_id);
          if (cur) stepOutputVolume(cur, -1, toast);
        });
        const up = document.createElement("button");
        up.className = "vol-step-btn";
        up.textContent = "+";
        up.title = "Volume up";
        up.addEventListener("click", () => {
          const cur = getActiveZone()?.outputs?.find((o) => o.output_id === primary.output_id);
          if (cur) stepOutputVolume(cur, 1, toast);
        });
        dockInlineVol.append(muteBtn, dn, readout, up);
      } else {
        const slider = document.createElement("input");
        slider.type = "range";
        slider.className = "vol-slider";

        slider.addEventListener("pointerdown", () => { draggingOutputId = primary.output_id; });
        slider.addEventListener("pointerup", () => { draggingOutputId = null; });
        slider.addEventListener("blur", () => { draggingOutputId = null; });
        slider.addEventListener("input", () => {
          const v = Number(slider.value);
          readout.textContent = formatVolume(v, primary.volume.type);
          clearTimeout(volThrottle);
          volThrottle = setTimeout(() => {
            api.volume(primary.output_id, v, "absolute").catch((e) => toast(e.message, true));
          }, 55);
        });
        slider.addEventListener("change", () => {
          draggingOutputId = null;
          clearTimeout(volThrottle);
          api.volume(primary.output_id, Number(slider.value), "absolute").catch((e) => toast(e.message, true));
        });
        dockInlineVol.append(muteBtn, slider, readout);
      }
    }

    const slider = dockInlineVol.querySelector(".vol-slider");
    const readout = dockInlineVol.querySelector(".vol-num");
    const muteBtn = dockInlineVol.querySelector(".vol-mute-btn");
    if (slider && draggingOutputId !== primary.output_id) {
      slider.min = String(primary.volume.min ?? 0);
      slider.max = String(primary.volume.max ?? 100);
      slider.step = String(primary.volume.step || 1);
      slider.value = String(primary.volume.value ?? 0);
    }
    if (readout && draggingOutputId !== primary.output_id) {
      readout.textContent = primary.volume.is_muted ? "MUTE" : formatVolume(primary.volume.value, primary.volume.type);
    }
    if (muteBtn) muteBtn.classList.toggle("active", Boolean(primary.volume.is_muted));
  }

  function renderOutputSliders(container, zone) {
    if (!zone || !zone.outputs || zone.outputs.length === 0) {
      container.innerHTML = `<div class="muted small">No active outputs.</div>`;
      return;
    }
    container.innerHTML = "";
    for (const out of zone.outputs) {
      container.appendChild(createOutputSliderRow(out, toast));
    }
  }

  function renderMixerPopover(zone) {
    mixerPopover.innerHTML = "";
    const head = document.createElement("div");
    head.style.display = "flex";
    head.style.justifyContent = "space-between";
    head.style.alignItems = "center";
    head.innerHTML = `<span class="rail-label" style="padding:0">OUTPUTS &amp; ZONES</span>`;
    const grpBtn = document.createElement("button");
    grpBtn.className = "btn btn-outline btn-sm";
    grpBtn.textContent = "Group…";
    grpBtn.addEventListener("click", () => {
      mixerPopover.classList.add("hidden");
      openModal("modal-group");
    });
    head.appendChild(grpBtn);
    mixerPopover.appendChild(head);

    const slidersWrap = document.createElement("div");
    slidersWrap.className = "stack-form";
    renderOutputSliders(slidersWrap, zone);
    mixerPopover.appendChild(slidersWrap);

    if (state.zones && state.zones.length > 1) {
      const divider = document.createElement("div");
      divider.style.borderTop = "1px solid var(--line)";
      divider.style.paddingTop = "10px";
      divider.innerHTML = `<div class="rail-label" style="padding:0 0 6px">SWITCH ZONE</div>`;
      for (const z of state.zones) {
        const b = document.createElement("button");
        b.className = "rail-zone-btn" + (zone && z.zone_id === zone.zone_id ? " active" : "");
        b.innerHTML = `<span class="rail-zone-name"></span>`;
        b.querySelector(".rail-zone-name").textContent = z.display_name;
        if (z.state === "playing") {
          const eq = document.createElement("span");
          eq.className = "eq-bars";
          eq.innerHTML = "<i></i><i></i><i></i>";
          b.appendChild(eq);
        }
        b.addEventListener("click", async () => {
          await selectZone(z.zone_id);
          mixerPopover.classList.add("hidden");
        });
        divider.appendChild(b);
      }
      mixerPopover.appendChild(divider);
    }
  }

  // Subtle dominant color wash on Stage from album cover (zero deps via 16x16 canvas)
  function sampleAmbientColor(imgEl) {
    try {
      const canvas = document.createElement("canvas");
      canvas.width = 16;
      canvas.height = 16;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(imgEl, 0, 0, 16, 16);
      const data = ctx.getImageData(0, 0, 16, 16).data;
      let r = 0, g = 0, b = 0, n = 0;
      for (let i = 0; i < data.length; i += 4) {
        const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
        if (lum < 20 || lum > 240) continue;
        r += data[i];
        g += data[i + 1];
        b += data[i + 2];
        n++;
      }
      if (n > 0) {
        r = Math.round(r / n);
        g = Math.round(g / n);
        b = Math.round(b / n);
        stageAmbient.style.background = `radial-gradient(circle at 50% 34%, rgb(${r}, ${g}, ${b}), transparent 66%)`;
      } else {
        stageAmbient.style.background = "none";
      }
    } catch {
      stageAmbient.style.background = "none";
    }
  }

  function updateSeekOnly(zone, force = false) {
    // On E-Ink displays, throttle 1 Hz live seek ticks to every 15s to avoid constant flashes/ghosting
    if (!force && isEinkTheme() && !isDraggingSeek) {
      const now = Date.now();
      if (now - lastEinkSeekPaint < 15000) return;
      lastEinkSeekPaint = now;
    }

    const np = zone?.now_playing;
    const len = np?.length ?? 0;
    const pos = np?.seek_position ?? 0;
    const canSeek = Boolean(zone && zone.is_seek_allowed && len > 0);
    const pct = len > 0 ? Math.min(100, Math.max(0, (pos / len) * 100)) : 0;

    for (const [slider, fill, elEl, totEl] of [
      [dockSeek, dockScrubFill, dockElapsed, dockTotal],
      [stageSeek, stageScrubFill, stageElapsed, stageTotal],
    ]) {
      slider.max = String(Math.max(len, 1));
      slider.disabled = !canSeek;
      if (!isDraggingSeek) {
        slider.value = String(Math.min(Math.max(pos, 0), Math.max(len, 1)));
        fill.style.width = `${pct}%`;
        elEl.textContent = formatTime(pos);
      }
      totEl.textContent = formatTime(len);
    }
  }

  function render() {
    const zone = getActiveZone();
    const np = zone?.now_playing;
    const isPlaying = zone?.state === "playing";

    const title = np?.three_line?.line1 || np?.two_line?.line1 || np?.one_line?.line1 || (zone ? "Nothing playing" : "No zone selected");
    const artist = np?.three_line?.line2 || np?.two_line?.line2 || "";
    const album = np?.three_line?.line3 || "";
    const imgKey = np?.image_key || "";
    const classical = np ? splitClassicalNowPlaying(title) : null;

    if (classical) {
      dockTitle.textContent = classical.movement;
      dockSub.textContent = artist ? `${classical.work} · ${artist}` : classical.work;
      stageTitle.textContent = classical.work;
      stageMovement.textContent = classical.movement;
      stageMovement.classList.remove("hidden");
    } else {
      dockTitle.textContent = title;
      dockSub.textContent = artist ? (album ? `${artist} — ${album}` : artist) : (zone?.display_name || "Select a zone");
      stageTitle.textContent = title;
      stageMovement.textContent = "";
      stageMovement.classList.add("hidden");
    }
    dockZoneName.textContent = zone?.display_name || "No zone";
    dockEqBars.classList.toggle("hidden", !isPlaying);

    stageZoneName.textContent = zone?.display_name || "No zone";
    stageArtist.textContent = artist;
    stageAlbum.textContent = album;

    if (lastArtKey !== imgKey) {
      lastArtKey = imgKey;
      if (imgKey) {
        const small = document.createElement("img");
        small.src = imageUrl(imgKey, "thumb");
        small.alt = title;
        dockArtWrap.innerHTML = "";
        dockArtWrap.appendChild(small);

        const large = document.createElement("img");
        large.src = imageUrl(imgKey, "large");
        large.alt = title;
        large.addEventListener("load", () => sampleAmbientColor(large));
        stageArtFrame.innerHTML = "";
        stageArtFrame.appendChild(large);
      } else {
        dockArtWrap.innerHTML = `<div class="dock-art-placeholder">♪</div>`;
        stageArtFrame.innerHTML = `<div class="stage-art-empty">${zone ? "Queue idle" : "No zone selected"}</div>`;
        stageAmbient.style.background = "none";
      }
    }

    updateSeekOnly(zone, true);

    const playSvg = isPlaying
      ? `<path d="M6 5h4v14H6zm8 0h4v14h-4z"/>`
      : `<path d="M8 5v14l11-7z"/>`;
    dockPlayIcon.innerHTML = playSvg;
    stagePlayIcon.innerHTML = playSvg;

    const loopMode = zone?.settings?.loop || "disabled";
    for (const prefix of ["dock", "stage"]) {
      const prev = document.getElementById(`${prefix}-btn-prev`);
      const pp = document.getElementById(`${prefix}-btn-playpause`);
      const next = document.getElementById(`${prefix}-btn-next`);
      const shuf = document.getElementById(`${prefix}-btn-shuffle`);
      const lp = document.getElementById(`${prefix}-btn-loop`);
      const rad = document.getElementById(`${prefix}-btn-radio`);
      if (prev) prev.disabled = !zone?.is_previous_allowed;
      if (next) next.disabled = !zone?.is_next_allowed;
      if (pp) pp.disabled = !(zone && (zone.is_play_allowed || zone.is_pause_allowed));
      if (shuf) shuf.classList.toggle("active", Boolean(zone?.settings?.shuffle));
      if (rad) rad.classList.toggle("active", Boolean(zone?.settings?.auto_radio));
      if (lp) {
        lp.classList.toggle("active", loopMode !== "disabled");
        lp.title = `Repeat: ${loopMode}`;
      }
    }

    renderInlineVolume(zone);
    if (isStageOpen()) renderOutputSliders(stageVolumes, zone);
    if (!mixerPopover.classList.contains("hidden")) renderMixerPopover(zone);
    updateMediaSession(zone, title, artist, album, imgKey, isPlaying);
  }

  function updateMediaSession(zone, title, artist, album, imgKey, isPlaying) {
    if (!("mediaSession" in navigator)) return;
    if (!zone || !zone.now_playing) {
      navigator.mediaSession.playbackState = "none";
      return;
    }
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title,
        artist,
        album,
        artwork: imgKey
          ? [
              { src: imageUrl(imgKey, "thumb"), sizes: "320x320", type: "image/jpeg" },
              { src: imageUrl(imgKey, "large"), sizes: "640x640", type: "image/jpeg" },
            ]
          : [],
      });
      navigator.mediaSession.playbackState = isPlaying ? "playing" : "paused";
      if (zone.now_playing.length && zone.now_playing.seek_position != null) {
        navigator.mediaSession.setPositionState?.({
          duration: Math.max(zone.now_playing.length, 1),
          playbackRate: 1,
          position: Math.min(Math.max(zone.now_playing.seek_position, 0), zone.now_playing.length),
        });
      }
    } catch {}
  }

  return { render, updateSeekOnly, sendControl, openStage, closeStage, isStageOpen };
}
