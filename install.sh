#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EXTENSION_NAME="roon-remote"
INSTALL_DIR="${INSTALL_DIR:-$HOME/roon-extension/$EXTENSION_NAME}"
SERVICE_DIR="$HOME/.config/systemd/user"
SERVICE_FILE="$SERVICE_DIR/${EXTENSION_NAME}.service"

BIND="${ROON_REMOTE_BIND:-0.0.0.0}"
PORT="${ROON_REMOTE_PORT:-9335}"
CORE="${ROON_CORE-127.0.0.1:9330}"
EXTRA_ARGS="${ROON_REMOTE_ARGS---no-disk-cache}"

BUILD=1
for arg in "$@"; do
  case "$arg" in
    --no-build) BUILD=0 ;;
    -h|--help)
      cat <<'USAGE'
Usage: ./install.sh [--no-build]

Builds (unless --no-build) and installs roon-remote to:
  $HOME/roon-extension/roon-remote/roon-remote
and configures/starts the systemd user service roon-remote.service.

Environment overrides:
  INSTALL_DIR       Install directory (default: $HOME/roon-extension/roon-remote)
  ROON_REMOTE_BIND  HTTP bind address (default: 0.0.0.0)
  ROON_REMOTE_PORT  HTTP port (default: 9335)
  ROON_CORE         Roon Core host:port; set empty "" to disable (default: 127.0.0.1:9330)
  ROON_REMOTE_ARGS  Extra CLI flags (default: --no-disk-cache)
USAGE
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 1
      ;;
  esac
done

BINARY="$SCRIPT_DIR/target/release/$EXTENSION_NAME"

if [[ "$BUILD" -eq 1 ]]; then
  if ! command -v cargo >/dev/null 2>&1 && [[ -f "$HOME/.cargo/env" ]]; then
    # shellcheck source=/dev/null
    source "$HOME/.cargo/env"
  fi
  (cd "$SCRIPT_DIR" && cargo build --release)
fi

if [[ ! -x "$BINARY" ]]; then
  echo "Binary not found at $BINARY. Run without --no-build or run 'cargo build --release' first." >&2
  exit 1
fi

# 1. Install binary
install -Dm755 "$BINARY" "$INSTALL_DIR/$EXTENSION_NAME"

# 2. Build ExecStart command
EXEC_START="$INSTALL_DIR/$EXTENSION_NAME --bind $BIND --port $PORT"
if [[ -n "$CORE" ]]; then
  EXEC_START+=" --core $CORE"
fi
if [[ -n "$EXTRA_ARGS" ]]; then
  EXEC_START+=" $EXTRA_ARGS"
fi

# 3. Write systemd user unit
mkdir -p "$SERVICE_DIR"
cat > "$SERVICE_FILE" <<EOF
[Unit]
Description=Roon Web Remote
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$INSTALL_DIR
ExecStart=$EXEC_START
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
EOF

# 4. Reload, enable on boot, and start (or restart on upgrade)
systemctl --user daemon-reload
systemctl --user enable "${EXTENSION_NAME}.service"
systemctl --user restart "${EXTENSION_NAME}.service"
systemctl --user status "${EXTENSION_NAME}.service" --no-pager
