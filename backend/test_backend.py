"""Automated unit & HTTP integration tests for ClipCut backend (no network needed)."""

from __future__ import annotations

import json
import threading
import unittest
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from server import create_server
from trimmer import (
    TrimRequest,
    TrimmerError,
    build_yt_dlp_command,
    extract_video_id,
    format_slug_time,
    format_timestamp,
    format_timestamp_exact,
    parse_timestamp,
    sanitize_filename,
    validate_trim_request,
    validate_youtube_url,
)


class TrimmerUtilsTests(unittest.TestCase):
    def test_extract_video_id_formats(self) -> None:
        self.assertEqual(extract_video_id("https://www.youtube.com/watch?v=dQw4w9WgXcQ"), "dQw4w9WgXcQ")
        self.assertEqual(extract_video_id("https://youtu.be/dQw4w9WgXcQ?t=42"), "dQw4w9WgXcQ")
        self.assertEqual(extract_video_id("https://www.youtube.com/shorts/dQw4w9WgXcQ"), "dQw4w9WgXcQ")
        self.assertEqual(extract_video_id("https://m.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123"), "dQw4w9WgXcQ")
        self.assertEqual(extract_video_id("https://www.youtube.com/embed/dQw4w9WgXcQ"), "dQw4w9WgXcQ")
        self.assertEqual(extract_video_id("https://www.youtube.com/live/dQw4w9WgXcQ"), "dQw4w9WgXcQ")

    def test_reject_invalid_urls(self) -> None:
        self.assertIsNone(extract_video_id("https://evil.example.com/watch?v=dQw4w9WgXcQ"))
        self.assertIsNone(extract_video_id("file:///etc/passwd"))
        self.assertIsNone(extract_video_id("not a url"))
        self.assertIsNone(extract_video_id("https://www.youtube.com/watch?v=short"))
        with self.assertRaises(TrimmerError):
            validate_youtube_url("https://vimeo.com/123456")

    def test_parse_and_format_timestamps(self) -> None:
        self.assertEqual(parse_timestamp("01:25"), 85.0)
        self.assertEqual(parse_timestamp("01:02:10"), 3730.0)
        self.assertEqual(parse_timestamp("95"), 95.0)
        self.assertEqual(parse_timestamp(12.5), 12.5)
        self.assertEqual(format_timestamp(85), "01:25")
        self.assertEqual(format_timestamp(3730), "01:02:10")
        self.assertEqual(format_timestamp_exact(85.25), "00:01:25.250")
        self.assertEqual(format_slug_time(3730), "01h02m10s")

        with self.assertRaises(TrimmerError):
            parse_timestamp("01:75")
        with self.assertRaises(TrimmerError):
            parse_timestamp("-10")
        with self.assertRaises(TrimmerError):
            parse_timestamp("abc")

    def test_sanitize_filename(self) -> None:
        self.assertEqual(sanitize_filename('My: Cool/Video? *Clip*'), "My_ Cool_Video_ _Clip")
        self.assertEqual(sanitize_filename("   "), "clip")

    def test_validate_trim_request(self) -> None:
        req = validate_trim_request({
            "url": "https://youtu.be/dQw4w9WgXcQ",
            "start": "00:10",
            "end": "00:45",
            "format": "mp4",
            "quality": "1080",
            "mode": "accurate",
            "filename": "intro",
        })
        self.assertEqual(req.url, "https://www.youtube.com/watch?v=dQw4w9WgXcQ")
        self.assertEqual(req.start_seconds, 10.0)
        self.assertEqual(req.end_seconds, 45.0)

        with self.assertRaises(TrimmerError):
            validate_trim_request({
                "url": "https://youtu.be/dQw4w9WgXcQ",
                "start": "01:00",
                "end": "00:30",
            })

    def test_build_yt_dlp_command(self) -> None:
        req = TrimRequest(
            url="https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            start_seconds=10,
            end_seconds=42,
            format="mp4",
            quality="720",
            mode="accurate",
        )
        cmd = build_yt_dlp_command("yt-dlp", "ffmpeg", req, "/tmp/out.%(ext)s")
        self.assertIn("--download-sections", cmd)
        self.assertIn("*00:00:10-00:00:42", cmd)
        self.assertIn("--force-keyframes-at-cuts", cmd)
        self.assertIn("--merge-output-format", cmd)

        audio_req = TrimRequest(
            url="https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            start_seconds=0,
            end_seconds=30,
            format="mp3",
            mode="fast",
        )
        audio_cmd = build_yt_dlp_command("yt-dlp", "ffmpeg", audio_req, "/tmp/out.%(ext)s")
        self.assertIn("--audio-format", audio_cmd)
        self.assertIn("mp3", audio_cmd)
        self.assertNotIn("--force-keyframes-at-cuts", audio_cmd)


class ServerHttpTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.server = create_server("127.0.0.1", 0)
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.shutdown()
        cls.server.server_close()

    def _url(self, path: str) -> str:
        return f"http://127.0.0.1:{self.port}{path}"

    def test_health_endpoint(self) -> None:
        with urlopen(self._url("/api/health"), timeout=5) as resp:
            self.assertEqual(resp.status, 200)
            data = json.loads(resp.read().decode("utf-8"))
            self.assertTrue(data["ok"])
            self.assertEqual(data["service"], "ClipCut Backend")

    def test_trim_validation_error(self) -> None:
        req = Request(
            self._url("/api/trim"),
            data=json.dumps({"url": "https://example.com/bad", "start": 0, "end": 10}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with self.assertRaises(HTTPError) as ctx:
            urlopen(req, timeout=5)
        self.assertEqual(ctx.exception.code, 400)
        payload = json.loads(ctx.exception.read().decode("utf-8"))
        self.assertFalse(payload["ok"])

    def test_missing_job_returns_404(self) -> None:
        with self.assertRaises(HTTPError) as ctx:
            urlopen(self._url("/api/jobs/nonexistent123"), timeout=5)
        self.assertEqual(ctx.exception.code, 404)


if __name__ == "__main__":
    unittest.main()
