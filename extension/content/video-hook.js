// Universal video hook injected into ALL frames (including cross-origin iframes).
// Detects the dominant HTML5 <video>, bridges MAIN-world adapters (Netflix/YouTube),
// prevents echo loops, executes soft/hard sync, and applies smooth audio ducking.
(() => {
  if (window.__wwmVideoHookLoaded) return;
  window.__wwmVideoHookLoaded = true;

  const isNetflix = /(^|\.)netflix\.com$/i.test(location.hostname);
  const isYouTube = /(^|\.)youtube\.com$/i.test(location.hostname);
  const NETFLIX_CHANNEL = "WWM_NETFLIX_BRIDGE";
  const YOUTUBE_CHANNEL = "WWM_YOUTUBE_BRIDGE";

  let activeVideo = null;
  let activeScore = 0;
  let listenersAbort = null;
  let suppressPlayUntil = 0;
  let suppressPauseUntil = 0;
  let suppressSeekUntil = 0;
  let isBuffering = false;
  let bufferingTimer = null;
  let isAdPlaying = false;
  let lastNonAdTime = 0;
  let lastNonAdPaused = true;
  let adEndSettleTimer = null;
  let lastHeartbeatAt = 0;
  let lastReportedPaused = null;
  let lastSeekTarget = null;
  let lastSeekCheckTimer = null;
  let lastUserInteractionAt = 0;

  // Audio ducking state
  let userBaseVolume = 1.0;
  let currentDuckFactor = 1.0;
  let lastAppliedVolume = null;
  let duckAnimId = null;

  // Netflix bridge RPC tracking
  let nfReqCounter = 1;
  const nfPending = new Map();

  function safeSend(msg) {
    try {
      if (!chrome.runtime?.id) return;
      const p = chrome.runtime.sendMessage(msg);
      if (p && typeof p.catch === "function") p.catch(() => {});
    } catch {
      // Extension reloaded or context invalidated
    }
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg) return;

    if (msg.channel === NETFLIX_CHANNEL && msg.direction === "from-main") {
      const entry = nfPending.get(msg.reqId);
      if (entry) {
        nfPending.delete(msg.reqId);
        clearTimeout(entry.timer);
        entry.resolve(msg);
      }
      return;
    }

    if (msg.channel === YOUTUBE_CHANNEL && msg.direction === "from-main") {
      if (msg.type === "AD_STATE") {
        const nextAd = Boolean(msg.isAdPlaying);
        if (nextAd !== isAdPlaying) {
          isAdPlaying = nextAd;
          clearTimeout(adEndSettleTimer);
          if (nextAd) {
            safeSend({
              type: "VIDEO_EVENT",
              event: "ad_started",
              payload: {
                ...getSnapshot(),
                preAdTime: lastNonAdTime,
                preAdPaused: lastNonAdPaused,
              },
            });
          } else {
            // Wait ~400ms so YouTube restores the movie's real timestamp after the ad ends
            adEndSettleTimer = setTimeout(() => {
              if (!isAdPlaying) {
                safeSend({
                  type: "VIDEO_EVENT",
                  event: "ad_ended",
                  payload: {
                    ...getSnapshot(),
                    preAdTime: lastNonAdTime,
                    preAdPaused: lastNonAdPaused,
                  },
                });
              }
            }, 400);
          }
        }
      } else if (msg.type === "SPA_NAVIGATE") {
        safeSend({
          type: "VIDEO_SPA_NAVIGATE",
          url: msg.url || location.href,
          title: msg.title || document.title || "",
        });
      }
    }
  });

  function sendNetflix(type, extra = {}, timeoutMs = 450) {
    if (!isNetflix) return Promise.resolve({ ok: false });
    return new Promise((resolve) => {
      const reqId = nfReqCounter++;
      const timer = setTimeout(() => {
        nfPending.delete(reqId);
        resolve({ ok: false, timeout: true });
      }, timeoutMs);
      nfPending.set(reqId, { resolve, timer });
      window.postMessage(
        {
          channel: NETFLIX_CHANNEL,
          direction: "to-main",
          reqId,
          type,
          ...extra,
        },
        window.location.origin
      );
    });
  }

  // Recursively collect <video> elements, including open Shadow DOM trees
  function collectVideos(root = document, out = []) {
    try {
      const list = root.querySelectorAll("video");
      for (const v of list) out.push(v);
      const all = root.querySelectorAll("*");
      for (const el of all) {
        if (el.shadowRoot) {
          collectVideos(el.shadowRoot, out);
        }
      }
    } catch {
      // Ignore inaccessible subtrees
    }
    return out;
  }

  function isHiddenOrPreviewVideo(video) {
    if (!video || !document.contains(video)) return true;
    if (isYouTube && video.closest("ytd-video-preview, ytd-reel-video-renderer, ytd-thumbnail")) {
      return true;
    }
    if (video.closest("[hidden]")) return true;
    // Ignore decorative page videos sitting behind an active native modal dialog (e.g. streaming modal)
    const modals = document.querySelectorAll("dialog:modal");
    if (modals.length > 0) {
      const topModal = modals[modals.length - 1];
      if (!topModal.contains(video)) return true;
    }
    try {
      const style = getComputedStyle(video);
      if (style.display === "none" || style.visibility === "hidden" || parseFloat(style.opacity) === 0) {
        return true;
      }
    } catch {
      // Ignore detached style errors
    }
    return false;
  }

  function scoreVideo(video) {
    if (isHiddenOrPreviewVideo(video)) return 0;
    const rect = video.getBoundingClientRect();
    const area = Math.max(0, rect.width) * Math.max(0, rect.height);
    if (area < 12000 && video.readyState < 1) return 0;

    let score = area;
    if (isYouTube && (video.closest("#movie_player") || video.classList.contains("html5-main-video"))) {
      score += 250000;
    }
    const dur = video.duration;
    if (Number.isFinite(dur) && dur > 60) score += 60000;
    else if (Number.isFinite(dur) && dur > 15) score += 20000;
    else if (Number.isFinite(dur) && dur > 0 && dur < 10) score -= 40000;

    if (!video.paused) score += 50000;
    if (!video.muted) score += 15000;
    if (!video.loop) score += 10000;
    if (video.readyState >= 2) score += 15000;
    if (rect.width === 0 || rect.height === 0) score = Math.min(score, 1000);
    return Math.max(0, score);
  }

  function pickBestVideo() {
    const videos = collectVideos();
    let best = null;
    let bestScore = 0;
    for (const v of videos) {
      const s = scoreVideo(v);
      if (s > bestScore) {
        bestScore = s;
        best = v;
      }
    }
    return { video: best, score: bestScore };
  }

  function getSnapshot() {
    if (!activeVideo) {
      return {
        currentTime: 0,
        duration: 0,
        paused: true,
        buffering: false,
        playbackRate: 1,
        adPlaying: isAdPlaying,
        url: location.href,
        title: document.title || "",
        videoScore: 0,
        isIframe: window !== window.top,
      };
    }
    return {
      currentTime: Number.isFinite(activeVideo.currentTime) ? activeVideo.currentTime : 0,
      duration: Number.isFinite(activeVideo.duration) ? activeVideo.duration : 0,
      paused: Boolean(activeVideo.paused),
      buffering: isBuffering,
      playbackRate: Number.isFinite(activeVideo.playbackRate) ? activeVideo.playbackRate : 1,
      adPlaying: isAdPlaying,
      url: location.href,
      title: document.title || "",
      videoScore: activeScore,
      isIframe: window !== window.top,
    };
  }

  function suppressPlay(ms = 400) {
    suppressPlayUntil = Math.max(suppressPlayUntil, performance.now() + ms);
  }

  function suppressPause(ms = 400) {
    suppressPauseUntil = Math.max(suppressPauseUntil, performance.now() + ms);
  }

  function suppressSeek(ms = 450) {
    suppressSeekUntil = Math.max(suppressSeekUntil, performance.now() + ms);
  }

  function cancelBufferingTimer() {
    if (bufferingTimer) {
      clearTimeout(bufferingTimer);
      bufferingTimer = null;
    }
  }

  function animateVolumeTo(targetVol) {
    if (!activeVideo) return;
    if (duckAnimId) cancelAnimationFrame(duckAnimId);
    const startVol = activeVideo.volume;
    const clampedTarget = Math.min(1, Math.max(0, targetVol));
    if (Math.abs(startVol - clampedTarget) < 0.01) {
      lastAppliedVolume = clampedTarget;
      activeVideo.volume = clampedTarget;
      return;
    }
    const duration = clampedTarget < startVol ? 140 : 420; // Fast duck down, smooth restore up
    const startedAt = performance.now();

    function step(now) {
      if (!activeVideo) return;
      const t = Math.min(1, (now - startedAt) / duration);
      // Ease out cubic
      const eased = 1 - Math.pow(1 - t, 3);
      const next = startVol + (clampedTarget - startVol) * eased;
      lastAppliedVolume = next;
      try {
        activeVideo.volume = Math.min(1, Math.max(0, next));
      } catch {
        // Ignore read-only volume environments
      }
      if (t < 1) {
        duckAnimId = requestAnimationFrame(step);
      } else {
        duckAnimId = null;
      }
    }
    duckAnimId = requestAnimationFrame(step);
  }

  function bindVideo(video, score) {
    if (listenersAbort) {
      listenersAbort.abort();
      listenersAbort = null;
    }
    cancelBufferingTimer();
    isBuffering = false;
    activeVideo = video;
    activeScore = score;

    if (!video) {
      safeSend({ type: "VIDEO_LOST" });
      return;
    }

    userBaseVolume = Number.isFinite(video.volume) ? video.volume : 1.0;
    lastAppliedVolume = null;
    // Enable pitch preservation for smooth playbackRate slewing
    if ("preservesPitch" in video) video.preservesPitch = true;

    const controller = new AbortController();
    listenersAbort = controller;
    const opts = { signal: controller.signal };

    video.addEventListener(
      "play",
      () => {
        if (!isAdPlaying) {
          lastNonAdPaused = false;
          if (Number.isFinite(video.currentTime)) lastNonAdTime = video.currentTime;
        }
        if (isAdPlaying || performance.now() < suppressPlayUntil) return;
        lastUserInteractionAt = performance.now();
        lastReportedPaused = false;
        safeSend({ type: "VIDEO_EVENT", event: "play", payload: getSnapshot() });
      },
      opts
    );

    video.addEventListener(
      "pause",
      () => {
        if (!isAdPlaying) {
          lastNonAdPaused = true;
          if (Number.isFinite(video.currentTime)) lastNonAdTime = video.currentTime;
        }
        if (isAdPlaying || performance.now() < suppressPauseUntil || video.ended) return;
        lastUserInteractionAt = performance.now();
        lastReportedPaused = true;
        safeSend({ type: "VIDEO_EVENT", event: "pause", payload: getSnapshot() });
      },
      opts
    );

    video.addEventListener(
      "timeupdate",
      () => {
        if (!isAdPlaying && !video.seeking && Number.isFinite(video.currentTime)) {
          lastNonAdTime = video.currentTime;
          lastNonAdPaused = Boolean(video.paused);
        }
      },
      opts
    );

    video.addEventListener(
      "seeked",
      () => {
        if (isAdPlaying || performance.now() < suppressSeekUntil) return;
        lastUserInteractionAt = performance.now();
        safeSend({ type: "VIDEO_EVENT", event: "seeked", payload: getSnapshot() });
      },
      opts
    );

    video.addEventListener(
      "waiting",
      () => {
        if (isAdPlaying) return;
        cancelBufferingTimer();
        bufferingTimer = setTimeout(() => {
          if (!activeVideo || activeVideo.paused) return;
          isBuffering = true;
          safeSend({ type: "VIDEO_EVENT", event: "buffering", payload: getSnapshot() });
        }, 350);
      },
      opts
    );

    video.addEventListener(
      "stalled",
      () => {
        if (isAdPlaying) return;
        cancelBufferingTimer();
        bufferingTimer = setTimeout(() => {
          if (!activeVideo || activeVideo.paused) return;
          isBuffering = true;
          safeSend({ type: "VIDEO_EVENT", event: "buffering", payload: getSnapshot() });
        }, 500);
      },
      opts
    );

    const onRecovered = () => {
      cancelBufferingTimer();
      if (isBuffering) {
        isBuffering = false;
        safeSend({ type: "VIDEO_EVENT", event: "ready", payload: getSnapshot() });
      }
    };
    video.addEventListener("playing", onRecovered, opts);
    video.addEventListener("canplay", onRecovered, opts);

    video.addEventListener(
      "volumechange",
      () => {
        if (
          lastAppliedVolume !== null &&
          Math.abs(video.volume - lastAppliedVolume) < 0.025
        ) {
          return;
        }
        // User manually adjusted volume on the native player
        if (currentDuckFactor >= 0.99) {
          userBaseVolume = video.volume;
        } else if (currentDuckFactor > 0.01) {
          userBaseVolume = Math.min(1, video.volume / currentDuckFactor);
        }
      },
      opts
    );

    safeSend({ type: "VIDEO_FOUND", ...getSnapshot() });
    notifyTopPlayerFrame();
  }

  function notifyTopPlayerFrame() {
    if (window === window.top) return;
    try {
      window.top.postMessage(
        {
          channel: "WWM_PLAYER_FRAME",
          hasVideo: Boolean(activeVideo),
          score: activeScore,
          playing: Boolean(activeVideo && !activeVideo.paused),
        },
        "*"
      );
    } catch {
      // Ignore restricted top frame
    }
  }

  function scanAndAttach() {
    const { video, score } = pickBestVideo();
    if (video && video !== activeVideo) {
      if (!activeVideo || score > activeScore + 10000 || !document.contains(activeVideo)) {
        bindVideo(video, score);
      }
    } else if (video && video === activeVideo) {
      activeScore = score;
    } else if (!video && activeVideo && !document.contains(activeVideo)) {
      bindVideo(null, 0);
    }
  }

  async function executeSyncCommand(cmd) {
    if (!activeVideo) scanAndAttach();
    if (!activeVideo) return { ok: false, error: "No video element found" };
    if (isAdPlaying && cmd.action !== "set_ducking") {
      return { ok: true, skipped: "ad-playing" };
    }

    const isBackgroundDrift = cmd.explicit === false;
    if (
      isBackgroundDrift &&
      (cmd.action === "play" || cmd.action === "pause" || cmd.action === "seek") &&
      performance.now() - lastUserInteractionAt < 1000
    ) {
      return { ok: true, skipped: "recent-user-action", state: getSnapshot() };
    }

    switch (cmd.action) {
      case "play": {
        suppressPlay(900);
        const seekThreshold = cmd.forceSeek ? 0.25 : 0.9;
        if (Number.isFinite(cmd.time) && Math.abs(activeVideo.currentTime - cmd.time) > seekThreshold) {
          suppressSeek(1200);
          await performSeek(cmd.time);
        }
        if (isNetflix) {
          const r = await sendNetflix("PLAY");
          if (!r.ok) await activeVideo.play().catch(() => {});
        } else {
          await activeVideo.play().catch(() => {});
        }
        lastReportedPaused = false;
        return { ok: true, state: getSnapshot() };
      }

      case "pause": {
        suppressPause(900);
        if (isNetflix) {
          const r = await sendNetflix("PAUSE");
          if (!r.ok) activeVideo.pause();
        } else {
          activeVideo.pause();
        }
        const seekThreshold = cmd.forceSeek ? 0.25 : 1.2;
        if (Number.isFinite(cmd.time) && Math.abs(activeVideo.currentTime - cmd.time) > seekThreshold) {
          suppressSeek(1200);
          await performSeek(cmd.time);
        }
        lastReportedPaused = true;
        return { ok: true, state: getSnapshot() };
      }

      case "seek": {
        suppressSeek(1200);
        await performSeek(cmd.time);
        if (cmd.resetRate !== false && Math.abs(activeVideo.playbackRate - 1) > 0.005) {
          await setRate(1.0);
        }
        return { ok: true, state: getSnapshot() };
      }

      case "set_rate": {
        const rate = Math.min(1.15, Math.max(0.85, Number(cmd.rate) || 1.0));
        if (Math.abs(activeVideo.playbackRate - rate) > 0.004) {
          await setRate(rate);
        }
        return { ok: true };
      }

      case "set_ducking": {
        const factor = Math.min(1, Math.max(0, Number(cmd.factor ?? 1)));
        currentDuckFactor = factor;
        animateVolumeTo(userBaseVolume * factor);
        return { ok: true };
      }

      case "reset_ducking": {
        currentDuckFactor = 1.0;
        animateVolumeTo(userBaseVolume);
        return { ok: true };
      }

      default:
        return { ok: false, error: `Unknown action: ${cmd.action}` };
    }
  }

  async function performSeek(rawTime) {
    const target = Math.max(0, Number(rawTime) || 0);
    lastSeekTarget = target;
    if (isNetflix) {
      const r = await sendNetflix("SEEK", { time: target });
      if (r.ok) return;
    }
    try {
      activeVideo.currentTime = target;
    } catch {
      return;
    }

    // Verify proprietary players didn't silently reject/revert the seek
    if (lastSeekCheckTimer) clearTimeout(lastSeekCheckTimer);
    const wasPaused = activeVideo.paused;
    lastSeekCheckTimer = setTimeout(() => {
      if (!activeVideo || lastSeekTarget === null) return;
      const diff = Math.abs(activeVideo.currentTime - lastSeekTarget);
      const tolerance = wasPaused ? 2.5 : 4.0;
      if (diff > tolerance) {
        safeSend({
          type: "VIDEO_EVENT",
          event: "seek_rejected",
          payload: { target: lastSeekTarget, actual: activeVideo.currentTime },
        });
      }
      lastSeekTarget = null;
    }, 400);
  }

  async function setRate(rate) {
    if ("preservesPitch" in activeVideo) activeVideo.preservesPitch = true;
    if (isNetflix) {
      const r = await sendNetflix("SET_RATE", { rate });
      if (r.ok) return;
    }
    try {
      activeVideo.playbackRate = rate;
    } catch {
      // Ignore unsupported rate writes
    }
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message.type !== "string") return false;

    if (message.type === "WWM_PING_VIDEO") {
      scanAndAttach();
      sendResponse({ ok: true, video: activeVideo ? getSnapshot() : null });
      return false;
    }

    if (message.type === "WWM_SYNC_CMD") {
      (async () => {
        const res = await executeSyncCommand(message.cmd || {});
        sendResponse(res);
      })();
      return true;
    }

    return false;
  });

  window.addEventListener("message", (event) => {
    if (event.data?.channel === "WWM_DISCOVER_PLAYER_FRAME" && activeVideo) {
      notifyTopPlayerFrame();
      return;
    }
  });

  // Periodic lightweight scan + heartbeat
  const observer = new MutationObserver(() => {
    scanAndAttach();
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });

  scanAndAttach();
  setInterval(() => {
    scanAndAttach();
    const now = Date.now();
    if (activeVideo) {
      if (!isAdPlaying && !activeVideo.seeking && Number.isFinite(activeVideo.currentTime)) {
        lastNonAdTime = activeVideo.currentTime;
        lastNonAdPaused = Boolean(activeVideo.paused);
      }
      if (now - lastHeartbeatAt >= 480) {
        lastHeartbeatAt = now;
        safeSend({ type: "VIDEO_HEARTBEAT", ...getSnapshot() });
        notifyTopPlayerFrame();
      }
    }
  }, 500);
})();
