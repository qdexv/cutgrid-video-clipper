#!/usr/bin/env bash
set -euo pipefail

echo "==> Installing server dependencies (including ffmpeg-static / ffprobe-static)"
npm --prefix server ci --omit=dev || npm --prefix server install --omit=dev

if [ ! -x "server/node_modules/ffmpeg-static/ffmpeg" ] && [ -f "server/node_modules/ffmpeg-static/install.js" ]; then
  echo "==> Downloading static ffmpeg binary"
  node server/node_modules/ffmpeg-static/install.js
fi

if [ -f "server/node_modules/ffmpeg-static/ffmpeg" ]; then
  chmod +x server/node_modules/ffmpeg-static/ffmpeg || true
fi
if [ -f "server/node_modules/ffprobe-static/bin/linux/x64/ffprobe" ]; then
  chmod +x server/node_modules/ffprobe-static/bin/linux/x64/ffprobe || true
fi

echo "==> Installing client dependencies and building Vite bundle"
npm --prefix client ci || npm --prefix client install
npm --prefix client run build

if command -v python3 >/dev/null 2>&1; then
  echo "==> Setting up optional Python venv for OpenCV + yt-dlp"
  if python3 -m venv .venv; then
    .venv/bin/pip install --no-cache-dir --upgrade pip >/dev/null 2>&1 || true
    .venv/bin/pip install --no-cache-dir opencv-python-headless numpy yt-dlp yt-dlp-ejs || true
  fi
fi

if [ ! -x ".venv/bin/yt-dlp" ] && ! command -v yt-dlp >/dev/null 2>&1; then
  echo "==> Downloading standalone yt-dlp Linux binary for link import"
  mkdir -p server/bin
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux" -o server/bin/yt-dlp || true
    chmod +x server/bin/yt-dlp || true
  fi
fi

mkdir -p storage/uploads storage/temp storage/exports storage/models server/data
echo "==> Build complete"
