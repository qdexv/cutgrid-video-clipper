# CutGrid — Local-First AI-Free Video Clipping Studio

A local-first desktop web application for importing long videos, analyzing audio and visual signals with traditional DSP and OpenCV computer vision, generating ranked short-form clips, framing smart vertical crops, and exporting MP4/WebM clips with FFmpeg.

No cloud AI APIs, API keys, or external transcription servers are required.

## Prerequisites

- **Node.js** 22+ (uses built-in `node:sqlite`)
- **Python** 3.10+ with `opencv-python` (`cv2`) and `numpy`
- **FFmpeg** and **FFprobe** in `PATH`

## Quick Start

```bash
# Install dependencies (from project root)
npm --prefix server install
npm --prefix client install

# Run development mode (Express API on 127.0.0.1:4177 + Vite UI on 127.0.0.1:5173)
npm run dev
```

For production build + single-port local serving (`http://127.0.0.1:4177`):

```bash
npm run build
npm start
```

## Architecture

- **Frontend (`client/`)**: React + Vite + JavaScript + organized dark-neutral CSS (`#101010` / `#181818` / `#292929`) + Lucide React icons.
- **Backend (`server/`)**: Express.js bound strictly to `127.0.0.1`, SQLite (`node:sqlite`), Server-Sent Events (`/api/projects/:id/events`) for live processing progress, and bounded background job execution (`jobManager.js`).
- **Detectors (`server/src/detectors/`)**:
  - `audioDetector.js`: Streaming 16kHz PCM RMS loudness, dBFS, speech-band (300–3400Hz) Butterworth filter, syllabic modulation, and local baseline delta jumps.
  - `silenceDetector.js`: FFmpeg `silencedetect` paired with adaptive noise-floor estimation.
  - `sceneDetector.js` & `motionDetector.js`: Sequential OpenCV (`cv_analyzer.py`) HSV histogram Bhattacharyya cuts, edge transitions, and Farneback optical flow intensity.
  - `speechDetector.js`: Always-available acoustic VAD with optional local offline `whisper.cpp` GGML model support via FFmpeg's `whisper` filter.
  - `highlightScorer.js`: Configurable weighted scoring with quantile normalization, non-maximum suppression, and transparent signal breakdown.
- **Processors (`server/src/processors/`)**:
  - `clipGenerator.js`: Duration presets (`15s`–`90s` + custom), pre/post-roll, silence/cut boundary snapping, and deduplication.
  - `cropProcessor.js` + `cv_crop_tracker.py`: Haar Cascade face/upper-body detection + motion saliency with velocity-clamped smoothing and piecewise FFmpeg crop expressions.
  - `exportProcessor.js`: `9:16`, `16:9`, `1:1`, and original aspect ratios at `480p`/`720p`/`1080p`/original in MP4 (H.264/AAC) and WebM (VP9/Opus), with hardware encoder probing and automatic `libx264` fallback.

## Health Endpoints

- `GET /health` & `GET /health/live` — Fast liveness check + SQLite ping (`200` when healthy, `503` if degraded).
- `GET /health/ready` — Readiness probe verifying SQLite, FFmpeg, FFprobe, and OpenCV (`200` when ready).
- `GET /api/health` — Alias of `/health`.

## Hosting on Render

This repository includes a production [Dockerfile](./Dockerfile) (Node 24 + FFmpeg + headless OpenCV + NumPy + `yt-dlp`) and a [render.yaml](./render.yaml) Blueprint:

1. Push this repo to GitHub.
2. In Render, click **New + -> Blueprint** (or **Web Service -> Docker**), select the repository, and keep **Health Check Path** set to `/health`.
3. Optional persistence: on a paid Starter+ plan, attach a Render Disk mounted at `/var/data` and set `STORAGE_ROOT=/var/data/storage` and `DATA_DIR=/var/data/db`.

## Running Tests

```bash
npm test
```
