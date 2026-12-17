import { api } from "./api.js?v=2";

export function createConnectUI({ state, openModal, closeModal, toast }) {
  const statusBtn = document.getElementById("btn-core-status");
  const statusLabel = statusBtn.querySelector(".status-label");
  const mobileCoreBtn = document.getElementById("btn-mobile-core");
  const mobileStatusDot = document.getElementById("mobile-status-dot");
  const banner = document.getElementById("connection-banner");
  const modalStatus = document.getElementById("modal-core-status");
  const form = document.getElementById("core-connect-form");
  const hostInput = document.getElementById("core-host-input");
  const portInput = document.getElementById("core-port-input");
  const disconnectBtn = document.getElementById("btn-core-disconnect");
  const discoveredEl = document.getElementById("discovered-cores-list");

  function openCoreDialog() {
    const conn = state.connection;
    if (conn && conn.host && !hostInput.value) {
      hostInput.value = conn.host;
      if (conn.port) portInput.value = String(conn.port);
    }
    openModal("modal-core");
  }

  statusBtn.addEventListener("click", openCoreDialog);
  mobileCoreBtn?.addEventListener("click", openCoreDialog);

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const host = hostInput.value.trim();
    const port = portInput.value.trim();
    if (!host) return;
    try {
      await api.setCore(host, port ? Number(port) : 9330);
      toast(`Connecting to ${host}…`);
    } catch (err) {
      toast(err.message, true);
    }
  });

  disconnectBtn.addEventListener("click", async () => {
    try {
      await api.disconnectCore();
      toast("Disconnected from Roon Core");
    } catch (err) {
      toast(err.message, true);
    }
  });

  function render() {
    const conn = state.connection || { status: "unconfigured" };
    statusBtn.classList.remove("connected", "waiting", "error");
    mobileStatusDot?.classList.remove("connected", "waiting", "error");
    banner.classList.remove("warn", "error");

    let dotClass = "";
    let labelText = "Connect Core…";
    let modalHtml = "";
    let bannerHtml = "";

    switch (conn.status) {
      case "connected":
        dotClass = "connected";
        labelText = conn.core_name || `${conn.host}:${conn.port}`;
        modalHtml = `<strong>Connected</strong> to <strong>${esc(conn.core_name)}</strong> · <span class="mono">${esc(conn.host)}:${conn.port}</span>`;
        disconnectBtn.classList.remove("hidden");
        break;
      case "awaiting_approval":
        dotClass = "waiting";
        labelText = "Approve in Roon…";
        modalHtml = `<strong>Awaiting approval</strong> on <strong>${esc(conn.core_name)}</strong>.<br/>Open Roon → <em>Settings → Extensions</em> and click <strong>Enable</strong> for <em>Roon Web Remote</em>.`;
        banner.classList.add("warn");
        bannerHtml = `<span><strong>Enable extension in Roon:</strong> Open <em>Settings → Extensions</em> and click <strong>Enable</strong> next to <em>Roon Web Remote</em>.</span>`;
        disconnectBtn.classList.remove("hidden");
        break;
      case "connecting":
        dotClass = "waiting";
        labelText = `Connecting ${conn.host}…`;
        modalHtml = `Connecting to <code>${esc(conn.host)}:${conn.port}</code>…`;
        disconnectBtn.classList.remove("hidden");
        break;
      case "error":
        dotClass = "error";
        labelText = "Connection error";
        modalHtml = `<strong>Unable to reach</strong> <code>${esc(conn.host)}:${conn.port}</code>: ${esc(conn.message)}`;
        banner.classList.add("error");
        bannerHtml = `<span><strong>Core unreachable</strong> (${esc(conn.host)}:${conn.port}): ${esc(conn.message)}</span><button class="btn btn-outline btn-sm" id="banner-open-core">Configure</button>`;
        disconnectBtn.classList.remove("hidden");
        break;
      default:
        modalHtml = `No Roon Core configured yet. Enter your server IP below or pick a LAN-discovered Core.`;
        bannerHtml = `<span><strong>Connect your Roon Core</strong> to start browsing and playback.</span><button class="btn btn-primary btn-sm" id="banner-open-core">Connect</button>`;
        disconnectBtn.classList.add("hidden");
        break;
    }

    if (state.sseDisconnected) {
      dotClass = "error";
      labelText = "Daemon offline…";
    }

    if (dotClass) {
      statusBtn.classList.add(dotClass);
      mobileStatusDot?.classList.add(dotClass);
    }
    statusLabel.textContent = labelText;
    modalStatus.innerHTML = modalHtml;

    if (bannerHtml) {
      banner.innerHTML = bannerHtml;
      banner.classList.remove("hidden");
      document.getElementById("banner-open-core")?.addEventListener("click", openCoreDialog);
    } else {
      banner.classList.add("hidden");
      banner.innerHTML = "";
    }

    const cores = state.discoveredCores || [];
    if (cores.length === 0) {
      discoveredEl.innerHTML = `<p class="muted small" style="margin:0">No Cores discovered via UDP 9003 yet (expected inside ChromeOS Crostini NAT — enter your Core IP above).</p>`;
    } else {
      discoveredEl.innerHTML = "";
      for (const c of cores) {
        const row = document.createElement("div");
        row.className = "discovered-item";
        const info = document.createElement("div");
        const name = document.createElement("div");
        name.style.fontWeight = "600";
        name.textContent = c.name;
        const sub = document.createElement("div");
        sub.className = "muted small mono";
        sub.textContent = `${c.host}:${c.port}`;
        info.append(name, sub);

        const btn = document.createElement("button");
        btn.className = "btn btn-primary btn-sm";
        btn.textContent = "Connect";
        btn.addEventListener("click", async () => {
          hostInput.value = c.host;
          portInput.value = String(c.port);
          try {
            await api.setCore(c.host, c.port);
            closeModal("modal-core");
            toast(`Connecting to ${c.name}…`);
          } catch (err) {
            toast(err.message, true);
          }
        });
        row.append(info, btn);
        discoveredEl.appendChild(row);
      }
    }
  }

  return { render };
}

function esc(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
