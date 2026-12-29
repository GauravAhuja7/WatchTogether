// Runs in Netflix MAIN world to access Cadmium player API for clean DRM-safe seeking.
(() => {
  if (window.__wwmNetflixMainLoaded) return;
  window.__wwmNetflixMainLoaded = true;

  const CHANNEL = "WWM_NETFLIX_BRIDGE";

  function getNetflixPlayer() {
    try {
      const api = window.netflix?.appContext?.state?.playerApp?.getAPI?.();
      const videoPlayer = api?.videoPlayer;
      if (!videoPlayer) return null;
      const ids = videoPlayer.getAllPlayerSessionIds?.();
      if (!Array.isArray(ids) || ids.length === 0) return null;
      // Prefer the watch session if multiple exist
      const sessionId = ids.find((id) => String(id).includes("watch")) || ids[0];
      return videoPlayer.getVideoPlayerBySessionId?.(sessionId) || null;
    } catch {
      return null;
    }
  }

  function readState(player) {
    if (!player) return null;
    try {
      const currentMs = typeof player.getCurrentTime === "function" ? player.getCurrentTime() : 0;
      const durationMs = typeof player.getDuration === "function" ? player.getDuration() : 0;
      const paused =
        typeof player.isPaused === "function"
          ? Boolean(player.isPaused())
          : Boolean(document.querySelector("video")?.paused);
      const buffering = typeof player.isLoading === "function" ? Boolean(player.isLoading()) : false;
      return {
        available: true,
        currentTime: currentMs / 1000,
        duration: durationMs / 1000,
        paused,
        buffering,
      };
    } catch {
      return null;
    }
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.channel !== CHANNEL || msg.direction !== "to-main") return;

    const player = getNetflixPlayer();
    const reply = (payload) => {
      window.postMessage(
        {
          channel: CHANNEL,
          direction: "from-main",
          reqId: msg.reqId,
          ...payload,
        },
        window.location.origin
      );
    };

    if (!player) {
      reply({ ok: false, available: false });
      return;
    }

    try {
      switch (msg.type) {
        case "PING":
          reply({ ok: true, state: readState(player) });
          break;
        case "SEEK": {
          const targetMs = Math.max(0, Math.round(Number(msg.time) * 1000));
          player.seek(targetMs);
          reply({ ok: true, state: readState(player) });
          break;
        }
        case "PLAY":
          player.play();
          reply({ ok: true, state: readState(player) });
          break;
        case "PAUSE":
          player.pause();
          reply({ ok: true, state: readState(player) });
          break;
        case "SET_RATE": {
          const rate = Number(msg.rate) || 1;
          if (typeof player.setPlaybackRate === "function") {
            player.setPlaybackRate(rate);
          } else {
            const v = document.querySelector("video");
            if (v) v.playbackRate = rate;
          }
          reply({ ok: true });
          break;
        }
        default:
          reply({ ok: false, error: "unknown-command" });
      }
    } catch (err) {
      reply({ ok: false, error: err?.message || String(err) });
    }
  });
})();
