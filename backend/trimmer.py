"""Core YouTube metadata, validation, and trimming utilities using yt-dlp and ffmpeg."""

from __future__ import annotations

import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Optional
from urllib.parse import parse_qs, urlparse

ALLOWED_HOSTS = {
    "youtube.com",
    "www.youtube.com",
    "m.youtube.com",
    "music.youtube.com",
    "youtu.be",
    "www.youtu.be",
}

YOUTUBE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
FILENAME_UNSAFE_RE = re.compile(r'[<>:"/\\|?*\x00-\x1f]+')
PROGRESS_RE = re.compile(r"\[download\]\s+(\d+(?:\.\d+)?)%")
FFMPEG_TIME_RE = re.compile(r"time=(\d+):(\d+):(\d+(?:\.\d+)?)")


class TrimmerError(Exception):
    """User-facing error raised during validation, metadata fetch, or trimming."""


@dataclass
class TrimRequest:
    url: str
    start_seconds: float
    end_seconds: float
    format: str = "mp4"       # "mp4" or "mp3"
    quality: str = "720"      # "best", "1080", "720", "480", "360"
    mode: str = "accurate"    # "accurate" or "fast"
    filename: Optional[str] = None


def extract_video_id(raw_url: str) -> Optional[str]:
    """Return the 11-char YouTube video ID if raw_url is a valid YouTube video URL."""
    if not raw_url or not isinstance(raw_url, str):
        return None
    raw_url = raw_url.strip()
    if not raw_url.startswith(("http://", "https://")):
        return None

    parsed = urlparse(raw_url)
    host = (parsed.hostname or "").lower()
    if host not in ALLOWED_HOSTS:
        return None

    # youtu.be/<id>
    if host.endswith("youtu.be"):
        candidate = parsed.path.lstrip("/").split("/")[0]
        return candidate if YOUTUBE_ID_RE.match(candidate) else None

    # youtube.com/watch?v=<id>
    if parsed.path == "/watch":
        qs = parse_qs(parsed.query)
        candidate = (qs.get("v") or [""])[0]
        return candidate if YOUTUBE_ID_RE.match(candidate) else None

    # /shorts/<id>, /embed/<id>, /live/<id>, /v/<id>
    parts = [p for p in parsed.path.split("/") if p]
    if len(parts) >= 2 and parts[0] in {"shorts", "embed", "live", "v"}:
        candidate = parts[1]
        return candidate if YOUTUBE_ID_RE.match(candidate) else None

    return None


def validate_youtube_url(raw_url: str) -> str:
    """Validate and normalize a YouTube URL to canonical watch form."""
    video_id = extract_video_id(raw_url)
    if not video_id:
        raise TrimmerError("Please enter a valid YouTube video URL.")
    return f"https://www.youtube.com/watch?v={video_id}"


def parse_timestamp(value: str | int | float) -> float:
    """Parse HH:MM:SS, MM:SS, or raw seconds into a non-negative float."""
    if isinstance(value, (int, float)):
        if value < 0 or value != value:  # NaN check
            raise TrimmerError("Timestamp must be a non-negative number.")
        return float(value)

    if not isinstance(value, str):
        raise TrimmerError("Invalid timestamp format.")

    text = value.strip()
    if not text:
        raise TrimmerError("Timestamp cannot be empty.")

    if ":" not in text:
        try:
            sec = float(text)
        except ValueError as exc:
            raise TrimmerError(f"Invalid timestamp '{text}'. Use MM:SS, HH:MM:SS, or seconds.") from exc
        if sec < 0:
            raise TrimmerError("Timestamp cannot be negative.")
        return sec

    parts = text.split(":")
    if len(parts) not in (2, 3):
        raise TrimmerError(f"Invalid timestamp '{text}'. Use MM:SS or HH:MM:SS.")

    try:
        nums = [float(p) for p in parts]
    except ValueError as exc:
        raise TrimmerError(f"Invalid timestamp '{text}'. Use numeric values only.") from exc

    if any(n < 0 for n in nums):
        raise TrimmerError("Timestamp components cannot be negative.")

    if len(nums) == 2:
        minutes, seconds = nums
        if seconds >= 60:
            raise TrimmerError(f"Seconds must be less than 60 in '{text}'.")
        return minutes * 60 + seconds

    hours, minutes, seconds = nums
    if minutes >= 60 or seconds >= 60:
        raise TrimmerError(f"Minutes and seconds must be less than 60 in '{text}'.")
    return hours * 3600 + minutes * 60 + seconds


