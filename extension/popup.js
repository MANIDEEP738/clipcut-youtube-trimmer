/**
 * ClipCut Chrome Extension — Popup Controller
 */
(function () {
  "use strict";

  const {
    extractVideoId,
    normalizeYouTubeUrl,
    parseTimestamp,
    formatTimestamp,
    formatFileSize,
    formatRelativeTime,
  } = window.ClipCutTime;

  const DEFAULT_BACKEND_URL = "http://127.0.0.1:8765";
  const MAX_HISTORY = 30;
  const POLL_INTERVAL_MS = 800;

  const state = {
    backendUrl: DEFAULT_BACKEND_URL,
    engineOnline: false,
    engineReady: false,
    video: null,       // { id, url, title, channel, duration, thumbnail, qualities }
    maxDuration: 600,  // default slider span before metadata loads
    activeJobId: null,
    pollTimer: null,
    history: [],
  };

  // DOM helpers
  const $ = (id) => document.getElementById(id);

  const els = {
    engineStatusBtn: $("engineStatusBtn"),
    engineStatusText: $("engineStatusText"),
    offlineBanner: $("offlineBanner"),
    retryHealthBtn: $("retryHealthBtn"),
    depsBanner: $("depsBanner"),
    depsBannerText: $("depsBannerText"),

    tabs: Array.from(document.querySelectorAll(".tab")),
    tabPanels: {
      trim: $("tab-trim"),
      history: $("tab-history"),
      settings: $("tab-settings"),
    },
    historyCount: $("historyCount"),

    urlInput: $("urlInput"),
    useTabBtn: $("useTabBtn"),
    fetchBtn: $("fetchBtn"),
    urlError: $("urlError"),

    videoCard: $("videoCard"),
    videoThumb: $("videoThumb"),
    videoTitle: $("videoTitle"),
    videoChannel: $("videoChannel"),
    videoDuration: $("videoDuration"),
    previewClipBtn: $("previewClipBtn"),

    clipLengthBadge: $("clipLengthBadge"),
    rangeStart: $("rangeStart"),
    rangeEnd: $("rangeEnd"),
    timelineFill: $("timelineFill"),
    timelineMidTick: $("timelineMidTick"),
    timelineMaxTick: $("timelineMaxTick"),

    startInput: $("startInput"),
    endInput: $("endInput"),
    setStartNowBtn: $("setStartNowBtn"),
    setEndNowBtn: $("setEndNowBtn"),
    timeError: $("timeError"),

    formatSelect: $("formatSelect"),
    qualityGroup: $("qualityGroup"),
    qualitySelect: $("qualitySelect"),
    modeSelect: $("modeSelect"),
    filenameInput: $("filenameInput"),

    progressCard: $("progressCard"),
    progressStatus: $("progressStatus"),
    progressPct: $("progressPct"),
    progressFill: $("progressFill"),
    progressMeta: $("progressMeta"),
    cancelJobBtn: $("cancelJobBtn"),

    actionMessage: $("actionMessage"),
    trimBtn: $("trimBtn"),
    trimBtnLabel: $("trimBtnLabel"),

    historyList: $("historyList"),
    historyEmpty: $("historyEmpty"),
    clearHistoryBtn: $("clearHistoryBtn"),

    backendUrlInput: $("backendUrlInput"),
    saveSettingsBtn: $("saveSettingsBtn"),
    diagServer: $("diagServer"),
    diagYtDlp: $("diagYtDlp"),
    diagFfmpeg: $("diagFfmpeg"),
  };

  /* -------------------- Storage Helpers -------------------- */

  function storageGet(keys) {
    return new Promise((resolve) => chrome.storage.local.get(keys, resolve));
  }

  function storageSet(obj) {
    return new Promise((resolve) => chrome.storage.local.set(obj, resolve));
  }

  function cleanBackendUrl(raw) {
    const trimmed = String(raw || "").trim().replace(/\/+$/, "");
    if (!trimmed) return DEFAULT_BACKEND_URL;
    if (!/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(trimmed)) {
      return null;
    }
    return trimmed;
  }

  /* -------------------- Tabs & Messages -------------------- */

  function switchTab(name) {
    for (const tab of els.tabs) {
      const isActive = tab.dataset.tab === name;
      tab.classList.toggle("active", isActive);
      tab.setAttribute("aria-selected", String(isActive));
    }
    for (const [key, panel] of Object.entries(els.tabPanels)) {
      panel.classList.toggle("active", key === name);
    }
  }

  function showError(el, msg) {
    if (!msg) {
      el.textContent = "";
      el.classList.add("hidden");
    } else {
      el.textContent = msg;
      el.classList.remove("hidden");
    }
  }

  function showActionMessage(msg, kind = "success") {
    if (!msg) {
      els.actionMessage.textContent = "";
      els.actionMessage.className = "action-msg hidden";
      return;
    }
    els.actionMessage.textContent = msg;
    els.actionMessage.className = `action-msg ${kind}`;
  }

  /* -------------------- Engine Health -------------------- */

  async function checkEngineHealth() {
    els.engineStatusBtn.className = "status-pill status-checking";
    els.engineStatusText.textContent = "Checking…";

    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 3500);
      const res = await fetch(`${state.backendUrl}/api/health`, {
        signal: controller.signal,
        cache: "no-store",
      });
      clearTimeout(timeoutId);
      const data = await res.json();

      if (!res.ok || !data.ok) {
        throw new Error("Unexpected health response");
      }

      state.engineOnline = true;
      state.engineReady = Boolean(data.ready);

      els.diagServer.textContent = "Online";
      els.diagServer.className = "diag-ok";
      els.diagYtDlp.textContent = data.yt_dlp ? "Ready" : "Missing";
      els.diagYtDlp.className = data.yt_dlp ? "diag-ok" : "diag-bad";
      els.diagFfmpeg.textContent = data.ffmpeg ? "Ready" : "Missing";
      els.diagFfmpeg.className = data.ffmpeg ? "diag-ok" : "diag-bad";

      els.offlineBanner.classList.add("hidden");

      if (state.engineReady) {
        els.engineStatusBtn.className = "status-pill status-online";
        els.engineStatusText.textContent = "Engine Online";
        els.depsBanner.classList.add("hidden");
      } else {
        const missing = [];
        if (!data.yt_dlp) missing.push("yt-dlp");
        if (!data.ffmpeg) missing.push("ffmpeg");
        els.engineStatusBtn.className = "status-pill status-warn";
        els.engineStatusText.textContent = "Setup Needed";
        els.depsBannerText.textContent = `Missing: ${missing.join(" & ")}. Run: pip install -r backend/requirements.txt`;
        els.depsBanner.classList.remove("hidden");
      }
      return true;
    } catch {
      state.engineOnline = false;
      state.engineReady = false;
      els.engineStatusBtn.className = "status-pill status-offline";
      els.engineStatusText.textContent = "Engine Offline";
      els.offlineBanner.classList.remove("hidden");
      els.depsBanner.classList.add("hidden");

      els.diagServer.textContent = "Offline";
      els.diagServer.className = "diag-bad";
      els.diagYtDlp.textContent = "—";
      els.diagYtDlp.className = "";
      els.diagFfmpeg.textContent = "—";
      els.diagFfmpeg.className = "";
      return false;
    }
  }

  /* -------------------- Timeline & Timestamps -------------------- */

  function updateSliderVisuals(startSec, endSec) {
    const max = Math.max(1, state.maxDuration);
    const s = Math.max(0, Math.min(startSec, max));
    const e = Math.max(s, Math.min(endSec, max));
    const leftPct = (s / max) * 100;
    const widthPct = Math.max(0, ((e - s) / max) * 100);
    els.timelineFill.style.left = `${leftPct}%`;
    els.timelineFill.style.width = `${widthPct}%`;

    const clipLen = Math.max(0, e - s);
    els.clipLengthBadge.textContent = `Clip: ${formatTimestamp(clipLen)}`;
  }

  function setSliderBounds(durationSec) {
    const max = Math.max(10, Math.round(durationSec || 600));
    state.maxDuration = max;
    els.rangeStart.max = String(max);
    els.rangeEnd.max = String(max);
    els.timelineMidTick.textContent = formatTimestamp(max / 2);
    els.timelineMaxTick.textContent = formatTimestamp(max);
  }

  function validateTimestamps({ silent = false } = {}) {
    const start = parseTimestamp(els.startInput.value);
    const end = parseTimestamp(els.endInput.value);

    if (start === null) {
      if (!silent) showError(els.timeError, "Invalid start timestamp. Use MM:SS, HH:MM:SS, or seconds.");
      return null;
    }
    if (end === null) {
      if (!silent) showError(els.timeError, "Invalid end timestamp. Use MM:SS, HH:MM:SS, or seconds.");
      return null;
    }
    if (end <= start) {
      if (!silent) showError(els.timeError, "End timestamp must be greater than start timestamp.");
      return null;
    }
    if (state.video && state.video.duration > 0) {
      if (start >= state.video.duration) {
        if (!silent) {
          showError(
            els.timeError,
            `Start time must be before video end (${formatTimestamp(state.video.duration)}).`
          );
        }
        return null;
      }
      if (end > state.video.duration + 1) {
        if (!silent) {
          showError(
            els.timeError,
            `End time cannot exceed video length (${formatTimestamp(state.video.duration)}).`
          );
        }
        return null;
      }
    }

    showError(els.timeError, "");
    return { start, end };
  }

  function syncSlidersFromInputs() {
    const start = parseTimestamp(els.startInput.value);
    const end = parseTimestamp(els.endInput.value);
    if (start === null || end === null) return;

    if (!state.video && end > state.maxDuration) {
      setSliderBounds(end);
    }

    els.rangeStart.value = String(Math.min(Math.round(start), state.maxDuration));
    els.rangeEnd.value = String(Math.min(Math.round(end), state.maxDuration));
    updateSliderVisuals(start, end);
    validateTimestamps({ silent: false });
  }

  function onRangeInput(changed) {
    let s = Number(els.rangeStart.value);
    let e = Number(els.rangeEnd.value);
    const minGap = 1;

    if (changed === "start" && s >= e) {
      s = Math.max(0, e - minGap);
      els.rangeStart.value = String(s);
    } else if (changed === "end" && e <= s) {
      e = Math.min(state.maxDuration, s + minGap);
      els.rangeEnd.value = String(e);
    }

    const useHours = state.maxDuration >= 3600;
    els.startInput.value = formatTimestamp(s, useHours);
    els.endInput.value = formatTimestamp(e, useHours);
    updateSliderVisuals(s, e);
    validateTimestamps({ silent: false });
  }

  function updateQualityDropdown(qualities) {
    const prev = els.qualitySelect.value;
    const labelMap = {
      "2160": "4K (2160p)",
      "1440": "2K (1440p)",
      "1080": "1080p HD",
      "720": "720p HD",
      "480": "480p SD",
      "360": "360p",
      "240": "240p",
    };

    els.qualitySelect.replaceChildren();
    const bestOpt = document.createElement("option");
    bestOpt.value = "best";
    bestOpt.textContent = "Best Available";
    els.qualitySelect.appendChild(bestOpt);

    const list = Array.isArray(qualities) && qualities.length > 0 ? qualities : ["1080", "720", "480", "360"];
    for (const q of list) {
      const opt = document.createElement("option");
      opt.value = q;
      opt.textContent = labelMap[q] || `${q}p`;
      els.qualitySelect.appendChild(opt);
    }

    if ([...els.qualitySelect.options].some((o) => o.value === prev)) {
      els.qualitySelect.value = prev;
    } else if ([...els.qualitySelect.options].some((o) => o.value === "720")) {
      els.qualitySelect.value = "720";
    } else {
      els.qualitySelect.value = "best";
    }
  }

  function syncFormatVisibility() {
    const isAudio = els.formatSelect.value === "mp3";
    els.qualityGroup.classList.toggle("hidden", isAudio);
    const optionsGrid = els.qualityGroup.parentElement;
    optionsGrid.classList.toggle("two-col", isAudio);
  }

  /* -------------------- Active Tab & Content Script -------------------- */

  function queryActiveTab() {
    return new Promise((resolve) => {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        resolve(tabs && tabs[0] ? tabs[0] : null);
      });
    });
  }

  async function getActiveYouTubeState() {
    const tab = await queryActiveTab();
    if (!tab || !tab.id || !tab.url || !extractVideoId(tab.url)) {
      return null;
    }

    return new Promise((resolve) => {
      chrome.tabs.sendMessage(tab.id, { type: "GET_VIDEO_STATE" }, (res) => {
        if (chrome.runtime.lastError || !res || !res.ok) {
          resolve({ url: tab.url, currentTime: 0, duration: 0, title: tab.title || "" });
        } else {
          resolve({ ...res.state, tabId: tab.id });
        }
      });
    });
  }

  async function handleUseActiveTab(autoLoad = true) {
    const ytState = await getActiveYouTubeState();
    if (!ytState) {
      showError(els.urlError, "Active tab is not a YouTube video. Paste any YouTube link instead.");
      return;
    }
    const clean = normalizeYouTubeUrl(ytState.url);
    els.urlInput.value = clean;
    showError(els.urlError, "");

    if (ytState.duration > 0) {
      setSliderBounds(ytState.duration);
      const startSec = Math.floor(ytState.currentTime || 0);
      const endSec = Math.min(Math.round(ytState.duration), startSec + 30);
      const useHours = ytState.duration >= 3600;
      els.startInput.value = formatTimestamp(startSec, useHours);
      els.endInput.value = formatTimestamp(Math.max(startSec + 1, endSec), useHours);
      syncSlidersFromInputs();
    }

    if (autoLoad && state.engineOnline) {
      await fetchVideoMetadata();
    } else if (ytState.url) {
      showBasicPreview(clean, ytState.title, ytState.duration);
    }
  }

  function showBasicPreview(url, title, duration) {
    const id = extractVideoId(url);
    if (!id) return;
    els.videoThumb.src = `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
    els.videoTitle.textContent = title || "YouTube Video";
    els.videoChannel.textContent = "Click Load for full details";
    els.videoDuration.textContent = duration > 0 ? formatTimestamp(duration) : "—";
    els.videoCard.classList.remove("hidden");
  }

  async function grabCurrentTime(target) {
    const ytState = await getActiveYouTubeState();
    if (!ytState) {
      showError(els.timeError, "Open a YouTube video in the active tab to grab playback time.");
      return;
    }
    const sec = Math.floor(ytState.currentTime || 0);
    const useHours = (ytState.duration || state.maxDuration) >= 3600;

    if (target === "start") {
      els.startInput.value = formatTimestamp(sec, useHours);
      const currentEnd = parseTimestamp(els.endInput.value) || 0;
      if (currentEnd <= sec) {
        const fallbackEnd = ytState.duration > 0 ? Math.min(Math.round(ytState.duration), sec + 30) : sec + 30;
        els.endInput.value = formatTimestamp(Math.max(sec + 1, fallbackEnd), useHours);
      }
    } else {
      els.endInput.value = formatTimestamp(sec, useHours);
    }
    syncSlidersFromInputs();
  }

  async function handlePreviewClip() {
    const url = normalizeYouTubeUrl(els.urlInput.value);
    if (!url) {
      showError(els.urlError, "Enter a valid YouTube link first.");
      return;
    }
    const start = parseTimestamp(els.startInput.value) || 0;
    const ytState = await getActiveYouTubeState();
    if (ytState && ytState.tabId && normalizeYouTubeUrl(ytState.url) === url) {
      chrome.tabs.sendMessage(ytState.tabId, { type: "SEEK_VIDEO", seconds: start });
      return;
    }
    const previewUrl = `${url}&t=${Math.floor(start)}s`;
    chrome.tabs.create({ url: previewUrl });
  }

  /* -------------------- Video Info Fetch -------------------- */

  async function fetchVideoMetadata() {
    showActionMessage("");
    const normalized = normalizeYouTubeUrl(els.urlInput.value);
    if (!normalized) {
      showError(els.urlError, "Please paste a valid YouTube video URL (youtube.com or youtu.be).");
      return null;
    }
    showError(els.urlError, "");
    els.urlInput.value = normalized;

    if (!state.engineOnline) {
      showBasicPreview(normalized, "", 0);
      await checkEngineHealth();
      if (!state.engineOnline) {
        showError(els.urlError, "Start the local engine first to load video details.");
        return null;
      }
    }

    els.fetchBtn.disabled = true;
    els.fetchBtn.textContent = "Loading…";
    try {
      const res = await fetch(`${state.backendUrl}/api/info?url=${encodeURIComponent(normalized)}`);
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || "Could not fetch video info.");
      }

      const video = data.video;
      state.video = video;
      els.videoThumb.src = video.thumbnail;
      els.videoTitle.textContent = video.title;
      els.videoChannel.textContent = video.channel;
      els.videoDuration.textContent = video.is_live ? "LIVE" : video.duration_formatted;
      els.videoCard.classList.remove("hidden");

      if (video.duration > 0) {
        setSliderBounds(video.duration);
        const curStart = parseTimestamp(els.startInput.value);
        const curEnd = parseTimestamp(els.endInput.value);
        const useHours = video.duration >= 3600;
        const nextStart = curStart !== null && curStart < video.duration ? curStart : 0;
        let nextEnd = curEnd !== null && curEnd > nextStart && curEnd <= video.duration ? curEnd : Math.min(video.duration, nextStart + 30);
        if (nextEnd <= nextStart) nextEnd = video.duration;
        els.startInput.value = formatTimestamp(nextStart, useHours);
        els.endInput.value = formatTimestamp(nextEnd, useHours);
        syncSlidersFromInputs();
      }

      updateQualityDropdown(video.qualities);
      if (video.is_live) {
        showError(els.urlError, "Live streams cannot be trimmed with fixed timestamps.");
      }
      return video;
    } catch (err) {
      showError(els.urlError, err.message || "Failed to load video metadata.");
      return null;
    } finally {
      els.fetchBtn.disabled = false;
      els.fetchBtn.textContent = "Load";
    }
  }

  /* -------------------- Trim Job Lifecycle -------------------- */

  function setBusy(isBusy) {
    els.trimBtn.disabled = isBusy;
    els.trimBtnLabel.textContent = isBusy ? "Trimming Video…" : "Trim & Download Clip";
    els.progressCard.classList.toggle("hidden", !isBusy);
  }

  function updateProgressUI(job) {
    const pct = Math.max(0, Math.min(100, Number(job.progress) || 0));
    els.progressStatus.textContent = job.message || "Processing…";
    els.progressPct.textContent = `${pct}%`;
    els.progressFill.style.width = `${pct}%`;
  }

  function stopPolling() {
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  }

  async function triggerBrowserDownload(downloadUrl, filename) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(
        { type: "START_DOWNLOAD", url: downloadUrl, filename },
        (res) => {
          if (chrome.runtime.lastError || !res || !res.ok) {
            // Fallback anchor download
            const a = document.createElement("a");
            a.href = downloadUrl;
            a.download = filename || "clip.mp4";
            document.body.appendChild(a);
            a.click();
            a.remove();
            resolve({ ok: true, fallback: true });
          } else {
            resolve(res);
          }
        }
      );
    });
  }

  async function pollJob(jobId) {
    stopPolling();
    state.activeJobId = jobId;
    await storageSet({ activeJobId: jobId });
    setBusy(true);

    const checkOnce = async () => {
      try {
        const res = await fetch(`${state.backendUrl}/api/jobs/${encodeURIComponent(jobId)}`, {
          cache: "no-store",
        });
        if (!res.ok) {
          throw new Error("Trim job is no longer available.");
        }
        const data = await res.json();
        const job = data.job;
        updateProgressUI(job);

        if (job.status === "ready") {
          stopPolling();
          state.activeJobId = null;
          await storageSet({ activeJobId: null });
          setBusy(false);

          const fullDownloadUrl = `${state.backendUrl}${job.download_url}`;
          await triggerBrowserDownload(fullDownloadUrl, job.filename);
          await saveHistoryItem(job);

          const sizeStr = job.file_size ? ` (${formatFileSize(job.file_size)})` : "";
          showActionMessage(`Downloaded "${job.filename}"${sizeStr}`, "success");
          return;
        }

        if (job.status === "error" || job.status === "cancelled") {
          stopPolling();
          state.activeJobId = null;
          await storageSet({ activeJobId: null });
          setBusy(false);
          if (job.status === "error") {
            showActionMessage(job.error || "Trimming failed.", "error");
          } else {
            showActionMessage("Trim job cancelled.", "error");
          }
        }
      } catch (err) {
        stopPolling();
        state.activeJobId = null;
        await storageSet({ activeJobId: null });
        setBusy(false);
        showActionMessage(err.message || "Lost connection to local backend.", "error");
      }
    };

    await checkOnce();
    if (state.activeJobId === jobId) {
      state.pollTimer = setInterval(checkOnce, POLL_INTERVAL_MS);
    }
  }

  async function handleStartTrim() {
    showActionMessage("");

    const url = normalizeYouTubeUrl(els.urlInput.value);
    if (!url) {
      showError(els.urlError, "Please paste a valid YouTube video URL.");
      return;
    }
    showError(els.urlError, "");

    const range = validateTimestamps({ silent: false });
    if (!range) return;

    if (!state.engineOnline) {
      await checkEngineHealth();
      if (!state.engineOnline) {
        showActionMessage("Local engine is offline. Start start-backend.bat / ./start-backend.sh first.", "error");
        return;
      }
    }

    const payload = {
      url,
      start: range.start,
      end: range.end,
      format: els.formatSelect.value,
      quality: els.qualitySelect.value,
      mode: els.modeSelect.value,
      filename: els.filenameInput.value.trim() || undefined,
    };

    setBusy(true);
    updateProgressUI({ progress: 2, message: "Submitting trim job…" });

    try {
      const res = await fetch(`${state.backendUrl}/api/trim`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || "Could not start trim job.");
      }
      await pollJob(data.job.id);
    } catch (err) {
      setBusy(false);
      showActionMessage(err.message || "Failed to start trim job.", "error");
    }
  }

  async function handleCancelJob() {
    const jobId = state.activeJobId;
    if (!jobId) return;
    els.progressStatus.textContent = "Cancelling…";
    try {
      await fetch(`${state.backendUrl}/api/jobs/${encodeURIComponent(jobId)}/cancel`, {
        method: "POST",
      });
    } catch {
      // Ignore if backend already stopped
    }
  }

  /* -------------------- History -------------------- */

  async function saveHistoryItem(job) {
    const v = job.video || {};
    const entry = {
      id: job.id,
      url: normalizeYouTubeUrl(els.urlInput.value) || `https://www.youtube.com/watch?v=${v.id || ""}`,
      title: v.title || job.filename || "YouTube Clip",
      thumbnail: v.thumbnail || (v.id ? `https://i.ytimg.com/vi/${v.id}/hqdefault.jpg` : ""),
      start: v.start_formatted || els.startInput.value,
      end: v.end_formatted || els.endInput.value,
      clipDuration: v.clip_duration_formatted || "",
      format: (job.format || "mp4").toUpperCase(),
      fileSize: job.file_size || 0,
      filename: job.filename || "",
      createdAt: Date.now(),
    };
    state.history = [entry, ...state.history.filter((h) => h.id !== entry.id)].slice(0, MAX_HISTORY);
    await storageSet({ history: state.history });
    renderHistory();
  }

  function renderHistory() {
    const count = state.history.length;
    els.historyCount.textContent = String(count);
    els.historyCount.classList.toggle("hidden", count === 0);
    els.historyEmpty.classList.toggle("hidden", count > 0);
    els.clearHistoryBtn.classList.toggle("hidden", count === 0);

    els.historyList.replaceChildren();
    for (const item of state.history) {
      const row = document.createElement("div");
      row.className = "history-item";

      const thumb = document.createElement("img");
      thumb.className = "history-thumb";
      thumb.src = item.thumbnail || "icons/icon48.png";
      thumb.alt = "";

      const info = document.createElement("div");
      info.className = "history-info";

      const title = document.createElement("div");
      title.className = "history-title";
      title.textContent = item.title;
      title.title = item.filename || item.title;

      const meta = document.createElement("div");
      meta.className = "history-meta";
      const sizeText = item.fileSize ? ` • ${formatFileSize(item.fileSize)}` : "";
      meta.textContent = `${item.start} → ${item.end} • ${item.format}${sizeText} • ${formatRelativeTime(item.createdAt)}`;

      info.appendChild(title);
      info.appendChild(meta);

      const actions = document.createElement("div");
      actions.className = "history-actions";

      const reuseBtn = document.createElement("button");
      reuseBtn.type = "button";
      reuseBtn.className = "link-btn";
      reuseBtn.textContent = "Reload";
      reuseBtn.addEventListener("click", () => {
        els.urlInput.value = item.url;
        els.startInput.value = item.start;
        els.endInput.value = item.end;
        els.formatSelect.value = item.format.toLowerCase() === "mp3" ? "mp3" : "mp4";
        syncFormatVisibility();
        syncSlidersFromInputs();
        switchTab("trim");
        fetchVideoMetadata();
      });

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "link-btn danger";
      delBtn.textContent = "Remove";
      delBtn.addEventListener("click", async () => {
        state.history = state.history.filter((h) => h.id !== item.id);
        await storageSet({ history: state.history });
        renderHistory();
      });

      actions.appendChild(reuseBtn);
      actions.appendChild(delBtn);

      row.appendChild(thumb);
      row.appendChild(info);
      row.appendChild(actions);
      els.historyList.appendChild(row);
    }
  }

  /* -------------------- Settings -------------------- */

  async function handleSaveSettings() {
    const cleaned = cleanBackendUrl(els.backendUrlInput.value);
    if (!cleaned) {
      showActionMessage("Backend URL must be http://127.0.0.1:<port> or http://localhost:<port>.", "error");
      switchTab("trim");
      return;
    }
    state.backendUrl = cleaned;
    els.backendUrlInput.value = cleaned;
    await storageSet({ backendUrl: cleaned });
    await checkEngineHealth();
  }

  /* -------------------- Event Wiring -------------------- */

  function bindEvents() {
    for (const tab of els.tabs) {
      tab.addEventListener("click", () => switchTab(tab.dataset.tab));
    }

    els.engineStatusBtn.addEventListener("click", checkEngineHealth);
    els.retryHealthBtn.addEventListener("click", checkEngineHealth);

    els.useTabBtn.addEventListener("click", () => handleUseActiveTab(true));
    els.fetchBtn.addEventListener("click", fetchVideoMetadata);

    els.urlInput.addEventListener("input", () => {
      showError(els.urlError, "");
      const normalized = normalizeYouTubeUrl(els.urlInput.value);
      if (normalized) {
        showBasicPreview(normalized, state.video?.url === normalized ? state.video.title : "", state.video?.duration || 0);
      }
    });
    els.urlInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") fetchVideoMetadata();
    });
    els.urlInput.addEventListener("paste", () => {
      setTimeout(() => {
        if (normalizeYouTubeUrl(els.urlInput.value) && state.engineOnline) {
          fetchVideoMetadata();
        }
      }, 60);
    });

    els.previewClipBtn.addEventListener("click", handlePreviewClip);

    els.rangeStart.addEventListener("input", () => onRangeInput("start"));
    els.rangeEnd.addEventListener("input", () => onRangeInput("end"));
    els.startInput.addEventListener("input", syncSlidersFromInputs);
    els.endInput.addEventListener("input", syncSlidersFromInputs);
    els.setStartNowBtn.addEventListener("click", () => grabCurrentTime("start"));
    els.setEndNowBtn.addEventListener("click", () => grabCurrentTime("end"));

    els.formatSelect.addEventListener("change", syncFormatVisibility);

    els.trimBtn.addEventListener("click", handleStartTrim);
    els.cancelJobBtn.addEventListener("click", handleCancelJob);

    els.clearHistoryBtn.addEventListener("click", async () => {
      state.history = [];
      await storageSet({ history: [] });
      renderHistory();
    });

    els.saveSettingsBtn.addEventListener("click", handleSaveSettings);
  }

  /* -------------------- Initialization -------------------- */

  async function init() {
    bindEvents();
    syncFormatVisibility();
    setSliderBounds(600);
    updateSliderVisuals(0, 30);

    const stored = await storageGet(["backendUrl", "history", "pendingClip", "activeJobId"]);
    state.backendUrl = cleanBackendUrl(stored.backendUrl) || DEFAULT_BACKEND_URL;
    els.backendUrlInput.value = state.backendUrl;
    state.history = Array.isArray(stored.history) ? stored.history : [];
    renderHistory();

    await checkEngineHealth();

    // If user clicked the in-page YouTube ClipCut button recently (< 2 min ago), prefill it
    const pending = stored.pendingClip;
    if (pending && pending.url && Date.now() - (pending.savedAt || 0) < 120000) {
      await storageSet({ pendingClip: null });
      const clean = normalizeYouTubeUrl(pending.url);
      if (clean) {
        els.urlInput.value = clean;
        const startSec = Math.floor(pending.currentTime || 0);
        const dur = Number(pending.duration) || 600;
        const endSec = Math.min(Math.round(dur), startSec + 30);
        setSliderBounds(dur);
        const useHours = dur >= 3600;
        els.startInput.value = formatTimestamp(startSec, useHours);
        els.endInput.value = formatTimestamp(Math.max(startSec + 1, endSec), useHours);
        syncSlidersFromInputs();
        if (state.engineOnline) {
          await fetchVideoMetadata();
        } else {
          showBasicPreview(clean, pending.title, pending.duration);
        }
      }
    } else if (!els.urlInput.value) {
      // Gently prefill if active tab is already a YouTube video
      const ytState = await getActiveYouTubeState();
      if (ytState) {
        const clean = normalizeYouTubeUrl(ytState.url);
        if (clean) {
          els.urlInput.value = clean;
          showBasicPreview(clean, ytState.title, ytState.duration);
          if (ytState.duration > 0) {
            setSliderBounds(ytState.duration);
            const startSec = Math.floor(ytState.currentTime || 0);
            const endSec = Math.min(Math.round(ytState.duration), startSec + 30);
            const useHours = ytState.duration >= 3600;
            els.startInput.value = formatTimestamp(startSec, useHours);
            els.endInput.value = formatTimestamp(Math.max(startSec + 1, endSec), useHours);
            syncSlidersFromInputs();
          }
          if (state.engineOnline) {
            fetchVideoMetadata();
          }
        }
      }
    }

    // Resume polling if a job was still running when popup closed
    if (stored.activeJobId && state.engineOnline) {
      pollJob(stored.activeJobId);
    }
  }

  document.addEventListener("DOMContentLoaded", init);
})();
