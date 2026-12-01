#!/bin/sh
set -eu

APP_DIR=$(cd "$(dirname "$0")" && pwd)

# Homedroid replaces /srv/<deployment> on every redeploy. Keep the movie
# library and app data in sibling folders so updates do not delete them.
case "$APP_DIR" in
  /srv/*)
    default_data_dir="${APP_DIR}-data"
    default_videos_dir="${APP_DIR}-media"
    ;;
  *)
    default_data_dir="$APP_DIR/data"
    default_videos_dir="$APP_DIR/videos"
    ;;
esac

WATCHPARTY_DATA_DIR=${WATCHPARTY_DATA_DIR:-$default_data_dir}
WATCHPARTY_VIDEOS_DIR=${WATCHPARTY_VIDEOS_DIR:-$default_videos_dir}
export WATCHPARTY_DATA_DIR WATCHPARTY_VIDEOS_DIR

cd "$APP_DIR"

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js is not installed."
  echo "In Homedroid, use the Node.js runtime. In Alpine: apk add nodejs npm"
  exit 1
fi

if [ ! -d node_modules ]; then
  if ! command -v npm >/dev/null 2>&1; then
    echo "npm is not installed. In Alpine: apk add nodejs npm"
    exit 1
  fi
  echo "Installing dependencies..."
  if [ -f package-lock.json ]; then
    npm ci --omit=dev --no-audit --no-fund
  else
    npm install --omit=dev --no-audit --no-fund
  fi
fi

mkdir -p "$WATCHPARTY_DATA_DIR" "$WATCHPARTY_VIDEOS_DIR"

echo ""
echo "Starting Watch Party on port ${PORT:-3210}."
if [ -n "${WATCHPARTY_BASE_PATH:-}" ]; then
  echo "  Base:   $WATCHPARTY_BASE_PATH"
fi
if [ -n "${WATCHPARTY_PUBLIC_URL:-}" ]; then
  echo "  Public: $WATCHPARTY_PUBLIC_URL"
fi
echo "  Videos: $WATCHPARTY_VIDEOS_DIR"
echo "  Data:   $WATCHPARTY_DATA_DIR"
echo ""

exec node server.js --no-open