def format_timestamp(seconds: float) -> str:
    """Format seconds as HH:MM:SS (or MM:SS when under 1 hour)."""
    total = max(0, int(round(seconds)))
    h, rem = divmod(total, 3600)
    m, s = divmod(rem, 60)
    if h > 0:
        return f"{h:02d}:{m:02d}:{s:02d}"
    return f"{m:02d}:{s:02d}"


def format_timestamp_exact(seconds: float) -> str:
    """Format seconds with millisecond precision for ffmpeg / yt-dlp section args."""
    clamped = max(0.0, float(seconds))
    total_ms = int(round(clamped * 1000))
    total_s, ms = divmod(total_ms, 1000)
    h, rem = divmod(total_s, 3600)
    m, s = divmod(rem, 60)
    if ms:
        return f"{h:02d}:{m:02d}:{s:02d}.{ms:03d}"
    return f"{h:02d}:{m:02d}:{s:02d}"


def format_slug_time(seconds: float) -> str:
    """Format seconds safely for filenames (e.g. 01m25s or 01h02m10s)."""
    total = max(0, int(round(seconds)))
    h, rem = divmod(total, 3600)
    m, s = divmod(rem, 60)
    if h > 0:
        return f"{h:02d}h{m:02d}m{s:02d}s"
    return f"{m:02d}m{s:02d}s"


def sanitize_filename(name: str, fallback: str = "clip") -> str:
    """Strip unsafe filesystem characters and bound filename length."""
    cleaned = FILENAME_UNSAFE_RE.sub("_", (name or "").strip())
    cleaned = re.sub(r"\s+", " ", cleaned).strip(" ._")
    if not cleaned:
        cleaned = fallback
    return cleaned[:90]


def find_dependencies() -> dict[str, Optional[str]]:
    """Locate yt-dlp (binary or python module) and ffmpeg (PATH or imageio-ffmpeg)."""
    yt_dlp = shutil.which("yt-dlp")
    if not yt_dlp and importlib.util.find_spec("yt_dlp") is not None:
        yt_dlp = f"python:{sys.executable}"

    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg and importlib.util.find_spec("imageio_ffmpeg") is not None:
        try:
            import imageio_ffmpeg  # type: ignore
            candidate = imageio_ffmpeg.get_ffmpeg_exe()
            if candidate and Path(candidate).is_file():
                ffmpeg = candidate
        except Exception:
            ffmpeg = None

    return {"yt_dlp": yt_dlp, "ffmpeg": ffmpeg}


def _yt_dlp_argv(yt_dlp_ref: str) -> list[str]:
    """Expand a yt-dlp locator into the argv prefix for subprocess calls."""
    if yt_dlp_ref.startswith("python:"):
        return [yt_dlp_ref[len("python:"):], "-m", "yt_dlp"]
    return [yt_dlp_ref]


def _require_yt_dlp() -> str:
    deps = find_dependencies()
    if deps["yt_dlp"]:
        return deps["yt_dlp"]
    raise TrimmerError(
        "yt-dlp is not installed. Run: pip install -r backend/requirements.txt"
    )


def _require_ffmpeg() -> str:
    deps = find_dependencies()
    if deps["ffmpeg"]:
        return deps["ffmpeg"]
    raise TrimmerError(
        "ffmpeg is required for trimming but was not found. "
        "Install it with 'winget install Gyan.FFmpeg' (Windows), 'brew install ffmpeg' (macOS), "
        "or 'pip install imageio-ffmpeg'."
    )


def fetch_video_info(raw_url: str, timeout: int = 45) -> dict:
    """Fetch metadata for a YouTube video using yt-dlp --dump-single-json."""
    url = validate_youtube_url(raw_url)
    yt_dlp_bin = _require_yt_dlp()

    cmd = [
        *_yt_dlp_argv(yt_dlp_bin),
        "--no-playlist",
        "--dump-single-json",
        "--skip-download",
        "--no-warnings",
        url,
    ]
    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            shell=False,
        )
    except subprocess.TimeoutExpired as exc:
        raise TrimmerError("Timed out while fetching video info from YouTube.") from exc

    if proc.returncode != 0:
        err_msg = (proc.stderr or proc.stdout or "").strip().splitlines()
        detail = err_msg[-1] if err_msg else "Unknown yt-dlp error."
        raise TrimmerError(f"Could not fetch video info: {detail}")

    try:
        data = json.loads(proc.stdout)
    except json.JSONDecodeError as exc:
        raise TrimmerError("Failed to parse video metadata from YouTube.") from exc

    heights = sorted(
        {
            int(f["height"])
            for f in data.get("formats", [])
            if f.get("vcodec") not in (None, "none") and isinstance(f.get("height"), int)
        },
        reverse=True,
    )
    available_qualities = [str(h) for h in heights if h in {2160, 1440, 1080, 720, 480, 360, 240}]
    if not available_qualities:
        available_qualities = ["720", "480", "360"]

    duration = float(data.get("duration") or 0)
    return {
        "id": data.get("id") or extract_video_id(url),
        "url": url,
        "title": data.get("title") or "YouTube Video",
        "channel": data.get("channel") or data.get("uploader") or "Unknown Channel",
        "duration": duration,
        "duration_formatted": format_timestamp(duration),
        "thumbnail": data.get("thumbnail") or f"https://i.ytimg.com/vi/{extract_video_id(url)}/hqdefault.jpg",
        "is_live": bool(data.get("is_live")),
        "qualities": available_qualities,
    }


