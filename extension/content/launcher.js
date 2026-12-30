// Top-frame WatchTogether overlay controller:
// - Hosts the persistent 344px sidebar iframe (zero Chrome native bar)
// - Hosts TWO independent, draggable, resizable PiP webcam windows ('self' & 'friend')
// - When sidebar is minimized (>), hides sidebar cleanly while keeping PiPs on screen,
//   and shows the sleek vertical right-edge mini-dock + collapsible bottom-right emoji bar
// - Supports Fullscreen and Cinema Mode seamlessly.

(() => {
  if (window.__wwmLauncherLoaded) return;
  if (window !== window.top) return;
  window.__wwmLauncherLoaded = true;

  // Clean up any orphaned WatchTogether nodes from an earlier extension reload on the same tab
  for (const staleId of [
    "wwm-ext-root",
    "wwm-pip-host",
    "wwm-sidebar-frame",
    "wwm-pill-frame",
    "wwm-dock-frame",
    "wwm-emoji-frame",
    "wwm-cinema-frame",
    "wwm-cinema-backdrop",
    "wwm-page-layout-style",
  ]) {
    document.getElementById(staleId)?.remove();
  }

  const isInvitePage = Boolean(document.querySelector('meta[name="watchtogether-invite"]'));
  const UI_CHANNEL = "WWM_OVERLAY_UI";
  const SIDEBAR_WIDTH = 344;

  let sidebarIframe = null;
  const controlFrames = {
    pill: null,
    dock: null,
    emoji: null,
    cinema: null,
  };
  let pillTopPx = null;
  let emojiBarDismissed = false;
  let uiMode = "closed"; // 'closed' | 'open' | 'minimized'
  let inRoomActive = false;
  let cinemaActive = false;
  let cinemaForFullscreen = false;
  let windowFullscreenActive = false;
  let enteredWindowFsAt = 0;
  let exitingFullscreenNow = false;
  let handoffInProgress = false;
  let cinemaTargetEl = null;
  let cinemaAncestors = [];
  let cinemaHiddenEls = [];
  const knownVideoIframes = new WeakMap(); // HTMLIFrameElement -> { score, updatedAt }

  const pipCards = new Map(); // 'self' | 'friend' -> { wrap, iframe }

  const layoutStyle = document.createElement("style");
  layoutStyle.id = "wwm-page-layout-style";
  (document.head || document.documentElement).appendChild(layoutStyle);

  // Shadow DOM host for edge pill, mini dock, floating emoji bar, floating PiPs, and emoji animations
  const host = document.createElement("div");
  host.id = "wwm-ext-root";
  host.style.cssText =
    "all: initial; position: fixed; inset: 0; margin: 0 !important; padding: 0 !important; pointer-events: none; z-index: 2147483647;";
  const shadow = host.attachShadow({ mode: "open" });

  const style = document.createElement("style");
  style.textContent = `
    :host { all: initial; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    .hidden { display: none !important; }
    button svg { pointer-events: none; }

    /* Idle edge launcher pill — crisp coral-crimson badge visible on both dark players & light pages */
    .pill {
      position: fixed;
      right: 0;
      top: 50%;
      transform: translateY(-50%);
      pointer-events: auto;
      display: flex;
      align-items: center;
      gap: 7px;
      padding: 8px 10px 8px 11px;
      background: linear-gradient(135deg, #ff3b5c, #e11d48);
      color: #ffffff;
      border: 1.5px solid rgba(255, 255, 255, 0.34);
      border-right: none;
      border-radius: 14px 0 0 14px;
      box-shadow: 0 8px 24px rgba(225, 29, 72, 0.45), 0 2px 8px rgba(0, 0, 0, 0.4);
      cursor: pointer;
      user-select: none;
      opacity: 0.94;
      font-size: 12px;
      font-weight: 700;
      line-height: 1;
      transition: opacity 0.16s ease, padding 0.18s ease, transform 0.18s ease;
    }
    .pill:hover {
      opacity: 1;
      padding-right: 12px;
      box-shadow: 0 10px 28px rgba(244, 63, 94, 0.6), 0 2px 10px rgba(0, 0, 0, 0.5);
    }
    .pill-icon {
      width: 16px;
      height: 16px;
      flex-shrink: 0;
      display: grid;
      place-items: center;
      filter: drop-shadow(0 1px 2px rgba(0, 0, 0, 0.25));
    }
    .label {
      max-width: 0;
      overflow: hidden;
      white-space: nowrap;
      transition: max-width 0.2s ease;
    }
    .pill:hover .label { max-width: 96px; }

    /* Minimized vertical right-edge dock (matches screenshot 4 & 5) */
    .mini-dock {
      position: fixed;
      right: 12px;
      top: 108px;
      pointer-events: auto;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 6px;
      padding: 7px 5px;
      border-radius: 12px;
      background: rgba(22, 23, 28, 0.92);
      border: 1px solid rgba(255, 255, 255, 0.12);
      box-shadow: 0 10px 28px rgba(0, 0, 0, 0.45);
      backdrop-filter: blur(12px);
    }
    .dock-brand {
      width: 24px;
      height: 24px;
      border-radius: 50%;
      background: linear-gradient(135deg, #f43f5e, #e11d48);
      color: #fff;
      display: grid;
      place-items: center;
      font-size: 11px;
    }
    .dock-btn {
      width: 28px;
      height: 28px;
      border: 0;
      border-radius: 8px;
      background: transparent;
      color: #e5e7eb;
      display: grid;
      place-items: center;
      cursor: pointer;
    }
    .dock-btn:hover { background: rgba(255, 255, 255, 0.12); }
    .dock-btn.danger { color: #f87171; }
    .dock-btn.danger:hover { background: rgba(239, 68, 68, 0.2); }

    /* Minimized bottom-right floating emoji bar */
    .mini-emoji-bar {
      position: fixed;
      right: 16px;
      bottom: 72px;
      pointer-events: auto;
      display: flex;
      align-items: center;
      gap: 4px;
      padding: 5px 8px;
      border-radius: 999px;
      background: rgba(22, 23, 28, 0.9);
      border: 1px solid rgba(255, 255, 255, 0.12);
      box-shadow: 0 10px 28px rgba(0, 0, 0, 0.45);
      backdrop-filter: blur(10px);
    }
    .mini-emoji-btn {
      width: 28px;
      height: 28px;
      border: 0;
      border-radius: 50%;
      background: transparent;
      color: #f3f4f6;
      font-size: 16px;
      display: grid;
      place-items: center;
      cursor: pointer;
      transition: transform 0.1s ease, background 0.12s ease;
    }
    .mini-emoji-btn:hover { background: rgba(255, 255, 255, 0.12); transform: scale(1.12); }

    /* Independent Draggable & Resizable PiP Webcam Containers */
    .pip-box {
      position: fixed;
      pointer-events: auto;
      border-radius: 12px;
      overflow: hidden;
      background: #14161c;
      border: 1px solid rgba(255, 255, 255, 0.16);
      box-shadow: 0 14px 36px rgba(0, 0, 0, 0.55);
      user-select: none;
    }
    .pip-box iframe {
      width: 100%;
      height: 100%;
      border: 0;
      display: block;
    }
    .pip-drag-overlay {
      position: absolute;
      inset: 0 0 0 0;
      cursor: grab;
      z-index: 2;
    }
    .pip-drag-overlay:active { cursor: grabbing; }
    .pip-close {
      position: absolute;
      top: 6px;
      right: 6px;
      width: 22px;
      height: 22px;
      border: 0;
      border-radius: 50%;
      background: rgba(15, 17, 23, 0.78);
      color: #fff;
      font-size: 12px;
      display: grid;
      place-items: center;
      cursor: pointer;
      opacity: 0;
      transition: opacity 0.14s ease;
      z-index: 4;
    }
    .pip-box:hover .pip-close { opacity: 1; }
    .pip-close:hover { background: #ef4444; }
    .pip-resize-se {
      position: absolute;
      right: 0;
      bottom: 0;
      width: 18px;
      height: 18px;
      cursor: nwse-resize;
      z-index: 4;
      opacity: 0;
      transition: opacity 0.14s ease;
    }
    .pip-resize-se::after {
      content: "";
      position: absolute;
      right: 4px;
      bottom: 4px;
      width: 8px;
      height: 8px;
      border-right: 2px solid rgba(255,255,255,0.7);
      border-bottom: 2px solid rgba(255,255,255,0.7);
    }
    .pip-box:hover .pip-resize-se { opacity: 1; }

    /* Cinema exit pill */
    .cinema-bar {
      position: fixed;
      top: 12px;
      left: 50%;
      transform: translateX(-50%);
      pointer-events: auto;
      padding: 6px 12px;
      border-radius: 999px;
      background: rgba(18, 20, 26, 0.86);
      color: #f3f4f6;
      border: 1px solid rgba(255, 255, 255, 0.14);
      backdrop-filter: blur(10px);
      font-size: 12px;
      font-weight: 600;
      opacity: 0.78;
      transition: opacity 0.2s ease;
      cursor: pointer;
    }
    .cinema-bar:hover { opacity: 1; }

    /* Floating emojis & actionable toasts */
    .emoji-layer { position: fixed; inset: 0; overflow: hidden; pointer-events: none; }
    .floating-emoji {
      position: fixed;
      bottom: 84px;
      font-size: 38px;
      line-height: 1;
      user-select: none;
      filter: drop-shadow(0 6px 14px rgba(0, 0, 0, 0.4));
      animation: wwm-float-up 2.5s cubic-bezier(0.22, 0.61, 0.36, 1) forwards;
    }
    @keyframes wwm-float-up {
      0%   { opacity: 0; transform: translate3d(0, 12px, 0) scale(0.6); }
      12%  { opacity: 1; transform: translate3d(0, -18px, 0) scale(1.12); }
      75%  { opacity: 1; transform: translate3d(var(--drift, 16px), -220px, 0) scale(1); }
      100% { opacity: 0; transform: translate3d(var(--drift, 24px), -310px, 0) scale(0.85); }
    }
    .toast-stack {
      position: fixed;
      top: 18px;
      left: 50%;
      transform: translateX(-50%);
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 8px;
      pointer-events: none;
    }
    .toast {
      pointer-events: auto;
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 9px 14px;
      border-radius: 999px;
      background: rgba(18, 20, 26, 0.92);
      color: #f9fafb;
      border: 1px solid rgba(255, 255, 255, 0.14);
      box-shadow: 0 12px 30px rgba(0, 0, 0, 0.4);
      backdrop-filter: blur(12px);
      font-size: 13px;
      font-weight: 500;
    }
    .toast-btn {
      border: 0;
      border-radius: 999px;
      padding: 4px 10px;
      background: #ef4444;
      color: #fff;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }

    /* Bottom-right incoming chat notifications */
    .chat-toast-stack {
      position: fixed;
      right: 18px;
      bottom: 22px;
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      gap: 8px;
      pointer-events: none;
      transition: right 0.18s ease;
    }
    .chat-toast {
      pointer-events: auto;
      width: min(300px, calc(100vw - 40px));
      display: flex;
      align-items: flex-start;
      gap: 10px;
      padding: 10px 12px;
      border-radius: 13px;
      background: rgba(18, 20, 26, 0.94);
      color: #f9fafb;
      border: 1px solid rgba(255, 255, 255, 0.14);
      box-shadow: 0 14px 34px rgba(0, 0, 0, 0.48);
      backdrop-filter: blur(12px);
      cursor: pointer;
      animation: wwm-chat-pop 0.18s ease-out;
    }
    .chat-toast:hover {
      border-color: rgba(239, 68, 68, 0.55);
      background: rgba(24, 27, 35, 0.97);
    }
    .chat-toast-avatar {
      width: 28px;
      height: 28px;
      border-radius: 50%;
      flex-shrink: 0;
      background: linear-gradient(135deg, #f43f5e, #ef4444);
      color: #fff;
      font-size: 12px;
      font-weight: 700;
      display: grid;
      place-items: center;
      margin-top: 1px;
    }
    .chat-toast-body {
      flex: 1;
      min-width: 0;
    }
    .chat-toast-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 2px;
    }
    .chat-toast-author {
      font-size: 12px;
      font-weight: 700;
      color: #fff;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .chat-toast-hint {
      font-size: 10.5px;
      color: #9ca3af;
      flex-shrink: 0;
    }
    .chat-toast-text {
      font-size: 12.5px;
      line-height: 1.35;
      color: #d1d5db;
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
      word-break: break-word;
    }
    .chat-toast-close {
      border: 0;
      background: transparent;
      color: #9ca3af;
      font-size: 13px;
      line-height: 1;
      padding: 2px 4px;
      cursor: pointer;
      flex-shrink: 0;
    }
    .chat-toast-close:hover { color: #fff; }
    @keyframes wwm-chat-pop {
      from { opacity: 0; transform: translate3d(0, 10px, 0) scale(0.96); }
      to   { opacity: 1; transform: translate3d(0, 0, 0) scale(1); }
    }
  `;

  const emojiLayer = document.createElement("div");
  emojiLayer.className = "emoji-layer";
  const toastStack = document.createElement("div");
  toastStack.className = "toast-stack";
  const chatToastStack = document.createElement("div");
  chatToastStack.className = "chat-toast-stack";
  const pipLayer = document.createElement("div");
  pipLayer.id = "wwm-pip-host";
  pipLayer.style.cssText =
    "all: initial; position: fixed; inset: 0; margin: 0 !important; padding: 0 !important; pointer-events: none; z-index: 2147483647;";
  (document.documentElement || document.body).appendChild(pipLayer);

  function ensureControlFrame(view) {
    const existing = controlFrames[view];
    if (existing && document.contains(existing)) return existing;
    const url = safeExtUrl(`sidepanel/controls.html?view=${view}`);
    if (!url) return null;
    const frame = document.createElement("iframe");
    frame.id = `wwm-${view}-frame`;
    frame.setAttribute("allowtransparency", "true");
    frame.src = url;
    frame.style.cssText =
      "all: initial; position: fixed; top: 0; right: -24px; width: 1px; height: 1px; border: 0; opacity: 0; pointer-events: none; z-index: -1; background: transparent; color-scheme: dark;";
    getTopLayerContainer().appendChild(frame);
    controlFrames[view] = frame;
    return frame;
  }

  function applyControlFrameGeometry(frame, visible, visibleCss) {
    if (!frame) return;
    const key = visible ? `1:${visibleCss}` : "0";
    if (frame.dataset.wwmGeom === key) return;
    frame.dataset.wwmGeom = key;
    if (visible) {
      frame.style.cssText = `all: initial; position: fixed; border: 0; margin: 0 !important; padding: 0 !important; background: transparent !important; color-scheme: dark; z-index: 2147483647; opacity: 1; pointer-events: auto; ${visibleCss}`;
    } else {
      frame.style.cssText =
        "all: initial; position: fixed; top: 0; right: -24px; width: 1px; height: 1px; border: 0; opacity: 0; pointer-events: none; z-index: -1; background: transparent;";
    }
  }

  function postToCinemaBar(labelText) {
    controlFrames.cinema?.contentWindow?.postMessage(
      { channel: UI_CHANNEL, type: "HOST_CINEMA_LABEL", label: labelText },
      "*"
    );
  }

  function isControlSource(sourceWin) {
    if (!sourceWin) return false;
    return Object.values(controlFrames).some((f) => f?.contentWindow === sourceWin);
  }

  function isolateOverlayEvents(eventRoot) {
    for (const evt of [
      "pointerdown",
      "mousedown",
      "pointerup",
      "mouseup",
      "click",
      "touchstart",
      "touchend",
      "auxclick",
      "dblclick",
    ]) {
      eventRoot.addEventListener(evt, (e) => e.stopPropagation(), false);
    }
  }
  isolateOverlayEvents(shadow);

  shadow.append(style, emojiLayer, toastStack, chatToastStack);
  (document.documentElement || document.body).appendChild(host);

  function isContextValid() {
    try {
      return Boolean(chrome.runtime?.id);
    } catch {
      return false;
    }
  }

  function safeExtUrl(path) {
    if (!isContextValid()) return "";
    try {
      return chrome.runtime.getURL(path);
    } catch {
      return "";
    }
  }

  function safeRuntimeSend(msg) {
    if (!isContextValid()) return Promise.resolve(null);
    try {
      const p = chrome.runtime.sendMessage(msg);
      return p && typeof p.catch === "function" ? p.catch(() => null) : Promise.resolve(null);
    } catch {
      return Promise.resolve(null);
    }
  }

  let showLauncherPref = true;
  if (isContextValid()) {
    try {
      chrome.storage.local
        .get("wwmSettings")
        .then((data) => {
          if (data?.wwmSettings?.showFloatingLauncher === false) {
            showLauncherPref = false;
            syncControlsVisibility();
          }
        })
        .catch(() => {});

      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === "local" && changes.wwmSettings?.newValue) {
          showLauncherPref = changes.wwmSettings.newValue.showFloatingLauncher !== false;
          syncControlsVisibility();
        }
      });
    } catch {
      // Context invalidated after extension reload
    }
  }

  function syncControlsVisibility() {
    if (isInvitePage) {
      applyControlFrameGeometry(controlFrames.pill, false);
      applyControlFrameGeometry(controlFrames.dock, false);
      applyControlFrameGeometry(controlFrames.emoji, false);
      applyControlFrameGeometry(controlFrames.cinema, false);
      return;
    }
    const isMiniInRoom = uiMode === "minimized" && inRoomActive;
    const showPill = uiMode !== "open" && !isMiniInRoom && showLauncherPref;
    const showEmoji = isMiniInRoom && !emojiBarDismissed;

    const pillF = showPill ? ensureControlFrame("pill") : controlFrames.pill;
    const topCss = pillTopPx != null ? `${pillTopPx}px` : "50%";
    applyControlFrameGeometry(
      pillF,
      showPill,
      `right: 0; top: ${topCss}; transform: translateY(-50%); width: 46px; height: 36px; border-radius: 14px 0 0 14px;`
    );

    const dockF = isMiniInRoom ? ensureControlFrame("dock") : controlFrames.dock;
    applyControlFrameGeometry(
      dockF,
      isMiniInRoom,
      "right: 12px; top: 108px; width: 40px; height: 214px; border-radius: 12px;"
    );

    const emojiF = showEmoji ? ensureControlFrame("emoji") : controlFrames.emoji;
    applyControlFrameGeometry(
      emojiF,
      showEmoji,
      "right: 16px; bottom: 72px; width: 244px; height: 40px; border-radius: 999px;"
    );

    const cinemaF = cinemaActive ? ensureControlFrame("cinema") : controlFrames.cinema;
    applyControlFrameGeometry(
      cinemaF,
      cinemaActive,
      "top: 12px; left: 50%; transform: translateX(-50%); width: 204px; height: 32px; border-radius: 999px;"
    );

    if (uiMode === "open") {
      chatToastStack.style.right = `${SIDEBAR_WIDTH + 16}px`;
    } else if (isMiniInRoom) {
      chatToastStack.style.right = "72px";
    } else {
      chatToastStack.style.right = "18px";
    }
  }

  function containsSourceWindow(win, target) {
    if (!win || !target) return false;
    try {
      if (win === target) return true;
      for (let i = 0; i < win.length; i++) {
        if (containsSourceWindow(win[i], target)) return true;
      }
    } catch {
      // Ignore inaccessible cross-origin subframes
    }
    return false;
  }

  window.addEventListener("message", (event) => {
    if (event.data?.channel === "WWM_PLAYER_FRAME" && event.data?.hasVideo) {
      for (const frame of document.querySelectorAll("iframe")) {
        if ((frame.id && frame.id.startsWith("wwm-")) || frame.closest("#wwm-pip-host, #wwm-ext-root")) continue;
        if (containsSourceWindow(frame.contentWindow, event.source)) {
          knownVideoIframes.set(frame, {
            score: Number(event.data.score) || 0,
            updatedAt: Date.now(),
          });
          break;
        }
      }
    }
  });

  function updateLayoutCss() {
    const parts = [`
      dialog:modal:has(> #wwm-ext-root) {
        animation: none !important;
        transition: none !important;
        transform: none !important;
        filter: none !important;
        perspective: none !important;
        contain: none !important;
        container-type: normal !important;
        will-change: auto !important;
      }
    `];
    if (uiMode === "open") {
      parts.push(`
        html {
          margin-right: ${SIDEBAR_WIDTH}px !important;
          width: calc(100% - ${SIDEBAR_WIDTH}px) !important;
          transition: margin-right 0.18s ease !important;
          overflow-x: hidden !important;
        }
        dialog:modal {
          top: 0 !important;
          left: 0 !important;
          max-width: calc(100vw - ${SIDEBAR_WIDTH}px) !important;
          width: calc(100vw - ${SIDEBAR_WIDTH}px) !important;
          max-height: 100vh !important;
          margin-left: 0 !important;
          margin-right: ${SIDEBAR_WIDTH}px !important;
          transform: none !important;
          filter: none !important;
          contain: none !important;
          perspective: none !important;
          will-change: auto !important;
          box-sizing: border-box !important;
        }
      `);
    }
    if (cinemaActive) {
      const targetWidth = uiMode === "open" ? `calc(100vw - ${SIDEBAR_WIDTH}px)` : "100vw";
      const targetRight = uiMode === "open" ? `${SIDEBAR_WIDTH}px` : "0";
      parts.push(`
        html, body {
          background: #000 !important;
          overflow: hidden !important;
          transform: none !important;
          filter: none !important;
          perspective: none !important;
          clip-path: none !important;
          mask: none !important;
          contain: none !important;
          will-change: auto !important;
          isolation: auto !important;
          z-index: auto !important;
        }
        #masthead-container, #secondary, #comments, #below,
        ytd-watch-next-secondary-results-renderer, ytd-comments {
          display: none !important;
        }
        #wwm-cinema-backdrop {
          position: fixed !important;
          inset: 0 !important;
          margin: 0 !important;
          background: #000 !important;
          z-index: 0 !important;
        }
        [data-wwm-cinema-ancestor="1"]:not(dialog) {
          position: static !important;
        }
        dialog[data-wwm-cinema-ancestor="1"] {
          position: fixed !important;
          inset: 0 !important;
          width: 100% !important;
          height: 100% !important;
          max-width: none !important;
          max-height: none !important;
          margin: 0 !important;
          padding: 0 !important;
        }
        [data-wwm-cinema-ancestor="1"] {
          animation: none !important;
          transition: none !important;
          transform: none !important;
          filter: none !important;
          backdrop-filter: none !important;
          perspective: none !important;
          clip-path: none !important;
          mask: none !important;
          contain: none !important;
          will-change: auto !important;
          isolation: auto !important;
          opacity: 1 !important;
          overflow: visible !important;
          visibility: visible !important;
          z-index: auto !important;
        }
        [data-wwm-cinema-hidden="1"] {
          visibility: hidden !important;
          opacity: 0 !important;
          pointer-events: none !important;
        }
        [data-wwm-cinema-target="1"] {
          position: fixed !important;
          top: 0 !important;
          left: 0 !important;
          right: ${targetRight} !important;
          bottom: 0 !important;
          width: ${targetWidth} !important;
          height: 100vh !important;
          max-width: none !important;
          max-height: none !important;
          margin: 0 !important;
          padding: 0 !important;
          border: 0 !important;
          background: #000 !important;
          z-index: 2147483642 !important;
          visibility: visible !important;
          opacity: 1 !important;
          display: block !important;
          transform: none !important;
        }
        video[data-wwm-cinema-target="1"],
        [data-wwm-cinema-target="1"] > video {
          width: 100% !important;
          height: 100% !important;
          max-width: none !important;
          max-height: none !important;
          object-fit: contain !important;
        }
      `);
    }
    layoutStyle.textContent = parts.join("\n");
  }

  function ensureSidebarIframe() {
    if (sidebarIframe && document.contains(sidebarIframe)) return sidebarIframe;
    const url = safeExtUrl("sidepanel/sidepanel.html?mode=overlay");
    if (!url) {
      showToast("WatchTogether updated — click to refresh tab", "Refresh", "#reload");
      return null;
    }
    const frame = document.createElement("iframe");
    frame.id = "wwm-sidebar-frame";
    frame.allow = "camera; microphone; autoplay; clipboard-write; fullscreen";
    frame.src = url;
    frame.style.cssText = `
      position: fixed;
      top: 0;
      right: 0;
      margin: 0 !important;
      width: ${SIDEBAR_WIDTH}px;
      height: 100vh;
      border: 0;
      z-index: 2147483647;
      background: #141416;
      box-shadow: -8px 0 28px rgba(0, 0, 0, 0.45);
    `;
    getTopLayerContainer().appendChild(frame);
    sidebarIframe = frame;
    return frame;
  }

  function applySidebarGeometry() {
    if (!sidebarIframe) return;
    if (uiMode === "open") {
      sidebarIframe.style.cssText = `
        position: fixed;
        top: 0;
        right: 0;
        margin: 0 !important;
        width: ${SIDEBAR_WIDTH}px;
        height: 100vh;
        border: 0;
        z-index: 2147483647;
        background: #141416;
        box-shadow: -8px 0 28px rgba(0, 0, 0, 0.45);
        opacity: 1;
        pointer-events: auto;
      `;
    } else {
      // Keep sidebar iframe mounted offscreen at 1px so WebRTC & sync stay 100% alive
      sidebarIframe.style.cssText = `
        position: fixed;
        top: 0;
        right: -12px;
        margin: 0 !important;
        width: 1px;
        height: 1px;
        border: 0;
        opacity: 0;
        pointer-events: none;
        z-index: -1;
      `;
    }
    postCommandToSidebar("HOST_MODE_STATE", {
      uiMode,
      cinemaActive,
      isFullscreen: isAnyFullscreen(),
    });
  }

  function postCommandToSidebar(type, extra = {}) {
    if (!sidebarIframe?.contentWindow) return;
    sidebarIframe.contentWindow.postMessage({ channel: UI_CHANNEL, type, ...extra }, "*");
  }

  function isAnyFullscreen() {
    return Boolean(document.fullscreenElement || windowFullscreenActive);
  }

  function emitHostModeState() {
    postCommandToSidebar("HOST_MODE_STATE", {
      uiMode,
      cinemaActive,
      isFullscreen: isAnyFullscreen(),
    });
  }

  function openSidebar() {
    if (!isContextValid()) {
      showToast("WatchTogether was reloaded — refresh this page", "Refresh", "#reload");
      return;
    }
    const frame = ensureSidebarIframe();
    if (!frame) return;
    uiMode = "open";
    syncTopLayerHosts();
    applySidebarGeometry();
    updateLayoutCss();
    syncControlsVisibility();
  }

  function minimizeSidebar() {
    if (!sidebarIframe) return;
    emojiBarDismissed = false;
    uiMode = "minimized";
    syncTopLayerHosts();
    applySidebarGeometry();
    updateLayoutCss();
    syncControlsVisibility();
  }

  function toggleSidebar() {
    if (uiMode === "open") minimizeSidebar();
    else openSidebar();
  }

  async function enterWindowFullscreen() {
    const res = await safeRuntimeSend({ type: "WWM_SET_WINDOW_FULLSCREEN", fullscreen: true });
    if (res?.ok) {
      windowFullscreenActive = true;
      enteredWindowFsAt = performance.now();
      postToCinemaBar("Exit Fullscreen (Esc)");
      emitHostModeState();
      return true;
    }
    return false;
  }

  async function exitAllFullscreenAndCinema({ onlyIfCinemaFromFullscreen = false } = {}) {
    if (exitingFullscreenNow) return;
    exitingFullscreenNow = true;
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen().catch(() => {});
      }
      if (windowFullscreenActive) {
        windowFullscreenActive = false;
        await safeRuntimeSend({ type: "WWM_SET_WINDOW_FULLSCREEN", fullscreen: false });
      }
      if (cinemaActive && (!onlyIfCinemaFromFullscreen || cinemaForFullscreen)) {
        exitCinemaMode();
      }
      cinemaForFullscreen = false;
      emitHostModeState();
    } finally {
      exitingFullscreenNow = false;
    }
  }

  async function toggleFullscreen() {
    try {
      if (!isAnyFullscreen()) {
        if (uiMode === "open") minimizeSidebar();
        const enteredCinemaHere = !cinemaActive && enterCinemaMode({ forFullscreen: true });
        cinemaForFullscreen = enteredCinemaHere;

        let domFsOk = false;
        try {
          await document.documentElement.requestFullscreen();
          domFsOk = Boolean(document.fullscreenElement);
        } catch {
          domFsOk = false;
        }
        if (!domFsOk) {
          await enterWindowFullscreen();
        }
      } else {
        await exitAllFullscreenAndCinema({ onlyIfCinemaFromFullscreen: true });
      }
    } catch (err) {
      console.warn("[WWM] Fullscreen error:", err?.message || err);
    }
    emitHostModeState();
  }

  function isElVisibleForPlayer(el) {
    if (!el || !document.contains(el)) return false;
    if (el.closest("[hidden]")) return false;
    const modals = document.querySelectorAll("dialog:modal");
    if (modals.length > 0 && !modals[modals.length - 1].contains(el)) {
      return false;
    }
    try {
      const s = getComputedStyle(el);
      if (s.display === "none" || s.visibility === "hidden" || parseFloat(s.opacity) === 0) {
        return false;
      }
    } catch {
      return false;
    }
    return true;
  }

  function collectTopVideos(root = document, out = []) {
    try {
      for (const v of root.querySelectorAll("video")) out.push(v);
      for (const el of root.querySelectorAll("*")) {
        if (el.shadowRoot) collectTopVideos(el.shadowRoot, out);
      }
    } catch {
      // Ignore inaccessible shadow roots
    }
    return out;
  }

  function findPlayerWrapperForVideo(video) {
    if (!video || !document.contains(video)) return video;
    const ytPlayer = video.closest("#movie_player, .html5-video-player");
    if (ytPlayer) return ytPlayer;

    const vr = video.getBoundingClientRect();
    let best = video;
    let cur = video.parentElement;
    for (let depth = 0; depth < 6 && cur && cur !== document.body && cur !== document.documentElement; depth++) {
      if (/^(BODY|HTML|MAIN|ARTICLE)$/i.test(cur.tagName)) break;
      const cr = cur.getBoundingClientRect();
      const tight =
        cr.width >= vr.width * 0.92 &&
        cr.height >= vr.height * 0.92 &&
        cr.width <= Math.max(vr.width * 1.35, vr.width + 64) &&
        cr.height <= Math.max(vr.height * 1.5, vr.height + 110);
      if (tight) {
        const cls = `${cur.id || ""} ${typeof cur.className === "string" ? cur.className : ""}`;
        const hasPlayerCue =
          /player|video|plyr|vjs|jw|artplayer|dplayer|shaka|media/i.test(cls) ||
          Boolean(cur.querySelector("button, [role='button'], [role='slider'], input[type='range']"));
        if (hasPlayerCue) best = cur;
      } else {
        break;
      }
      cur = cur.parentElement;
    }
    return best;
  }

  function looksLikeNonPlayerIframe(frame) {
    const meta = `${frame.id || ""} ${frame.className || ""} ${frame.src || ""}`.toLowerCase();
    return /doubleclick|googlesyndication|adservice|analytics|recaptcha|turnstile|hcaptcha|chat|comment|disqus|facebook|twitter/.test(
      meta
    );
  }

  function findBestPlayerTarget() {
    // Ask embedded frames for a fresh video beacon in case user hasn't started playback yet
    for (const f of document.querySelectorAll("iframe")) {
      if ((f.id && f.id.startsWith("wwm-")) || f.closest("#wwm-pip-host, #wwm-ext-root")) continue;
      try {
        f.contentWindow?.postMessage({ channel: "WWM_DISCOVER_PLAYER_FRAME" }, "*");
      } catch {
        // Ignore
      }
    }

    let bestTopVideo = null;
    let bestTopScore = 0;
    for (const v of collectTopVideos()) {
      if (!isElVisibleForPlayer(v)) continue;
      const r = v.getBoundingClientRect();
      const area = Math.max(0, r.width) * Math.max(0, r.height);
      if (area < 12000 && v.readyState < 1) continue;
      let score = area;
      if (Number.isFinite(v.duration) && v.duration > 60) score += 60000;
      if (!v.paused) score += 50000;
      if (v.readyState >= 2) score += 15000;
      if (score > bestTopScore) {
        bestTopScore = score;
        bestTopVideo = v;
      }
    }

    let bestIframe = null;
    let bestIframeScore = 0;
    const now = Date.now();
    for (const f of document.querySelectorAll("iframe")) {
      if ((f.id && f.id.startsWith("wwm-")) || f.closest("#wwm-pip-host, #wwm-ext-root")) continue;
      if (!isElVisibleForPlayer(f) || looksLikeNonPlayerIframe(f)) continue;
      const r = f.getBoundingClientRect();
      if (r.width < 220 || r.height < 130) continue;
      let score = r.width * r.height;
      const beacon = knownVideoIframes.get(f);
      if (beacon && now - beacon.updatedAt < 10_000) {
        score += 1_000_000 + Math.min(500_000, beacon.score || 0);
      }
      const allowAttr = (f.getAttribute("allow") || "").toLowerCase();
      if (f.hasAttribute("allowfullscreen") || allowAttr.includes("fullscreen") || allowAttr.includes("autoplay")) {
        score += 150_000;
      }
      if (score > bestIframeScore) {
        bestIframeScore = score;
        bestIframe = f;
      }
    }

    if (bestTopVideo && bestTopScore >= bestIframeScore) {
      return findPlayerWrapperForVideo(bestTopVideo);
    }
    if (bestIframe) return bestIframe;
    return bestTopVideo ? findPlayerWrapperForVideo(bestTopVideo) : null;
  }

  function clearCinemaMarks() {
    if (cinemaTargetEl) {
      cinemaTargetEl.removeAttribute("data-wwm-cinema-target");
      cinemaTargetEl = null;
    }
    for (const anc of cinemaAncestors) {
      anc.removeAttribute("data-wwm-cinema-ancestor");
    }
    cinemaAncestors = [];
    for (const hiddenEl of cinemaHiddenEls) {
      hiddenEl.removeAttribute("data-wwm-cinema-hidden");
    }
    cinemaHiddenEls = [];
  }

  function hideNonPlayerSiblings(target) {
    const containers = [document.body, ...cinemaAncestors].filter(Boolean);
    for (const parent of containers) {
      for (const child of parent.children) {
        if (child.id && child.id.startsWith("wwm-")) continue;
        if (target && (child === target || child.contains(target))) continue;
        if (child.tagName === "STYLE" || child.tagName === "SCRIPT" || child.tagName === "LINK") continue;
        child.setAttribute("data-wwm-cinema-hidden", "1");
        cinemaHiddenEls.push(child);
      }
    }
  }

  function enterCinemaMode({ targetOverride = null, forFullscreen = false } = {}) {
    if (cinemaActive && !targetOverride) return true;
    const ytTheaterBtn = document.querySelector(".ytp-size-button");
    const ytPlayer = document.querySelector("#movie_player");
    if (ytPlayer && ytTheaterBtn && !document.querySelector("ytd-watch-flexy[theater]")) {
      try { ytTheaterBtn.click(); } catch {}
    }

    const target = targetOverride || findBestPlayerTarget();
    if (!target || target === document.body || target === document.documentElement) {
      if (!forFullscreen) {
        showToast("Start the video player first to use Cinema Mode");
      }
      return false;
    }

    if (cinemaActive) clearCinemaMarks();
    cinemaActive = true;
    cinemaForFullscreen = Boolean(forFullscreen);
    if (uiMode === "open") minimizeSidebar();

    let backdrop = document.getElementById("wwm-cinema-backdrop");
    if (!backdrop) {
      backdrop = document.createElement("div");
      backdrop.id = "wwm-cinema-backdrop";
    }
    const topContainer = getTopLayerContainer();
    if (backdrop.parentElement !== topContainer || topContainer.firstElementChild !== backdrop) {
      topContainer.insertBefore(backdrop, topContainer.firstChild);
    }

    cinemaTargetEl = target;
    target.setAttribute("data-wwm-cinema-target", "1");
    let cur = target.parentElement;
    while (cur && cur !== document.documentElement) {
      cur.setAttribute("data-wwm-cinema-ancestor", "1");
      cinemaAncestors.push(cur);
      cur = cur.parentElement;
    }
    hideNonPlayerSiblings(target);

    syncControlsVisibility();
    postToCinemaBar(windowFullscreenActive ? "Exit Fullscreen (Esc)" : "Exit Cinema Mode (Esc)");
    syncTopLayerHosts();
    updateLayoutCss();
    emitHostModeState();
    return true;
  }

  function exitCinemaMode() {
    if (!cinemaActive) return;
    cinemaActive = false;
    cinemaForFullscreen = false;
    document.getElementById("wwm-cinema-backdrop")?.remove();
    clearCinemaMarks();
    syncControlsVisibility();
    updateLayoutCss();
    emitHostModeState();
  }

  function toggleCinemaMode() {
    if (cinemaActive) {
      if (windowFullscreenActive || document.fullscreenElement) {
        exitAllFullscreenAndCinema({ onlyIfCinemaFromFullscreen: false });
      } else {
        exitCinemaMode();
      }
    } else {
      enterCinemaMode({ forFullscreen: false });
    }
  }

  // Independent Draggable & Resizable PiP Card management ('self' & 'friend')
  // Uses light-DOM wrapper + Shadow DOM <slot> so sibling extension frames see pip-card.html in window.parent.frames!
  function openPipCard(who) {
    if (pipCards.has(who)) return;

    const wrap = document.createElement("div");
    wrap.id = `wwm-pip-box-${who}`;

    const defaultW = 224;
    const defaultH = 148;
    const offsetRight = uiMode === "open" ? SIDEBAR_WIDTH + 18 : 64;
    const initialTop = 18;
    const initialLeft =
      who === "self"
        ? 18
        : Math.max(20, window.innerWidth - offsetRight - defaultW);

    wrap.style.cssText = `
      all: initial;
      position: fixed;
      left: ${initialLeft}px;
      top: ${initialTop}px;
      width: ${defaultW}px;
      height: ${defaultH}px;
      pointer-events: auto;
      border-radius: 12px;
      overflow: hidden;
      background: #14161c;
      border: 1px solid rgba(255, 255, 255, 0.16);
      box-shadow: 0 14px 36px rgba(0, 0, 0, 0.55);
      user-select: none;
      z-index: 2147483647;
      display: block;
    `;

    const pipUrl = safeExtUrl(`sidepanel/pip-card.html?who=${who}`);
    if (!pipUrl) return;
    const iframe = document.createElement("iframe");
    iframe.allow = "camera; microphone; autoplay";
    iframe.src = pipUrl;
    iframe.style.cssText = "width: 100%; height: 100%; border: 0; display: block;";
    wrap.appendChild(iframe);

    const cardShadow = wrap.attachShadow({ mode: "open" });
    const cardStyle = document.createElement("style");
    cardStyle.textContent = `
      :host { all: initial; display: block; width: 100%; height: 100%; }
      .drag { position: absolute; inset: 0; cursor: grab; z-index: 2; }
      .drag:active { cursor: grabbing; }
      .close {
        position: absolute; top: 6px; right: 6px; width: 22px; height: 22px;
        border: 0; border-radius: 50%; background: rgba(15,17,23,0.78); color: #fff;
        font-size: 13px; display: grid; place-items: center; cursor: pointer;
        opacity: 0; transition: opacity 0.14s ease; z-index: 4;
      }
      :host(:hover) .close { opacity: 1; }
      .close:hover { background: #ef4444; }
      .resize {
        position: absolute; right: 0; bottom: 0; width: 18px; height: 18px;
        cursor: nwse-resize; z-index: 4; opacity: 0; transition: opacity 0.14s ease;
      }
      .resize::after {
        content: ""; position: absolute; right: 4px; bottom: 4px; width: 8px; height: 8px;
        border-right: 2px solid rgba(255,255,255,0.75); border-bottom: 2px solid rgba(255,255,255,0.75);
      }
      :host(:hover) .resize { opacity: 1; }
    `;

    const slot = document.createElement("slot");
    const dragOverlay = document.createElement("div");
    dragOverlay.className = "drag";
    dragOverlay.title = "Drag to move · Drag corner to resize";

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "close";
    closeBtn.textContent = "×";
    closeBtn.title = "Close this picture-in-picture window";
    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      closePipCard(who, true);
    });

    const resizeHandle = document.createElement("div");
    resizeHandle.className = "resize";
    resizeHandle.title = "Drag to resize";

    let mode = null;
    let startX = 0;
    let startY = 0;
    let startLeft = 0;
    let startTop = 0;
    let startW = 0;
    let startH = 0;

    dragOverlay.addEventListener("pointerdown", (e) => {
      mode = "drag";
      startX = e.clientX;
      startY = e.clientY;
      const r = wrap.getBoundingClientRect();
      startLeft = r.left;
      startTop = r.top;
      iframe.style.pointerEvents = "none";
      dragOverlay.setPointerCapture(e.pointerId);
    });

    dragOverlay.addEventListener("pointermove", (e) => {
      if (mode !== "drag") return;
      const r = wrap.getBoundingClientRect();
      const nx = Math.max(8, Math.min(window.innerWidth - r.width - 8, startLeft + (e.clientX - startX)));
      const ny = Math.max(8, Math.min(window.innerHeight - r.height - 8, startTop + (e.clientY - startY)));
      wrap.style.left = `${nx}px`;
      wrap.style.top = `${ny}px`;
    });

    dragOverlay.addEventListener("pointerup", () => {
      mode = null;
      iframe.style.pointerEvents = "auto";
    });

    resizeHandle.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
      mode = "resize";
      startX = e.clientX;
      startY = e.clientY;
      const r = wrap.getBoundingClientRect();
      startW = r.width;
      startH = r.height;
      iframe.style.pointerEvents = "none";
      resizeHandle.setPointerCapture(e.pointerId);
    });

    resizeHandle.addEventListener("pointermove", (e) => {
      if (mode !== "resize") return;
      const nw = Math.max(140, Math.min(560, startW + (e.clientX - startX)));
      const nh = Math.max(94, Math.min(380, startH + (e.clientY - startY)));
      wrap.style.width = `${nw}px`;
      wrap.style.height = `${nh}px`;
    });

    resizeHandle.addEventListener("pointerup", () => {
      mode = null;
      iframe.style.pointerEvents = "auto";
    });

    isolateOverlayEvents(cardShadow);
    cardShadow.append(cardStyle, slot, dragOverlay, closeBtn, resizeHandle);
    pipLayer.appendChild(wrap);
    pipCards.set(who, { wrap, iframe });
  }

  function closePipCard(who, notifySidebar = false) {
    const entry = pipCards.get(who);
    if (!entry) return;
    entry.wrap.remove();
    pipCards.delete(who);
    if (notifySidebar) {
      postCommandToSidebar("HOST_PIP_CLOSED", { who });
    }
  }

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (windowFullscreenActive) {
        exitAllFullscreenAndCinema({ onlyIfCinemaFromFullscreen: true });
      } else if (cinemaActive) {
        exitCinemaMode();
      }
    }
  });

  // Reparent PiP & Shadow hosts inside active renderable top-layer containers:
  // 1) document.fullscreenElement ONLY when it is a container (NOT IFRAME/VIDEO/EMBED/OBJECT, which never render children)
  // 2) top-most open <dialog:modal> (e.g. 1waves.gd's #streaming modal via .showModal())
  // Uses atomic moveBefore() when available so existing state isn't interrupted.
  const NON_CONTAINER_FS_TAGS = new Set(["IFRAME", "VIDEO", "OBJECT", "EMBED"]);

  function getTopLayerContainer() {
    const fsEl = document.fullscreenElement;
    if (
      fsEl &&
      fsEl !== document.documentElement &&
      fsEl.nodeType === 1 &&
      !NON_CONTAINER_FS_TAGS.has(fsEl.tagName)
    ) {
      return fsEl;
    }
    const modals = document.querySelectorAll("dialog:modal");
    if (modals.length > 0) {
      return modals[modals.length - 1];
    }
    return document.documentElement || document.body;
  }

  function mountIntoContainer(container, node) {
    if (!container || !node) return;
    if (node.parentElement === container && container.lastElementChild === node) return;
    if (typeof container.moveBefore === "function" && document.contains(node)) {
      try {
        container.moveBefore(node, null);
        return;
      } catch {
        // Fallback when crossing contexts/disconnected
      }
    }
    container.appendChild(node);
  }

  function syncTopLayerHosts() {
    const container = getTopLayerContainer();
    const backdrop = document.getElementById("wwm-cinema-backdrop");
    if (backdrop && (backdrop.parentElement !== container || container.firstElementChild !== backdrop)) {
      if (typeof container.moveBefore === "function" && document.contains(backdrop)) {
        try {
          container.moveBefore(backdrop, container.firstChild);
        } catch {
          container.insertBefore(backdrop, container.firstChild);
        }
      } else {
        container.insertBefore(backdrop, container.firstChild);
      }
    }
    // Keep paint order at equal max z-index: sidebar < PiP faces < host/toasts < control iframes
    if (sidebarIframe) mountIntoContainer(container, sidebarIframe);
    mountIntoContainer(container, pipLayer);
    mountIntoContainer(container, host);
    for (const key of ["cinema", "emoji", "dock", "pill"]) {
      if (controlFrames[key]) mountIntoContainer(container, controlFrames[key]);
    }
  }

  let topLayerSyncScheduled = false;
  function scheduleTopLayerSync() {
    if (topLayerSyncScheduled) return;
    topLayerSyncScheduled = true;
    requestAnimationFrame(() => {
      topLayerSyncScheduled = false;
      syncTopLayerHosts();
      updateLayoutCss();
    });
  }

  const topLayerObserver = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.type === "attributes" && m.target?.tagName === "DIALOG") {
        scheduleTopLayerSync();
        return;
      }
      if (m.type === "childList") {
        const container = getTopLayerContainer();
        if (m.target === container) {
          for (const n of m.addedNodes) {
            if (n.nodeType === 1 && !(n.id && n.id.startsWith("wwm-"))) {
              scheduleTopLayerSync();
              return;
            }
          }
        }
        for (const n of m.addedNodes) {
          if (n.nodeType === 1 && (n.tagName === "DIALOG" || n.querySelector?.("dialog"))) {
            scheduleTopLayerSync();
            return;
          }
        }
        for (const n of m.removedNodes) {
          if (
            n === host ||
            n === pipLayer ||
            n === sidebarIframe ||
            n === controlFrames.pill ||
            n === controlFrames.dock ||
            n === controlFrames.emoji ||
            n === controlFrames.cinema ||
            (n.nodeType === 1 && n.contains?.(host))
          ) {
            scheduleTopLayerSync();
            return;
          }
        }
      }
    }
  });
  topLayerObserver.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["open"],
  });
  updateLayoutCss();

  let windowFsResizeTimer = null;
  window.addEventListener("resize", () => {
    if (!windowFullscreenActive || performance.now() - enteredWindowFsAt < 1200) return;
    clearTimeout(windowFsResizeTimer);
    windowFsResizeTimer = setTimeout(async () => {
      if (!windowFullscreenActive) return;
      const res = await safeRuntimeSend({ type: "WWM_GET_WINDOW_STATE" });
      if (res?.ok && res.state !== "fullscreen") {
        windowFullscreenActive = false;
        if (cinemaActive && cinemaForFullscreen) exitCinemaMode();
        emitHostModeState();
      }
    }, 220);
  });

  document.addEventListener("fullscreenchange", async () => {
    const fsEl = document.fullscreenElement;
    if (
      fsEl &&
      NON_CONTAINER_FS_TAGS.has(fsEl.tagName) &&
      (inRoomActive || uiMode !== "closed")
    ) {
      // Player inside an <iframe> or bare <video> entered restricted solo fullscreen where Chrome cannot render overlays.
      // Automatically hand off to edge-to-edge Theater + Window Fullscreen so faces, dock & sidebar stay visible!
      if (fsEl.tagName === "IFRAME") {
        knownVideoIframes.set(fsEl, { score: 2_000_000, updatedAt: Date.now() });
      }
      const alreadySameFs =
        windowFullscreenActive &&
        performance.now() - enteredWindowFsAt > 700 &&
        cinemaTargetEl &&
        (fsEl === cinemaTargetEl || cinemaTargetEl.contains(fsEl) || fsEl.contains(cinemaTargetEl));

      if (alreadySameFs) {
        await exitAllFullscreenAndCinema({ onlyIfCinemaFromFullscreen: true });
        return;
      }

      const promoted =
        fsEl.tagName === "VIDEO" ? findPlayerWrapperForVideo(fsEl) || fsEl : fsEl;
      handoffInProgress = true;
      try {
        await document.exitFullscreen().catch(() => {});
        enterCinemaMode({ targetOverride: promoted, forFullscreen: true });
        await enterWindowFullscreen();
      } finally {
        handoffInProgress = false;
      }
      return;
    }

    if (
      !fsEl &&
      !windowFullscreenActive &&
      !handoffInProgress &&
      cinemaActive &&
      cinemaForFullscreen &&
      !exitingFullscreenNow
    ) {
      exitCinemaMode();
    }
    syncTopLayerHosts();
    emitHostModeState();
  });

  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (!msg || msg.channel !== UI_CHANNEL) return;

    // Forward PIP_CARD_READY from pip-card.html -> sidebar iframe
    if (msg.type === "PIP_CARD_READY") {
      postCommandToSidebar("PIP_CARD_READY", { who: msg.who });
      return;
    }

    // Handle isolated extension control iframe actions (immune to host-page capture hijackers)
    if (isControlSource(event.source)) {
      if (msg.type === "CTRL_READY" && msg.view === "cinema") {
        postToCinemaBar(windowFullscreenActive ? "Exit Fullscreen (Esc)" : "Exit Cinema Mode (Esc)");
      } else if (msg.type === "UI_OPEN_SIDEBAR") {
        openSidebar();
      } else if (msg.type === "UI_DRAG_PILL") {
        const base =
          pillTopPx != null
            ? pillTopPx
            : (controlFrames.pill?.getBoundingClientRect().top || window.innerHeight / 2 - 18) + 18;
        pillTopPx = Math.max(48, Math.min(window.innerHeight - 48, base + (Number(msg.dy) || 0)));
        if (controlFrames.pill) controlFrames.pill.style.top = `${pillTopPx}px`;
      } else if (msg.type === "UI_DOCK_CMD" && msg.cmd) {
        postCommandToSidebar(msg.cmd);
      } else if (msg.type === "UI_DOCK_OPEN_CHAT") {
        openSidebar();
        postCommandToSidebar("HOST_OPEN_CHAT");
      } else if (msg.type === "UI_SEND_EMOJI" && msg.emoji) {
        spawnEmoji(msg.emoji);
        postCommandToSidebar("HOST_SEND_EMOJI", { emoji: msg.emoji });
      } else if (msg.type === "UI_HIDE_EMOJI") {
        emojiBarDismissed = true;
        syncControlsVisibility();
      } else if (msg.type === "UI_EXIT_CINEMA") {
        if (windowFullscreenActive || document.fullscreenElement) {
          exitAllFullscreenAndCinema({ onlyIfCinemaFromFullscreen: false });
        } else {
          exitCinemaMode();
        }
      }
      return;
    }

    if (!sidebarIframe || event.source !== sidebarIframe.contentWindow) return;

    if (msg.type === "UI_READY") {
      postCommandToSidebar("HOST_MODE_STATE", {
        uiMode,
        cinemaActive,
        isFullscreen: isAnyFullscreen(),
        overlayVersion: "1.2.0",
      });
    } else if (msg.type === "UI_MINIMIZE") {
      minimizeSidebar();
    } else if (msg.type === "UI_EXPAND") {
      openSidebar();
    } else if (msg.type === "UI_TOGGLE_FULLSCREEN") {
      toggleFullscreen();
    } else if (msg.type === "UI_TOGGLE_CINEMA") {
      toggleCinemaMode();
    } else if (msg.type === "UI_EXIT_CINEMA") {
      if (windowFullscreenActive || document.fullscreenElement) {
        exitAllFullscreenAndCinema({ onlyIfCinemaFromFullscreen: false });
      } else {
        exitCinemaMode();
      }
    } else if (msg.type === "UI_ROOM_STATE") {
      inRoomActive = Boolean(msg.inRoom);
      if (!inRoomActive) {
        closePipCard("self", false);
        closePipCard("friend", false);
        if (windowFullscreenActive || document.fullscreenElement) {
          exitAllFullscreenAndCinema({ onlyIfCinemaFromFullscreen: false });
        } else if (cinemaActive) {
          exitCinemaMode();
        }
      }
      syncControlsVisibility();
    } else if (msg.type === "UI_SET_PIP") {
      if (msg.open) openPipCard(msg.who);
      else closePipCard(msg.who, false);
    }
  });

  syncControlsVisibility();
  syncTopLayerHosts();

  function spawnEmoji(emoji) {
    const node = document.createElement("span");
    node.className = "floating-emoji";
    node.textContent = String(emoji).slice(0, 8);
    const leftPct = 18 + Math.random() * 64;
    const drift = (Math.random() - 0.5) * 90;
    node.style.left = `${leftPct}%`;
    node.style.setProperty("--drift", `${drift.toFixed(0)}px`);
    emojiLayer.appendChild(node);
    node.addEventListener("animationend", () => node.remove());
  }

  function showToast(text, actionLabel = "", actionUrl = "") {
    const toast = document.createElement("div");
    toast.className = "toast";
    const span = document.createElement("span");
    span.textContent = String(text || "");
    toast.appendChild(span);
    if (actionLabel && actionUrl) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "toast-btn";
      btn.textContent = actionLabel;
      btn.addEventListener("click", () => {
        if (actionUrl === "#reload") {
          location.reload();
        } else {
          safeRuntimeSend({ type: "OPEN_URL_IN_TAB", url: actionUrl });
        }
        toast.remove();
      });
      toast.appendChild(btn);
    }
    toastStack.appendChild(toast);
    setTimeout(() => toast.remove(), actionUrl ? 9000 : 3000);
  }

  function showChatNotification({ author = "Friend", text = "" }) {
    const cleanAuthor = String(author || "Friend").trim().slice(0, 48) || "Friend";
    const cleanText = String(text || "").trim();
    if (!cleanText) return;

    while (chatToastStack.children.length >= 3) {
      chatToastStack.firstElementChild?.remove();
    }

    const card = document.createElement("div");
    card.className = "chat-toast";
    card.title = "Click to open Chat";

    const avatar = document.createElement("div");
    avatar.className = "chat-toast-avatar";
    avatar.textContent = cleanAuthor[0].toUpperCase();

    const body = document.createElement("div");
    body.className = "chat-toast-body";

    const head = document.createElement("div");
    head.className = "chat-toast-head";
    const nameEl = document.createElement("span");
    nameEl.className = "chat-toast-author";
    nameEl.textContent = cleanAuthor;
    const hintEl = document.createElement("span");
    hintEl.className = "chat-toast-hint";
    hintEl.textContent = "Message";
    head.append(nameEl, hintEl);

    const msgEl = document.createElement("div");
    msgEl.className = "chat-toast-text";
    msgEl.textContent = cleanText;
    body.append(head, msgEl);

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "chat-toast-close";
    closeBtn.textContent = "✕";
    closeBtn.setAttribute("aria-label", "Dismiss notification");

    card.append(avatar, body, closeBtn);
    chatToastStack.appendChild(card);

    let dismissTimer = setTimeout(() => card.remove(), 4500);
    card.addEventListener("mouseenter", () => clearTimeout(dismissTimer));
    card.addEventListener("mouseleave", () => {
      clearTimeout(dismissTimer);
      dismissTimer = setTimeout(() => card.remove(), 2200);
    });

    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      clearTimeout(dismissTimer);
      card.remove();
    });

    card.addEventListener("click", () => {
      clearTimeout(dismissTimer);
      card.remove();
      openSidebar();
      postCommandToSidebar("HOST_OPEN_CHAT");
    });
  }

  if (isContextValid()) {
    try {
      chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
        if (!message || typeof message.type !== "string") return false;
        if (message.type === "WWM_TOGGLE_SIDEBAR") {
          toggleSidebar();
          sendResponse({ ok: true, mode: uiMode });
          return false;
        }
        if (message.type === "WWM_OPEN_SIDEBAR") {
          openSidebar();
          sendResponse({ ok: true, mode: uiMode });
          return false;
        }
        if (message.type === "WWM_SHOW_EMOJI") {
          spawnEmoji(message.emoji || "❤️");
          sendResponse({ ok: true });
          return false;
        }
        if (message.type === "WWM_SHOW_TOAST") {
          showToast(message.text, message.actionLabel, message.actionUrl);
          sendResponse({ ok: true });
          return false;
        }
        if (message.type === "WWM_CHAT_NOTIFY") {
          showChatNotification({ author: message.author, text: message.text });
          sendResponse({ ok: true });
          return false;
        }
        return false;
      });
    } catch {
      // Ignore invalidated context
    }
  }

  if (!isInvitePage && isContextValid()) {
    safeRuntimeSend({ type: "LAUNCHER_CHECK_AUTO_OPEN" }).then((res) => {
      if (res?.shouldOpen) openSidebar();
    });
  }
})();
