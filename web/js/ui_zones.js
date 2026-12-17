import { api, createOutputSliderRow } from "./api.js?v=2";

export function createZonesUI({ state, getActiveZone, openModal, closeModal, toast, selectZone }) {
  const railZonesEl = document.getElementById("rail-zones-list");
  const zonesGrid = document.getElementById("zones-grid");
  const groupBtn = document.getElementById("btn-group-zones");
  const zonesGroupOpenBtn = document.getElementById("btn-zones-group-open");
  const groupBody = document.getElementById("modal-group-body");

  groupBtn?.addEventListener("click", () => openModal("modal-group"));
  zonesGroupOpenBtn?.addEventListener("click", () => openModal("modal-group"));

  function render() {
    const zones = state.zones || [];
    const active = getActiveZone();

    // 1. Left Rail Zones List
    if (zones.length === 0) {
      railZonesEl.innerHTML = `<div class="rail-empty">No zones available</div>`;
    } else {
      railZonesEl.innerHTML = "";
      for (const z of zones) {
        const btn = document.createElement("button");
        btn.className = "rail-zone-btn" + (active && z.zone_id === active.zone_id ? " active" : "");
        btn.addEventListener("click", () => selectZone(z.zone_id));

        const text = document.createElement("div");
        text.className = "rail-zone-text";
        const name = document.createElement("div");
        name.className = "rail-zone-name";
        name.textContent = z.display_name;
        const sub = document.createElement("div");
        sub.className = "rail-zone-sub";
        sub.textContent = z.now_playing?.two_line?.line1 || (z.state === "playing" ? "Playing" : "Idle");
        text.append(name, sub);
        btn.appendChild(text);

        if (z.state === "playing") {
          const eq = document.createElement("span");
          eq.className = "eq-bars";
          eq.innerHTML = "<i></i><i></i><i></i>";
          btn.appendChild(eq);
        }
        railZonesEl.appendChild(btn);
      }
    }

    // 2. Zones Grid (mobile / dedicated view)
    if (!zonesGrid) return;
    if (zones.length === 0) {
      zonesGrid.innerHTML = `<div class="empty-state">No Roon zones found.</div>`;
      return;
    }

    zonesGrid.innerHTML = "";
    for (const z of zones) {
      const card = document.createElement("div");
      card.className = "zone-card" + (active && z.zone_id === active.zone_id ? " selected" : "");

      const head = document.createElement("div");
      head.className = "zone-card-head";

      const titleBtn = document.createElement("button");
      titleBtn.className = "btn btn-outline btn-sm";
      titleBtn.style.fontWeight = "650";
      titleBtn.textContent = z.display_name;
      titleBtn.addEventListener("click", () => selectZone(z.zone_id));

      const statusWrap = document.createElement("div");
      statusWrap.style.display = "flex";
      statusWrap.style.alignItems = "center";
      statusWrap.style.gap = "8px";
      if (z.state === "playing") {
        const eq = document.createElement("span");
        eq.className = "eq-bars";
        eq.innerHTML = "<i></i><i></i><i></i>";
        statusWrap.appendChild(eq);
      }
      const st = document.createElement("span");
      st.className = "mono small muted";
      st.textContent = (z.state || "stopped").toUpperCase();
      statusWrap.appendChild(st);

      head.append(titleBtn, statusWrap);
      card.appendChild(head);

      const np = z.now_playing;
      const track = document.createElement("div");
      track.className = "muted small";
      track.textContent = np?.two_line?.line1
        ? `${np.two_line.line1}${np.two_line.line2 ? ` — ${np.two_line.line2}` : ""}`
        : "Idle";
      card.appendChild(track);

      const actions = document.createElement("div");
      actions.style.display = "flex";
      actions.style.gap = "8px";
      const pp = document.createElement("button");
      pp.className = "btn btn-outline btn-sm";
      pp.textContent = z.state === "playing" ? "Pause" : "Play";
      pp.disabled = !(z.is_play_allowed || z.is_pause_allowed);
      pp.addEventListener("click", () => api.control(z.zone_id, "playpause").catch((e) => toast(e.message, true)));
      actions.appendChild(pp);

      if (z.outputs && z.outputs.length > 1) {
        const ungrp = document.createElement("button");
        ungrp.className = "btn btn-outline btn-sm";
        ungrp.textContent = "Ungroup";
        ungrp.addEventListener("click", () =>
          api.ungroupOutputs(z.outputs.map((o) => o.output_id)).catch((e) => toast(e.message, true))
        );
        actions.appendChild(ungrp);
      }
      card.appendChild(actions);

      for (const out of z.outputs || []) {
        card.appendChild(createOutputSliderRow(out, toast, { showMute: false }));
      }

      zonesGrid.appendChild(card);
    }
  }

  function renderGroupModal() {
    const active = getActiveZone();
    if (!active || !active.outputs || active.outputs.length === 0) {
      groupBody.innerHTML = `<p class="muted">Select an active zone first.</p>`;
      return;
    }

    const allOutputs = state.zones.flatMap((z) => z.outputs || []);
    const primary = active.outputs[0];
    const allowedIds = new Set([
      ...active.outputs.map((o) => o.output_id),
      ...(primary.can_group_with_output_ids || []),
    ]);
    const currentGroupIds = new Set(active.outputs.map((o) => o.output_id));
    const candidates = allOutputs.filter((o) => allowedIds.has(o.output_id));

    groupBody.innerHTML = "";
    const intro = document.createElement("p");
    intro.className = "muted small";
    intro.style.margin = "0";
    intro.textContent = `Select outputs to group with "${active.display_name}".`;
    groupBody.appendChild(intro);

    const list = document.createElement("div");
    list.className = "stack-form";

    const checkboxes = new Map();
    for (const out of candidates) {
      const item = document.createElement("div");
      item.className = "group-item";
      const lbl = document.createElement("label");
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = currentGroupIds.has(out.output_id);
      if (out.output_id === primary.output_id) cb.disabled = true;
      checkboxes.set(out.output_id, cb);

      const span = document.createElement("span");
      span.textContent = out.display_name;
      lbl.append(cb, span);
      item.appendChild(lbl);
      list.appendChild(item);
    }
    groupBody.appendChild(list);

    const actions = document.createElement("div");
    actions.className = "modal-actions";
    const applyBtn = document.createElement("button");
    applyBtn.className = "btn btn-primary";
    applyBtn.textContent = "Apply";
    applyBtn.addEventListener("click", async () => {
      const toGroup = [];
      const toUngroup = [];
      for (const [id, cb] of checkboxes.entries()) {
        if (cb.checked) toGroup.push(id);
        else if (currentGroupIds.has(id)) toUngroup.push(id);
      }
      try {
        if (toUngroup.length > 0) await api.ungroupOutputs(toUngroup);
        if (toGroup.length > 1) await api.groupOutputs(toGroup);
        closeModal("modal-group");
        toast("Updated zone grouping");
      } catch (err) {
        toast(err.message, true);
      }
    });
    actions.appendChild(applyBtn);
    groupBody.appendChild(actions);
  }

  return { render, renderGroupModal };
}
