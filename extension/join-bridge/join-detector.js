// Detects WatchTogether invite pages (/join) and triggers 1-click join.
(() => {
  if (!document.querySelector('meta[name="watchtogether-invite"]')) return;

  window.addEventListener("watchtogether:join", (event) => {
    const detail = event.detail || {};
    const roomId = String(detail.roomId || document.body.dataset.wwmRoom || "").trim();
    const secret = String(detail.secret || document.body.dataset.wwmSecret || "").trim();
    const roomName = String(detail.roomName || document.body.dataset.wwmName || "").trim();
    const videoUrl = String(detail.videoUrl || document.body.dataset.wwmVideo || "").trim();
    if (!roomId || !secret) return;

    document.body.dataset.wwmHandled = "1";
    // Synchronous call keeps user gesture alive for chrome.sidePanel.open()
    try {
      if (chrome.runtime?.id) {
        const p = chrome.runtime.sendMessage({
          type: "OPEN_SIDE_PANEL_AND_JOIN",
          roomId,
          secret,
          roomName,
          videoUrl,
        });
        if (p && typeof p.catch === "function") p.catch(() => {});
      }
    } catch {
      // Context invalidated after extension reload
    }
  });
})();
