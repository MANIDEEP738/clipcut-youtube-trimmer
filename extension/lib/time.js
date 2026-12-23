/**
 * Shared YouTube URL validation and timestamp formatting utilities.
 * Loaded by popup.html (and safe for reuse without external dependencies).
 */
(function (global) {
  "use strict";

  const ALLOWED_HOSTS = new Set([
    "youtube.com",
    "www.youtube.com",
    "m.youtube.com",
    "music.youtube.com",
    "youtu.be",
    "www.youtu.be",
  ]);

  const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

  function extractVideoId(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") return null;
    const trimmed = rawUrl.trim();
    let parsed;
    try {
      parsed = new URL(trimmed.startsWith("http") ? trimmed : `https://${trimmed}`);
    } catch {
      return null;
    }

    const host = parsed.hostname.toLowerCase();
    if (!ALLOWED_HOSTS.has(host)) return null;

    if (host.endsWith("youtu.be")) {
      const candidate = parsed.pathname.replace(/^\/+/, "").split("/")[0];
      return VIDEO_ID_RE.test(candidate) ? candidate : null;
    }

    if (parsed.pathname === "/watch") {
      const candidate = parsed.searchParams.get("v") || "";
      return VIDEO_ID_RE.test(candidate) ? candidate : null;
    }

    const parts = parsed.pathname.split("/").filter(Boolean);
    if (parts.length >= 2 && ["shorts", "embed", "live", "v"].includes(parts[0])) {
      return VIDEO_ID_RE.test(parts[1]) ? parts[1] : null;
    }

    return null;
  }

  function normalizeYouTubeUrl(rawUrl) {
    const id = extractVideoId(rawUrl);
    return id ? `https://www.youtube.com/watch?v=${id}` : null;
  }

  function parseTimestamp(value) {
    if (typeof value === "number") {
      return Number.isFinite(value) && value >= 0 ? value : null;
    }
    if (typeof value !== "string") return null;
    const text = value.trim();
    if (!text) return null;

    if (!text.includes(":")) {
      const n = Number(text);
      return Number.isFinite(n) && n >= 0 ? n : null;
    }

    const parts = text.split(":");
    if (parts.length !== 2 && parts.length !== 3) return null;
    const nums = parts.map((p) => (p.trim() === "" ? NaN : Number(p.trim())));
    if (nums.some((n) => !Number.isFinite(n) || n < 0)) return null;

    if (nums.length === 2) {
      const [m, s] = nums;
      if (s >= 60) return null;
      return m * 60 + s;
    }

    const [h, m, s] = nums;
    if (m >= 60 || s >= 60) return null;
    return h * 3600 + m * 60 + s;
  }

  function formatTimestamp(seconds, forceHours = false) {
    const total = Math.max(0, Math.round(Number(seconds) || 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (n) => String(n).padStart(2, "0");
    if (h > 0 || forceHours) {
      return `${pad(h)}:${pad(m)}:${pad(s)}`;
    }
    return `${pad(m)}:${pad(s)}`;
  }

  function formatFileSize(bytes) {
    const b = Number(bytes) || 0;
    if (b < 1024) return `${b} B`;
    if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
    return `${(b / (1024 * 1024)).toFixed(2)} MB`;
  }

  function formatRelativeTime(timestampMs) {
    const diffSec = Math.max(0, Math.floor((Date.now() - timestampMs) / 1000));
    if (diffSec < 60) return "Just now";
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
    return `${Math.floor(diffSec / 86400)}d ago`;
  }

  global.ClipCutTime = {
    extractVideoId,
    normalizeYouTubeUrl,
    parseTimestamp,
    formatTimestamp,
    formatFileSize,
    formatRelativeTime,
  };
})(typeof window !== "undefined" ? window : globalThis);
