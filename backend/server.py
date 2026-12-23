"""Local HTTP backend for the ClipCut YouTube Video Trimmer Chrome extension."""

from __future__ import annotations

import json
import mimetypes
import os
import sys
import tempfile
import threading
import time
import uuid
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, quote, urlparse

from trimmer import (
    TrimmerError,
    cleanup_old_jobs,
    fetch_video_info,
    find_dependencies,
    format_timestamp,
    run_trim_job,
    validate_trim_request,
)

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = int(os.environ.get("CLIPCUT_PORT", "8765"))
JOBS_ROOT = Path(tempfile.gettempdir()) / "clipcut_youtube_trimmer_jobs"
MAX_BODY_BYTES = 64 * 1024  # 64 KB


class JobStore:
    """Thread-safe in-memory store for background trim jobs."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._jobs: dict[str, dict[str, Any]] = {}

    def create(self, payload: dict[str, Any]) -> dict[str, Any]:
        job_id = uuid.uuid4().hex[:12]
        now = time.time()
        record: dict[str, Any] = {
            "id": job_id,
            "status": "queued",
            "progress": 0,
            "message": "Queued for trimming...",
            "created_at": now,
            "updated_at": now,
            "error": None,
            "file_path": None,
            "filename": None,
            "file_size": 0,
            "video": None,
            "start": payload.get("start"),
            "end": payload.get("end"),
            "format": payload.get("format", "mp4"),
            "cancelled": False,
        }
        with self._lock:
            self._jobs[job_id] = record
        return dict(record)

    def update(self, job_id: str, **fields: Any) -> None:
        with self._lock:
            job = self._jobs.get(job_id)
            if not job:
                return
            job.update(fields)
            job["updated_at"] = time.time()

    def get(self, job_id: str) -> dict[str, Any] | None:
        with self._lock:
            job = self._jobs.get(job_id)
            return dict(job) if job else None

    def public_view(self, job_id: str) -> dict[str, Any] | None:
        job = self.get(job_id)
        if not job:
            return None
        return {
            "id": job["id"],
            "status": job["status"],
            "progress": job["progress"],
            "message": job["message"],
            "error": job["error"],
            "filename": job["filename"],
            "file_size": job["file_size"],
            "video": job["video"],
            "format": job["format"],
            "download_url": f"/api/download/{job['id']}" if job["status"] == "ready" else None,
            "created_at": job["created_at"],
        }

    def prune_old(self, max_age_seconds: int = 3600) -> None:
        now = time.time()
        with self._lock:
            stale = [jid for jid, job in self._jobs.items() if now - job["updated_at"] > max_age_seconds]
            for jid in stale:
                self._jobs.pop(jid, None)


STORE = JobStore()


def _run_job_worker(job_id: str, req) -> None:
    job_dir = JOBS_ROOT / job_id

    def progress_cb(status: str, progress: int, message: str) -> None:
        STORE.update(job_id, status=status, progress=progress, message=message)

    def cancel_check() -> bool:
        job = STORE.get(job_id)
        return bool(job and job.get("cancelled"))

    try:
        output_path, download_name, info = run_trim_job(
            req,
            job_dir=job_dir,
            progress_cb=progress_cb,
            cancel_check=cancel_check,
        )
        STORE.update(
            job_id,
            status="ready",
            progress=100,
            message="Clip ready!",
            file_path=str(output_path),
            filename=download_name,
            file_size=output_path.stat().st_size,
            video={
                "id": info.get("id"),
                "title": info.get("title"),
                "channel": info.get("channel"),
                "thumbnail": info.get("thumbnail"),
                "duration": info.get("duration"),
                "start": req.start_seconds,
                "end": req.end_seconds,
                "start_formatted": format_timestamp(req.start_seconds),
                "end_formatted": format_timestamp(req.end_seconds),
                "clip_duration": round(req.end_seconds - req.start_seconds, 2),
                "clip_duration_formatted": format_timestamp(req.end_seconds - req.start_seconds),
            },
        )
    except TrimmerError as exc:
        current = STORE.get(job_id)
        status = "cancelled" if current and current.get("cancelled") else "error"
        STORE.update(job_id, status=status, error=str(exc), message=str(exc))
    except Exception as exc:  # pragma: no cover - safety net
        STORE.update(job_id, status="error", error=f"Unexpected error: {exc}", message=str(exc))


def _start_cleanup_loop() -> None:
    def _loop() -> None:
        while True:
            time.sleep(600)
            cleanup_old_jobs(JOBS_ROOT, max_age_seconds=3600)
            STORE.prune_old(max_age_seconds=3600)

    t = threading.Thread(target=_loop, daemon=True)
    t.start()


class ClipCutHandler(BaseHTTPRequestHandler):
    server_version = "ClipCutBackend/1.0"

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        # Concise server logs
        sys.stdout.write(f"[ClipCut] {self.address_string()} - {format % args}\n")
        sys.stdout.flush()

    def _set_cors_headers(self) -> None:
        origin = self.headers.get("Origin", "")
        if origin.startswith(("chrome-extension://", "http://127.0.0.1", "http://localhost")):
            self.send_header("Access-Control-Allow-Origin", origin)
        else:
            self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Expose-Headers", "Content-Disposition, Content-Length")

    def _send_json(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self._set_cors_headers()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self) -> dict[str, Any]:
        length_hdr = self.headers.get("Content-Length")
        if not length_hdr:
            return {}
        try:
            length = int(length_hdr)
        except ValueError as exc:
            raise TrimmerError("Invalid Content-Length header.") from exc
        if length <= 0:
            return {}
        if length > MAX_BODY_BYTES:
            raise TrimmerError("Request body too large.")
        raw = self.rfile.read(length)
        try:
            data = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise TrimmerError("Request body must be valid JSON.") from exc
        if not isinstance(data, dict):
            raise TrimmerError("JSON payload must be an object.")
        return data

    def do_OPTIONS(self) -> None:  # noqa: N802
        self.send_response(HTTPStatus.NO_CONTENT)
        self._set_cors_headers()
        self.end_headers()

    def do_GET(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        path = parsed.path.rstrip("/") or "/"
        qs = parse_qs(parsed.query)

        if path == "/api/health":
            deps = find_dependencies()
            self._send_json(HTTPStatus.OK, {
                "ok": True,
                "service": "ClipCut Backend",
                "version": "1.0.0",
                "yt_dlp": bool(deps["yt_dlp"]),
                "ffmpeg": bool(deps["ffmpeg"]),
                "ready": bool(deps["yt_dlp"] and deps["ffmpeg"]),
            })
            return

        if path == "/api/info":
            raw_url = (qs.get("url") or [""])[0]
            try:
                info = fetch_video_info(raw_url)
                self._send_json(HTTPStatus.OK, {"ok": True, "video": info})
            except TrimmerError as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(exc)})
            return

        if path.startswith("/api/jobs/"):
            job_id = path.split("/api/jobs/", 1)[1].strip("/")
            view = STORE.public_view(job_id)
            if not view:
                self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "Job not found."})
                return
            self._send_json(HTTPStatus.OK, {"ok": True, "job": view})
            return

        if path.startswith("/api/download/"):
            job_id = path.split("/api/download/", 1)[1].strip("/")
            self._serve_download(job_id)
            return

        self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "Endpoint not found."})

    def do_POST(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        path = parsed.path.rstrip("/")

        if path == "/api/trim":
            try:
                payload = self._read_json()
                req = validate_trim_request(payload)
            except TrimmerError as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(exc)})
                return

            job = STORE.create(payload)
            worker = threading.Thread(
                target=_run_job_worker,
                args=(job["id"], req),
                daemon=True,
            )
            worker.start()

            self._send_json(
                HTTPStatus.ACCEPTED,
                {"ok": True, "job": STORE.public_view(job["id"])},
            )
            return

        if path.startswith("/api/jobs/") and path.endswith("/cancel"):
            job_id = path[len("/api/jobs/"):-len("/cancel")].strip("/")
            job = STORE.get(job_id)
            if not job:
                self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "Job not found."})
                return
            STORE.update(job_id, cancelled=True, message="Cancelling...")
            self._send_json(HTTPStatus.OK, {"ok": True, "job": STORE.public_view(job_id)})
            return

        self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "Endpoint not found."})

    def _serve_download(self, job_id: str) -> None:
        job = STORE.get(job_id)
        if not job:
            self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "Download not found."})
            return
        if job["status"] != "ready" or not job.get("file_path"):
            self._send_json(HTTPStatus.CONFLICT, {"ok": False, "error": "Clip is not ready yet."})
            return

        file_path = Path(job["file_path"]).resolve()
        jobs_root_resolved = JOBS_ROOT.resolve()
        # Prevent any path traversal outside temp job directory
        if jobs_root_resolved not in file_path.parents or not file_path.is_file():
            self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "Trimmed file is no longer available."})
            return

        download_name = job.get("filename") or file_path.name
        mime_type, _ = mimetypes.guess_type(download_name)
        if not mime_type:
            mime_type = "video/mp4" if file_path.suffix.lower() == ".mp4" else "application/octet-stream"

        file_size = file_path.stat().st_size
        ascii_fallback = download_name.encode("ascii", "ignore").decode("ascii").replace('"', "_") or "clip.mp4"
        encoded_name = quote(download_name)

        self.send_response(HTTPStatus.OK)
        self._set_cors_headers()
        self.send_header("Content-Type", mime_type)
        self.send_header("Content-Length", str(file_size))
        self.send_header(
            "Content-Disposition",
            f'attachment; filename="{ascii_fallback}"; filename*=UTF-8\'\'{encoded_name}',
        )
        self.send_header("Cache-Control", "no-store")
        self.end_headers()

        with file_path.open("rb") as f:
            while True:
                chunk = f.read(256 * 1024)
                if not chunk:
                    break
                try:
                    self.wfile.write(chunk)
                except BrokenPipeError:
                    break


def create_server(host: str = DEFAULT_HOST, port: int = DEFAULT_PORT) -> ThreadingHTTPServer:
    JOBS_ROOT.mkdir(parents=True, exist_ok=True)
    return ThreadingHTTPServer((host, port), ClipCutHandler)


def main() -> None:
    port = DEFAULT_PORT
    if len(sys.argv) > 1:
        try:
            port = int(sys.argv[1])
        except ValueError:
            pass

    deps = find_dependencies()
    print("=" * 56)
    print("  ClipCut — YouTube Video Trimmer Local Backend")
    print("=" * 56)
    print(f"  Server URL : http://{DEFAULT_HOST}:{port}")
    print(f"  yt-dlp     : {'OK (' + deps['yt_dlp'] + ')' if deps['yt_dlp'] else 'MISSING (run: pip install yt-dlp)'}")
    print(f"  ffmpeg     : {'OK (' + deps['ffmpeg'] + ')' if deps['ffmpeg'] else 'MISSING (install ffmpeg)'}")
    print("  Keep this window open while using the Chrome extension.")
    print("  Press Ctrl+C to stop.")
    print("=" * 56)

    cleanup_old_jobs(JOBS_ROOT, max_age_seconds=3600)
    _start_cleanup_loop()

    server = create_server(DEFAULT_HOST, port)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n[ClipCut] Shutting down...")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
