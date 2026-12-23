/**
 * ClipCut MV3 background service worker.
 * Coordinates downloads and optional YouTube in-page button handoff.
 */
"use strict";

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.get(["backendUrl", "history"], (res) => {
    const defaults = {};
    if (!res.backendUrl) {
      defaults.backendUrl = "http://127.0.0.1:8765";
    }
    if (!Array.isArray(res.history)) {
      defaults.history = [];
    }
    if (Object.keys(defaults).length > 0) {
      chrome.storage.local.set(defaults);
    }
  });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== "object") return false;

  if (message.type === "START_DOWNLOAD") {
    const { url, filename } = message;
    if (!url || typeof url !== "string") {
      sendResponse({ ok: false, error: "Missing download URL." });
      return false;
    }
    chrome.downloads.download(
      {
        url,
        filename: filename || undefined,
        saveAs: false,
        conflictAction: "uniquify",
      },
      (downloadId) => {
        if (chrome.runtime.lastError || !downloadId) {
          sendResponse({
            ok: false,
            error: chrome.runtime.lastError?.message || "Failed to start download.",
          });
        } else {
          sendResponse({ ok: true, downloadId });
        }
      }
    );
    return true;
  }

  if (message.type === "SAVE_PENDING_CLIP") {
    chrome.storage.local.set(
      {
        pendingClip: {
          url: message.url || "",
          currentTime: Number(message.currentTime) || 0,
          duration: Number(message.duration) || 0,
          title: message.title || "",
          savedAt: Date.now(),
        },
      },
      () => {
        // Attempt to open popup automatically (supported in modern Chrome on user gesture)
        if (chrome.action && typeof chrome.action.openPopup === "function") {
          chrome.action.openPopup().then(
            () => sendResponse({ ok: true, opened: true }),
            () => sendResponse({ ok: true, opened: false })
          );
        } else {
          sendResponse({ ok: true, opened: false });
        }
      }
    );
    return true;
  }

  return false;
});