def build_yt_dlp_command(
    yt_dlp_bin: str,
    ffmpeg_bin: str,
    req: TrimRequest,
    output_template: str,
) -> list[str]:
    """Construct the safe yt-dlp command array for trimming a section."""
    start_str = format_timestamp_exact(req.start_seconds)
    end_str = format_timestamp_exact(req.end_seconds)
    section = f"*{start_str}-{end_str}"

    cmd = [
        *_yt_dlp_argv(yt_dlp_bin),
        "--no-playlist",
        "--newline",
        "--no-warnings",
        "--ffmpeg-location",
        ffmpeg_bin,
        "--download-sections",
        section,
        "-o",
        output_template,
    ]

    if req.mode == "accurate":
        cmd.append("--force-keyframes-at-cuts")

    if req.format == "mp3":
        cmd.extend([
            "-f", "bestaudio/best",
            "-x",
            "--audio-format", "mp3",
            "--audio-quality", "0",
        ])
    else:
        if req.quality in {"2160", "1440", "1080", "720", "480", "360", "240"}:
            height = req.quality
            fmt = (
                f"bestvideo[height<={height}][ext=mp4]+bestaudio[ext=m4a]"
                f"/bestvideo[height<={height}]+bestaudio"
                f"/best[height<={height}][ext=mp4]"
                f"/best[height<={height}]"
            )
        else:
            fmt = "bestvideo[ext=mp4]+bestaudio[ext=m4a]/bestvideo+bestaudio/best[ext=mp4]/best"

        cmd.extend([
            "-f", fmt,
            "--merge-output-format", "mp4",
        ])
        if req.mode == "accurate":
            # Ensure wide player compatibility (H.264 + AAC + faststart)
            cmd.extend([
                "--postprocessor-args",
                "ffmpeg:-c:v libx264 -preset veryfast -crf 22 -c:a aac -b:a 192k -movflags +faststart",
            ])

    cmd.append(req.url)
    return cmd


def validate_trim_request(payload: dict) -> TrimRequest:
    """Validate incoming JSON payload and return a normalized TrimRequest."""
    url = validate_youtube_url(payload.get("url", ""))
    start = parse_timestamp(payload.get("start", 0))
    end = parse_timestamp(payload.get("end", 0))

    if end <= start:
        raise TrimmerError("End timestamp must be greater than start timestamp.")

    fmt = str(payload.get("format", "mp4")).lower().strip()
    if fmt not in {"mp4", "mp3"}:
        raise TrimmerError("Format must be 'mp4' or 'mp3'.")

    quality = str(payload.get("quality", "720")).lower().strip()
    if quality not in {"best", "2160", "1440", "1080", "720", "480", "360", "240"}:
        quality = "720"

    mode = str(payload.get("mode", "accurate")).lower().strip()
    if mode not in {"accurate", "fast"}:
        mode = "accurate"

    filename = payload.get("filename")
    if isinstance(filename, str):
        filename = filename.strip() or None
    else:
        filename = None

    return TrimRequest(
        url=url,
        start_seconds=start,
        end_seconds=end,
        format=fmt,
        quality=quality,
        mode=mode,
        filename=filename,
    )


def _find_output_file(job_dir: Path, preferred_ext: str) -> Optional[Path]:
    """Locate the finished trimmed media file inside job_dir."""
    candidates = [
        p for p in job_dir.iterdir()
        if p.is_file() and not p.name.endswith((".part", ".ytdl", ".temp"))
    ]
    if not candidates:
        return None
    exact_ext = [p for p in candidates if p.suffix.lower() == f".{preferred_ext}"]
    if exact_ext:
        return max(exact_ext, key=lambda p: p.stat().st_size)
    return max(candidates, key=lambda p: p.stat().st_size)


