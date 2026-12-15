#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "[ERROR] Node.js not found. Please install Node.js from https://nodejs.org/"
  exit 1
fi

if [ ! -d "node_modules/playwright-core" ]; then
  echo "[INFO] Installing dependencies..."
  npm install
fi

exec node src/index.js "$@"
