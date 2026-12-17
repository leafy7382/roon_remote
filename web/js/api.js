export async function apiPost(path, body = {}) {
  const resp = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await resp.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { error: text };
  }
  if (!resp.ok) {
    throw new Error(data.error || `Request failed (${resp.status})`);
  }
  return data;
}

export function imageUrl(imageKey, size = "thumb") {
  if (!imageKey) return "";
  const px = size === "large" || (typeof size === "number" && size > 400) ? 640 : 320;
  return `/api/image/${encodeURIComponent(imageKey)}?scale=fit&w=${px}&h=${px}`;
}

export function formatTime(seconds) {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return "0:00";
  const s = Math.floor(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
  }
  return `${m}:${String(sec).padStart(2, "0")}`;
}

export function formatVolume(value, type) {
  if (value == null) return "";
  return type === "db" ? `${value.toFixed(1)} dB` : `${Math.round(value)}`;
}

// Tier 1: Unambiguous numbered / tempo / structural movement markers
const MOVEMENT_STRONG_RE =
  /^(?:[IVXLCDM]{1,5}(?:\.|\s+[-–—])(?:\s+|$)|[0-9]{1,2}\.(?:\s+|$)|(?:No\.\s*\d+|Act\s+[IVX0-9]+|Part\s+[IVX0-9]+|Mov(?:ement)?\s+[IVX0-9]+|Allegro|Allegretto|Adagio|Andante|Andantino|Presto|Prestissimo|Largo|Larghetto|Lento|Moderato|Maestoso|Vivace|Grave|Finale|Recitative|Recitativo|Aria|Chorus|Chorale|Choral|Introduction|Cadenza|Coda|Langsam|Lebhaft|Trauermarsch)\b)/i;

// Tier 2: Genre/Mass terms that can be EITHER a work title or a movement title
const MOVEMENT_GENRE_RE =
  /^(?:Scherzo|Prelude|Prélude|Fugue|Overture|Ouverture|Sinfonia|Sinfony|Kyrie|Gloria|Credo|Sanctus|Agnus|Menuet|Minuet|Rondo|Intermezzo|Tema|Theme|Variation|Marcia|Toccata|Sarabande|Courante|Allemande|Gigue|Bourrée|Gavotte|Passacaglia|Chaconne|Capriccio|Fantasia|Siciliana|Romanze|Romance|Nocturne|Impromptu|Etude|Étude|Waltz|Valse|Mazurka|Polonaise|Berceuse|Barcarolle)\b/i;

