# Roon Web Remote (`roon-remote`)

A lightweight, single-binary headless Rust daemon + embedded Web/PWA remote controller for Roon, designed to eliminate Flutter/Flatpak/Crostini GUI overhead and work effortlessly on ChromeOS, Linux desktops, and mobile devices.

## Highlights

- **Single binary, zero Node/Flutter/GTK/OpenSSL build dependencies**: Vanilla ES modules + CSS embedded via `rust-embed`, pure-Rust async MOO/1 + SOOD protocol layer over `tokio-tungstenite`.
- **Native ChromeOS performance**: Run headless inside Crostini and open `http://localhost:9335` directly in ChromeOS's native Chrome browser (installable as a standalone PWA with full hardware acceleration, crisp fractional HiDPI scaling, and hardware media keys via `navigator.mediaSession`).
- **Instant live Core switching (no restart)**: Enter your Roon Server's `host:port` right in the Web UI (essential across Crostini's NAT boundary), or click any SOOD-discovered Core when running directly on your LAN.
- **1-step Roon pairing**: Click **Enable** in Roon → *Settings → Extensions* — no secondary access-control settings trip required.
- **Cached HTTP artwork proxy**: Artwork is fetched off the transport channel with singleflight deduplication, in-memory LRU + on-disk caching, and `Cache-Control: immutable`.

## Build & Run

```bash
cargo build --release
./target/release/roon-remote
```

Then open **http://localhost:9335** in Chrome (or click Chrome's address-bar **Install** icon to run it as a standalone PWA window).

### Useful CLI Flags

```bash
# Connect directly to a known Roon Core IP
./target/release/roon-remote --core 192.168.1.50:9330

# Host centrally on your LAN (e.g., on your Roon Server / Pi / NAS)
./target/release/roon-remote --bind 0.0.0.0 --port 9335
```

### Keyboard Shortcuts

- `Space`: Play / Pause
- `←` / `→`: Seek ±10 seconds
- `Shift+P` / `Shift+N`: Previous / Next track
- `M`: Mute / Unmute primary output
- `/`: Jump to library search
- `Q`: Toggle slide-over Queue drawer
- `F`: Toggle full-screen Now Playing Stage
- `T`: Toggle Light / Dark theme

## Running Tests

```bash
cargo test
```
