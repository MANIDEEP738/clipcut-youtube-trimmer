/**
 * ClipCut content script for YouTube watch pages.
 * - Responds to GET_VIDEO_STATE requests from the popup with URL & current playback time.
 * - Injects a subtle "ClipCut" button into YouTube's player controls bar for quick handoff.
 */
(function () {
  "use strict";

  const BUTTON_ID = "clipcut-player-btn";
  const TOAST_ID = "clipcut-toast-msg";

  function getActiveVideoElement() {
    return document.querySelector("video.html5-main-video") || document.querySelector("video");
  }

  function getVideoState() {
    const video = getActiveVideoElement();
    const titleEl = document.querySelector("h1.ytd-watch-metadata yt-formatted-string, h1.title yt-formatted-string");
    return {
      url: window.location.href,
      currentTime: video ? video.currentTime || 0 : 0,
      duration: video && Number.isFinite(video.duration) ? video.duration : 0,
      title: titleEl ? titleEl.textContent.trim() : document.title.replace(/ - YouTube$/, ""),
    };
  }

  function showToast(text) {
    let toast = document.getElementById(TOAST_ID);
    if (!toast) {
      toast = document.createElement("div");
      toast.id = TOAST_ID;
      Object.assign(toast.style, {
        position: "fixed",
        bottom: "24px",
        right: "24px",
        zIndex: "999999",
        background: "#18181f",
        color: "#f5f5f7",
        border: "1px solid rgba(255, 58, 82, 0.55)",
        borderRadius: "10px",
        padding: "10px 14px",
        fontSize: "13px",
        fontFamily: "system-ui, -apple-system, sans-serif",
        boxShadow: "0 10px 30px rgba(0, 0, 0, 0.45)",
        transition: "opacity 0.2s ease",
        pointerEvents: "none",
      });
      document.body.appendChild(toast);
    }
    toast.textContent = text;
    toast.style.opacity = "1";
    clearTimeout(toast._timer);
    toast._timer = setTimeout(() => {
      toast.style.opacity = "0";
    }, 2800);
  }

  function injectPlayerButton() {
    if (!window.location.pathname.startsWith("/watch")) return;
    if (document.getElementById(BUTTON_ID)) return;

    const controls = document.querySelector(".ytp-right-controls");
    if (!controls) return;

    const btn = document.createElement("button");
    btn.id = BUTTON_ID;
    btn.type = "button";
    btn.className = "ytp-button";
    btn.title = "Trim clip from current timestamp (ClipCut)";
    btn.setAttribute("aria-label", "Trim clip with ClipCut");
    Object.assign(btn.style, {
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center",
      verticalAlign: "top",
      width: "40px",
      height: "100%",
      cursor: "pointer",
      opacity: "0.92",
    });

    // Simple SVG icon built with safe DOM APIs
    const svgNS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", "20");
    svg.setAttribute("height", "20");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "#ff4764");
    svg.setAttribute("stroke-width", "2.2");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");

    const path = document.createElementNS(svgNS, "path");
    path.setAttribute("d", "M6 4v16M6 4h4M6 20h4M18 4v16M18 4h-4M18 20h-4");
    const poly = document.createElementNS(svgNS, "polygon");
    poly.setAttribute("points", "10.5,8.5 16,12 10.5,15.5");
    poly.setAttribute("fill", "#ffffff");
    poly.setAttribute("stroke", "none");

    svg.appendChild(path);
    svg.appendChild(poly);
    btn.appendChild(svg);

    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const state = getVideoState();
      chrome.runtime.sendMessage(
        {
          type: "SAVE_PENDING_CLIP",
          ...state,
        },
        (res) => {
          if (!res || !res.opened) {
            showToast("Saved current timestamp! Click the ClipCut icon in your toolbar.");
          }
        }
      );
    });

    controls.insertBefore(btn, controls.firstChild);
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message !== "object") return false;

    if (message.type === "GET_VIDEO_STATE") {
      sendResponse({ ok: true, state: getVideoState() });
      return false;
    }

    if (message.type === "SEEK_VIDEO") {
      const video = getActiveVideoElement();
      if (video && Number.isFinite(Number(message.seconds))) {
        video.currentTime = Math.max(0, Number(message.seconds));
        sendResponse({ ok: true });
      } else {
        sendResponse({ ok: false });
      }
      return false;
    }

    return false;
  });

  // Handle YouTube's SPA navigation cleanly
  injectPlayerButton();
  document.addEventListener("yt-navigate-finish", injectPlayerButton);
  const observer = new MutationObserver(() => {
    if (window.location.pathname.startsWith("/watch") && !document.getElementById(BUTTON_ID)) {
      injectPlayerButton();
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
})();
