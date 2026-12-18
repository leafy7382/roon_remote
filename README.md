# Roon Web Remote (`roon-remote`)

A lightweight, single-binary headless Rust daemon with an embedded Web/PWA remote controller for Roon. Run it on your Roon Server, NAS, Raspberry Pi, or workstation and control Roon from any modern desktop, mobile, or e-ink browser.

## Highlights

- **Single binary, zero runtime dependencies**: Pure-Rust async MOO/1 + SOOD protocol layer (`tokio-tungstenite`) with vanilla ES modules and CSS embedded via `rust-embed` — no Node.js, Electron, or OpenSSL dependencies required.
- **Responsive Web UI & installable PWA**: Works in any modern browser on desktop, mobile, and e-ink screens (`Dark`, `Light`, and `E-Ink` themes via UI toggle or `?theme=dark|light|eink`), supports standalone PWA installation, and integrates with system media keys via the Media Session API.
- **Instant live Core switching (no restart)**: Auto-discover Roon Cores on your LAN via SOOD, or enter any Roon Server's `host:port` directly in the Web UI (useful across subnets, VLANs, or VPNs).
- **1-step Roon pairing**: Click **Enable** next to **Roon Web Remote** in Roon → *Settings → Extensions* — no secondary access-control configuration required.
- **Cached HTTP artwork proxy**: Artwork is fetched off the transport channel with singleflight deduplication, in-memory LRU + optional on-disk caching, and `Cache-Control: immutable`.

## Installation

### Prerequisites

- Rust `1.85+` (`cargo`) to build from source.
- Network access to your Roon Core (default TCP port `9330`; UDP port `9003` for SOOD auto-discovery).

### Build & Run from Source

```bash
git clone https://github.com/leafy7382/roon_remote.git
cd roon_remote
cargo build --release
```

Run locally (listens on `127.0.0.1:9335` by default):

```bash
./target/release/roon-remote
```

Or bind to all interfaces to serve devices across your LAN (e.g., on your Roon Server, NAS, or Raspberry Pi):

```bash
./target/release/roon-remote --bind 0.0.0.0 --port 9335
```

You can also install the binary into `~/.cargo/bin`:

```bash
cargo install --path .
```

### Install as a systemd User Service (Linux)

Run `./install.sh` to build the release binary, install it to `$HOME/roon-extension/roon-remote/roon-remote`, and enable/start `~/.config/systemd/user/roon-remote.service` (re-run it anytime to upgrade):

```bash
./install.sh
```

Defaults: binds `0.0.0.0:9335`, connects to `127.0.0.1:9330`, and passes `--no-disk-cache`. Pass `--no-build` to skip `cargo build --release`, or customize with environment variables:

```bash
# Example: custom Core address, port, and enable on-disk artwork cache
ROON_CORE="192.168.1.50:9330" ROON_REMOTE_PORT=9335 ROON_REMOTE_ARGS="" ./install.sh

# Omit --core to rely on SOOD discovery / Web UI selection
ROON_CORE="" ./install.sh
```

Supported `install.sh` environment overrides: `INSTALL_DIR`, `ROON_REMOTE_BIND`, `ROON_REMOTE_PORT`, `ROON_CORE`, and `ROON_REMOTE_ARGS`.

Useful service commands:

```bash
systemctl --user status roon-remote.service
journalctl --user -u roon-remote.service -f
```

> To keep the user service running after logout and across reboots, enable lingering: `loginctl enable-linger "$USER"`.

## First-Time Setup

1. Open `http://localhost:9335` (or `http://<host-ip>:9335` when hosted on your LAN) in your browser.
2. Pick a SOOD-discovered Roon Core, or enter your Roon Server's `host:port` manually (e.g., `192.168.1.50:9330`).
3. In Roon, open **Settings → Extensions** and click **Enable** next to **Roon Web Remote**.
4. *(Optional)* Use your browser's **Install** or **Add to Home Screen** action to run it as a standalone PWA.

> **Installing as a PWA over LAN (Android Chrome):** Chrome requires a **secure context** (`https://` with a trusted certificate, or `http://localhost`) to enable standalone PWA installation; plain `http://<lan-ip>:9335` will show *"This app cannot be installed"*. To install on Android over your LAN:
> - **Recommended (trusted HTTPS):** Expose port `9335` over HTTPS via [Tailscale Serve](https://tailscale.com/kb/1312/serve) (`tailscale serve --bg 9335`) or a reverse proxy (Caddy/Nginx) with a valid TLS certificate.
> - **LAN-only workaround in Chrome:** Open `chrome://flags/#unsafely-treat-insecure-origin-as-secure`, set it to **Enabled**, add `http://<host-ip>:9335`, tap **Relaunch**, then reload the page and choose **Install**.

## Configuration & CLI Flags

| Flag | Environment Variable | Default | Description |
| --- | --- | --- | --- |
| `--bind <ADDR>` | `ROON_REMOTE_BIND` | `127.0.0.1` | HTTP server bind address (use `0.0.0.0` for LAN access) |
| `-p, --port <PORT>` | `ROON_REMOTE_PORT` | `9335` | HTTP server port |
| `--core <HOST[:PORT]>` | `ROON_CORE` | *(none)* | Connect directly to a Roon Core (defaults to port `9330` if omitted) |
| `--config <PATH>` | `ROON_REMOTE_CONFIG` | `~/.config/roon-remote/config.json` | JSON config path (respects `$XDG_CONFIG_HOME`) |
| `--no-disk-cache` | — | `false` | Disable on-disk artwork cache (keeps in-memory LRU only) |
| `--no-sood` | — | `false` | Disable UDP SOOD discovery |

- **Artwork cache**: Stored in `~/.cache/roon-remote/images` (respects `$XDG_CACHE_HOME`) unless `--no-disk-cache` is set.
- **Logging**: Controlled via `RUST_LOG` (defaults to `roon_remote=info`).

## Keyboard Shortcuts

- `Space`: Play / Pause
- `←` / `→`: Seek ±10 seconds
- `Shift+P` / `Shift+N`: Previous / Next track
- `M`: Mute / Unmute primary output
- `/`: Jump to library search
- `Q`: Toggle slide-over Queue drawer
- `F`: Toggle full-screen Now Playing Stage
- `T`: Cycle Dark / Light / E-Ink theme
- `Esc`: Close open dialogs or Now Playing Stage

## Running Tests

```bash
cargo test
```

## License

Licensed under the GNU General Public License v3.0 only (`GPL-3.0-only`). See [LICENSE](LICENSE) for the full text.
