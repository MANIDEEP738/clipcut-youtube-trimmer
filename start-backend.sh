#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

echo "========================================================"
echo "  ClipCut - Local Trimming Engine Launcher (macOS/Linux)"
echo "========================================================"

if ! command -v python3 >/dev/null 2>&1; then
  echo "[ERROR] python3 is not installed. Please install Python 3.10+."
  exit 1
fi

if [ ! -x ".venv/bin/python" ]; then
  echo "[1/3] Creating virtual environment (.venv)..."
  python3 -m venv .venv
fi

echo "[2/3] Checking / installing Python dependencies..."
.venv/bin/python -m pip install --upgrade --quiet -r backend/requirements.txt

echo "[3/3] Starting ClipCut server on http://127.0.0.1:8765 ..."
exec .venv/bin/python backend/server.py
