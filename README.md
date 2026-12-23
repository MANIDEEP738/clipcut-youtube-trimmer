# ClipCut — YouTube Video Trimmer

[![CI](https://github.com/MANIDEEP738/clipcut-youtube-trimmer/actions/workflows/ci.yml/badge.svg)](https://github.com/MANIDEEP738/clipcut-youtube-trimmer/actions/workflows/ci.yml)
[![Chrome Extension MV3](https://img.shields.io/badge/Chrome%20Extension-Manifest%20V3-4285F4?logo=googlechrome&logoColor=white)](https://developer.chrome.com/docs/extensions/mv3/)
[![Python 3.10+](https://img.shields.io/badge/Python-3.10%2B-3776AB?logo=python&logoColor=white)](https://www.python.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

**ClipCut** is a full-stack **Chrome Extension (Manifest V3) + Local Python Trimming Engine** that lets users paste any YouTube video link (or grab the active tab), pick exact **start** and **end** timestamps on an interactive timeline slider, and download just that trimmed clip as an **MP4 video** or **MP3 audio** file — processed 100% locally with no third-party servers.

---

## Architecture

A standalone browser extension cannot directly decrypt, cut, and merge adaptive YouTube DASH video/audio streams due to CORS policies and dynamic signed media URLs. ClipCut solves this cleanly with a decoupled two-tier local architecture:

```mermaid
flowchart LR
    YT["YouTube Watch Page\n(content.js)"] <-->|"Playback time &\nvideo handoff"| EXT["Chrome Extension Popup\n(Manifest V3)"]
    EXT -->|"chrome.downloads\n& chrome.storage"| BG["Service Worker\n(background.js)"]
    EXT <-->|"REST API\n127.0.0.1:8765"| API["Local Python Server\n(backend/server.py)"]
    API -->|"Background thread\njob queue"| PIPE["Trimming Pipeline\n(yt-dlp + ffmpeg)"]
    PIPE -->|"H.264/AAC MP4\nor MP3"| API
```

---

## Features

- **Flexible YouTube URL Support** — Paste `watch?v=`, `youtu.be/`, `shorts/`, `embed/`, or `live/` links, or click **Use active tab** to auto-fill.
- **YouTube Player Integration** — Injects a native-style ClipCut button inside the YouTube player controls bar (handles SPA navigation via `MutationObserver` & `yt-navigate-finish`).
- **Dual-Handle Timeline Scrubber** — Drag start/end handles visually, synced bidirectionally with `MM:SS`, `HH:MM:SS`, or raw-second inputs.
- **Grab Current Timestamp** — Pull exact playback seconds straight from the active YouTube tab into Start or End, or preview the segment starting at your chosen timestamp.
- **Output & Quality Controls** — Export **MP4 Video** (`Best`, `1080p`, `720p`, `480p`, `360p`) or **MP3 Audio Only**, with **Accurate** (frame-exact H.264/AAC) or **Fast** (stream copy) cut modes and custom filenames.
- **Async Progress & Recovery** — Non-blocking backend job queue with live percentage tracking, cancellation support, and persistent popup state (`chrome.storage.local`) so closing the popup mid-trim never loses progress.
- **Clip History** — Saved recent trims with one-click reload of URL and timestamps.
- **Zero-Config Bundled ffmpeg** — Automatically falls back to `imageio-ffmpeg` when system `ffmpeg` isn't installed on `PATH`.

---

## Key Engineering Highlights

- **Bandwidth-efficient segment fetching:** Uses `yt-dlp --download-sections` to download only the requested timestamp window rather than pulling an entire long-form video before trimming.
- **Zero-framework backend:** Built on Python's stdlib `ThreadingHTTPServer`, keeping startup fast and external dependencies minimal (`yt-dlp` and `imageio-ffmpeg`).
- **Security-first design:**
  - Strict Manifest V3 CSP compliance (no inline scripts, no `eval()`, safe DOM APIs instead of `innerHTML` for untrusted metadata).
  - Strict YouTube hostname & 11-character video ID allowlist validation on both client and server.
  - Subprocess argument arrays (`shell=False`) to eliminate command-injection risk.
  - Resolved path-containment checks when serving downloaded files to prevent path traversal.
  - Automatic background cleanup of temporary job directories older than 1 hour.
- **Automated CI pipeline:** GitHub Actions validates backend unit & HTTP tests, JS syntax, `manifest.json` asset integrity, and shared timestamp utilities on every push and pull request.

---

## REST API Reference

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/health` | Returns server status and `yt-dlp` / `ffmpeg` availability |
| `GET` | `/api/info?url=<youtube_url>` | Fetches title, channel, thumbnail, duration, and available resolutions |
| `POST` | `/api/trim` | Validates request and queues an async trim job (`202 Accepted`) |
| `GET` | `/api/jobs/<id>` | Polls live job status, progress percentage, and download URL |
| `POST` | `/api/jobs/<id>/cancel` | Signals cancellation for an active trim job |
| `GET` | `/api/download/<id>` | Streams the finished MP4/MP3 file with safe `Content-Disposition` |

---

## Project Structure

```text
clipcut-youtube-trimmer/
├── .github/workflows/ci.yml    # Automated CI (Python tests + JS/manifest checks)
├── extension/                  # Load this folder in Chrome (Developer Mode)
│   ├── manifest.json           # Manifest V3 configuration
│   ├── popup.html / .css / .js # Dark-mode trimmer UI & state controller
│   ├── background.js           # Service worker (downloads & handoff)
│   ├── content.js              # YouTube player button & playback reader
│   ├── lib/time.js             # Shared URL & timestamp utilities
│   └── icons/                  # PNG icons (16, 32, 48, 128 px)
├── backend/                    # Lightweight local trimming engine
│   ├── server.py               # ThreadingHTTPServer API & job store
│   ├── trimmer.py              # yt-dlp + ffmpeg trim pipeline
│   ├── requirements.txt        # yt-dlp + imageio-ffmpeg
│   └── test_backend.py         # Unit & HTTP integration tests
├── start-backend.bat           # One-click Windows launcher
├── start-backend.sh            # One-click macOS/Linux launcher
├── LICENSE                     # MIT License
└── README.md
```

---

## Quick Start

### 1. Load the Chrome Extension
1. Clone or download this repository.
2. Open `chrome://extensions` in Google Chrome.
3. Toggle **Developer mode** (top right) → click **Load unpacked**.
4. Select the **`extension/`** folder and pin **ClipCut** to your toolbar.

### 2. Start the Local Trimming Engine
Requires **Python 3.10+**.

- **Windows:** Double-click `start-backend.bat` (auto-creates `.venv`, installs dependencies, and starts `http://127.0.0.1:8765`).
- **macOS / Linux:**
  ```bash
  chmod +x start-backend.sh
  ./start-backend.sh
  ```

Open the **ClipCut** icon — the status pill turns green (**`Engine Online`**).

> **Tip:** To update `yt-dlp` if YouTube changes its stream layout:
> ```bash
> .venv/Scripts/python -m pip install -U yt-dlp   # Windows
> .venv/bin/python -m pip install -U yt-dlp       # macOS/Linux
> ```

---

## Running Tests

```bash
python backend/test_backend.py -v
```

---

## Responsible Use

ClipCut processes videos locally on your device for personal, educational, and fair-use workflows. Please respect YouTube's Terms of Service and content creators' copyrights.

## License

Licensed under the [MIT License](LICENSE).
