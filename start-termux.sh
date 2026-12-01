#!/data/data/com.termux/files/usr/bin/bash
set -e

cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js is not installed. Run: pkg install nodejs"
  exit 1
fi

if [ ! -d node_modules ]; then
  echo "Installing dependencies..."
  npm install --omit=dev
fi

mkdir -p videos data

if command -v termux-wake-lock >/dev/null 2>&1; then
  termux-wake-lock || true
fi

echo ""
echo "Starting Watch Party. Keep this Termux session alive."
echo ""

exec node server.js --no-open