// Catalog / key signatures that mark a segment as a Work title rather than a movement
const WORK_META_RE =
  /\b(?:Op\.|BWV|RV|HWV|KV|K\.|Hob\.|Wq\.|PWV|TWV|LV|WoO|D\.?\s*\d|in\s+[A-G](?:[#b]|-?(?:flat|sharp))?\s+(?:major|minor)|en\s+(?:ut|do|ré|mi|fa|sol|la|si)\b)/i;

/**
 * Finds the index (>= 1) of the first movement segment in a `": "`-split classical title.
 * Checks Tier 1 (numbered/tempo) markers first so `"Composer: Gloria in D Major, RV 589: I. Gloria"`
 * keeps `"Gloria in D Major, RV 589"` inside the Work prefix instead of truncating to `"Composer"`.
 */
export function findMovementIndex(segs) {
  if (!segs || segs.length < 2) return -1;
  for (let i = 1; i < segs.length; i++) {
    if (MOVEMENT_STRONG_RE.test(segs[i])) return i;
  }
  for (let i = 1; i < segs.length; i++) {
    if (MOVEMENT_GENRE_RE.test(segs[i]) && !WORK_META_RE.test(segs[i])) return i;
  }
  return -1;
}

/** Collapses Roon's duplicate "Work: Composer: Work" prefixes into a single clean work title. */
export function cleanWorkTitle(prefixSegs) {
  if (!prefixSegs || prefixSegs.length === 0) return "";
  if (prefixSegs.length === 1) return prefixSegs[0].trim();
  const first = prefixSegs[0].trim();
  const firstLower = first.toLowerCase();
  const hasRepeat = prefixSegs.slice(1).some((s) => {
    const sl = s.trim().toLowerCase();
    return (
      sl === firstLower ||
      (firstLower.length >= 12 && sl.length >= 12 && (firstLower.startsWith(sl) || sl.startsWith(firstLower)))
    );
  });
  return hasRepeat ? first : prefixSegs.map((s) => s.trim()).join(": ");
}

/** Splits a single classical Now Playing title into `{ work, movement }` when a clear Work: Movement pattern is present. */
export function splitClassicalNowPlaying(rawTitle) {
  const title = String(rawTitle || "").trim();
  const segs = title.split(/:\s+/).filter(Boolean);
  if (segs.length < 2) return null;

  const movIdx = findMovementIndex(segs);
  if (movIdx === -1) return null;

  const work = cleanWorkTitle(segs.slice(0, movIdx));
  const movement = segs.slice(movIdx).join(": ").trim();
  if (!work || !movement || work.length < 4) return null;
  return { work, movement };
}

let sharedVolTimer = null;

export function isEinkTheme() {
  return document.documentElement.getAttribute("data-theme") === "eink";
}

export function stepOutputVolume(out, dir, toast) {
  if (!out?.volume) return;
  if (out.volume.type === "incremental") {
    api.volume(out.output_id, dir, "relative_step").catch((e) => toast(e.message, true));
    return;
  }
  const step = out.volume.type === "db" ? (out.volume.step || 1) : Math.max(out.volume.step || 1, 2);
  const cur = out.volume.value ?? 0;
  const min = out.volume.min ?? 0;
  const max = out.volume.max ?? 100;
  const next = Math.min(max, Math.max(min, cur + dir * step));
  api.volume(out.output_id, next, "absolute").catch((e) => toast(e.message, true));
}

/** Shared output volume/mute row used by the mixer popover, stage overlay, and zones grid. */
export function createOutputSliderRow(out, toast, { showMute = true } = {}) {
  const row = document.createElement("div");
  row.className = "mixer-row";

  const head = document.createElement("div");
  head.className = "mixer-row-head";
  const name = document.createElement("span");
  name.textContent = out.display_name;
  const val = document.createElement("span");
  val.className = "mono small muted";
  val.textContent = !out.volume
    ? "Fixed"
    : out.volume.is_muted
    ? "MUTED"
    : formatVolume(out.volume.value, out.volume.type);
  head.append(name, val);
  row.appendChild(head);

  if (!out.volume) return row;

  const ctrl = document.createElement("div");
  ctrl.className = "mixer-row-ctrl";

  if (out.volume.type === "incremental" || isEinkTheme()) {
    if (showMute && out.volume.type !== "incremental") {
      const muteBtn = document.createElement("button");
      muteBtn.className = "tool-btn" + (out.volume.is_muted ? " active" : "");
      muteBtn.title = "Mute / Unmute";
      muteBtn.innerHTML = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>`;
      muteBtn.addEventListener("click", () =>
        api.mute(out.output_id, !out.volume.is_muted).catch((e) => toast(e.message, true))
      );
      ctrl.appendChild(muteBtn);
    }
    for (const [label, dir] of [["−", -1], ["+", 1]]) {
      const btn = document.createElement("button");
      btn.className = isEinkTheme() ? "vol-step-btn" : "btn btn-outline btn-sm";
      btn.textContent = label;
      btn.addEventListener("click", () => stepOutputVolume(out, dir, toast));
      ctrl.appendChild(btn);
    }
  } else {
    if (showMute) {
      const muteBtn = document.createElement("button");
      muteBtn.className = "tool-btn" + (out.volume.is_muted ? " active" : "");
      muteBtn.title = "Mute / Unmute";
      muteBtn.innerHTML = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>`;
      muteBtn.addEventListener("click", () =>
        api.mute(out.output_id, !out.volume.is_muted).catch((e) => toast(e.message, true))
      );
      ctrl.appendChild(muteBtn);
    }

    const sl = document.createElement("input");
    sl.type = "range";
    sl.className = "vol-slider";
    sl.min = String(out.volume.min ?? 0);
    sl.max = String(out.volume.max ?? 100);
    sl.step = String(out.volume.step || 1);
    sl.value = String(out.volume.value ?? 0);
    sl.addEventListener("input", () => {
      val.textContent = formatVolume(Number(sl.value), out.volume.type);
      clearTimeout(sharedVolTimer);
      sharedVolTimer = setTimeout(() => {
        api.volume(out.output_id, Number(sl.value), "absolute").catch((e) => toast(e.message, true));
      }, 55);
    });
    sl.addEventListener("change", () => {
      clearTimeout(sharedVolTimer);
      api.volume(out.output_id, Number(sl.value), "absolute").catch((e) => toast(e.message, true));
    });
    ctrl.appendChild(sl);
  }

  row.appendChild(ctrl);
  return row;
}

export const api = {
  setCore: (host, port) => apiPost("/api/core", { host, port: port ? Number(port) : undefined }),
  disconnectCore: () => apiPost("/api/core/disconnect"),
  selectZone: (zone_id) => apiPost("/api/zone/select", { zone_id }),
  control: (zone_id, control) => apiPost("/api/transport/control", { zone_id, control }),
  seek: (zone_id, seconds, how = "absolute") =>
    apiPost("/api/transport/seek", { zone_id, how, seconds: Math.round(seconds) }),
  volume: (output_id, value, how = "absolute") =>
    apiPost("/api/transport/volume", { output_id, how, value }),
  mute: (output_id, mute) =>
    apiPost("/api/transport/mute", { output_id, how: mute ? "mute" : "unmute" }),
  settings: (zone_id, patch) => apiPost("/api/transport/settings", { zone_id, ...patch }),
  groupOutputs: (output_ids) => apiPost("/api/transport/group", { output_ids }),
  ungroupOutputs: (output_ids) => apiPost("/api/transport/ungroup", { output_ids }),
  playFromHere: (zone_id, queue_item_id) =>
    apiPost("/api/queue/play_from_here", { zone_id, queue_item_id }),
  browse: (payload) => apiPost("/api/browse", payload),
  browseLoad: (payload) => apiPost("/api/browse/load", payload),
};