def run_trim_job(
    req: TrimRequest,
    job_dir: Path,
    progress_cb: Callable[[str, int, str], None],
    cancel_check: Optional[Callable[[], bool]] = None,
) -> tuple[Path, str, dict]:
    """Execute a complete YouTube trim job and return (file_path, download_name, info)."""
    yt_dlp_bin = _require_yt_dlp()
    ffmpeg_bin = _require_ffmpeg()

    progress_cb("fetching", 5, "Fetching video details...")
    info = fetch_video_info(req.url)

    if info.get("is_live"):
        raise TrimmerError("Live streams cannot be trimmed with fixed timestamps.")

    duration = float(info.get("duration") or 0)
    if duration > 0:
        if req.start_seconds >= duration:
            raise TrimmerError(
                f"Start timestamp ({format_timestamp(req.start_seconds)}) exceeds video duration "
                f"({format_timestamp(duration)})."
            )
        if req.end_seconds > duration + 1.0:
            raise TrimmerError(
                f"End timestamp ({format_timestamp(req.end_seconds)}) exceeds video duration "
                f"({format_timestamp(duration)})."
            )
        # Clamp tiny rounding overshoot cleanly
        if req.end_seconds > duration:
            req.end_seconds = duration

    clip_duration = max(0.5, req.end_seconds - req.start_seconds)
    job_dir.mkdir(parents=True, exist_ok=True)

    base_name = sanitize_filename(
        req.filename or info.get("title") or "clip",
        fallback=f"clip_{info.get('id') or 'video'}",
    )
    time_tag = f"{format_slug_time(req.start_seconds)}-{format_slug_time(req.end_seconds)}"
    if req.filename:
        download_name = f"{base_name}.{req.format}"
    else:
        download_name = f"{base_name}_{time_tag}.{req.format}"

    output_template = str(job_dir / "output.%(ext)s")
    cmd = build_yt_dlp_command(yt_dlp_bin, ffmpeg_bin, req, output_template)

    progress_cb("downloading", 15, f"Downloading & trimming ({format_timestamp(req.start_seconds)} → {format_timestamp(req.end_seconds)})...")

    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        shell=False,
    )

    recent_lines: list[str] = []
    assert proc.stdout is not None
    try:
        for raw_line in proc.stdout:
            if cancel_check and cancel_check():
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                raise TrimmerError("Job was cancelled.")

            line = raw_line.strip()
            if not line:
                continue
            recent_lines.append(line)
            if len(recent_lines) > 25:
                recent_lines.pop(0)

            match_dl = PROGRESS_RE.search(line)
            if match_dl:
                pct = float(match_dl.group(1))
                mapped = 15 + int(pct * 0.7)
                progress_cb("downloading", min(mapped, 85), f"Downloading segment... {pct:.0f}%")
                continue

            match_ff = FFMPEG_TIME_RE.search(line)
            if match_ff:
                hh, mm, ss = int(match_ff.group(1)), int(match_ff.group(2)), float(match_ff.group(3))
                elapsed = hh * 3600 + mm * 60 + ss
                ratio = min(1.0, elapsed / clip_duration)
                mapped = 20 + int(ratio * 70)
                progress_cb("trimming", min(mapped, 92), f"Trimming clip... {int(ratio * 100)}%")
                continue

            if "[ExtractAudio]" in line or "[Merger]" in line or "[VideoConvertor]" in line:
                progress_cb("trimming", 92, "Finalizing output file...")

        return_code = proc.wait()
    finally:
        if proc.stdout:
            proc.stdout.close()

    if return_code != 0:
        detail = recent_lines[-1] if recent_lines else "yt-dlp failed while trimming."
        raise TrimmerError(f"Trim failed: {detail}")

    output_file = _find_output_file(job_dir, req.format)
    if not output_file or output_file.stat().st_size == 0:
        raise TrimmerError("Trim finished, but no output file was created.")

    progress_cb("ready", 100, "Clip ready! Starting download...")
    return output_file, download_name, info


def cleanup_old_jobs(base_dir: Path, max_age_seconds: int = 3600) -> int:
    """Remove temporary job directories older than max_age_seconds."""
    if not base_dir.exists():
        return 0
    now = time.time()
    removed = 0
    for child in list(base_dir.iterdir()):
        if not child.is_dir():
            continue
        try:
            age = now - child.stat().st_mtime
            if age > max_age_seconds:
                shutil.rmtree(child, ignore_errors=True)
                removed += 1
        except OSError:
            continue
    return removed
