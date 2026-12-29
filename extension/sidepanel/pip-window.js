// Always-on-top Mini Webcam Window controller using Document Picture-in-Picture API.
// Moves the live call video stage into the floating OS-level PiP window (zero re-encoding,
// stays visible even in fullscreen Netflix / Prime / YouTube) and cleanly restores it on close.
// Falls back to classic <video>.requestPictureInPicture() if Document PiP is unavailable.

export class MiniPipController {
  constructor({ stageEl, homeParentEl, remoteVideoEl, onAction }) {
    this.stageEl = stageEl;
    this.homeParentEl = homeParentEl;
    this.remoteVideoEl = remoteVideoEl;
    this.onAction = onAction || (() => {});
    this.pipWindow = null;
    this.controlsEl = null;
    this.statusEl = null;
  }

  get isOpen() {
    return Boolean(this.pipWindow && !this.pipWindow.closed);
  }

  async toggle() {
    if (this.isOpen) {
      this.close();
      return false;
    }
    return this.open();
  }

  async open() {
    if (this.isOpen) return true;

    // Primary: Document Picture-in-Picture (must run synchronously inside click gesture)
    if ("documentPictureInPicture" in window) {
      try {
        const pipWin = await window.documentPictureInPicture.requestWindow({
          width: 340,
          height: 230,
        });
        this.pipWindow = pipWin;
        this.setupPipDocument(pipWin);
        return true;
      } catch (err) {
        console.warn("[WWM PiP] Document PiP unavailable, trying fallback:", err?.message || err);
      }
    }

    // Fallback: Classic Video Picture-in-Picture for the friend's webcam feed
    try {
      if (this.remoteVideoEl?.srcObject && this.remoteVideoEl.readyState >= 1) {
        await this.remoteVideoEl.requestPictureInPicture();
        return true;
      }
    } catch (err) {
      console.warn("[WWM PiP] Classic PiP fallback failed:", err?.message || err);
    }

    return false;
  }

  setupPipDocument(pipWin) {
    const doc = pipWin.document;
    doc.title = "WatchTogether Call";

    // Copy minimal dark styles directly into PiP window head
    const style = doc.createElement("style");
    style.textContent = `
      * { box-sizing: border-box; margin: 0; padding: 0; }
      html, body {
        width: 100%;
        height: 100%;
        overflow: hidden;
        background: #0d0f14;
        color: #f9fafb;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      }
      .pip-root {
        position: relative;
        width: 100%;
        height: 100%;
        display: flex;
        flex-direction: column;
        background: #0d0f14;
      }
      .video-stage {
        position: relative;
        flex: 1;
        width: 100%;
        height: 100%;
        background: #14171f;
        overflow: hidden;
        border-radius: 0;
        aspect-ratio: auto;
      }
      .video-remote {
        width: 100%;
        height: 100%;
        object-fit: cover;
        display: block;
      }
      .video-local {
        position: absolute;
        right: 10px;
        top: 10px;
        width: 78px;
        height: 54px;
        object-fit: cover;
        border-radius: 8px;
        border: 1.5px solid rgba(255,255,255,0.28);
        background: #1e222c;
        transform: scaleX(-1);
        box-shadow: 0 6px 16px rgba(0,0,0,0.45);
      }
      .stage-empty {
        position: absolute;
        inset: 0;
        display: grid;
        place-items: center;
        color: #9ca3af;
        font-size: 12px;
        text-align: center;
        padding: 12px;
      }
      .stage-empty.hidden { display: none; }
      .pip-status {
        position: absolute;
        left: 10px;
        top: 10px;
        padding: 3px 8px;
        border-radius: 999px;
        background: rgba(15, 17, 23, 0.78);
        border: 1px solid rgba(255,255,255,0.12);
        font-size: 11px;
        font-weight: 600;
        color: #d1fae5;
        backdrop-filter: blur(8px);
      }
      .pip-controls {
        position: absolute;
        left: 50%;
        bottom: 10px;
        transform: translateX(-50%);
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 5px 8px;
        border-radius: 999px;
        background: rgba(15, 17, 23, 0.85);
        border: 1px solid rgba(255,255,255,0.15);
        backdrop-filter: blur(10px);
        opacity: 0.9;
      }
      .pip-btn {
        border: 0;
        border-radius: 999px;
        padding: 6px 10px;
        background: rgba(255,255,255,0.12);
        color: #f9fafb;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        white-space: nowrap;
      }
      .pip-btn:hover { background: rgba(255,255,255,0.22); }
      .pip-btn.sync { background: #ef4444; }
      .pip-btn.sync:hover { background: #dc2626; }
      .pip-btn.off { background: rgba(239,68,68,0.28); color: #fecaca; }
    `;
    doc.head.appendChild(style);

    const root = doc.createElement("div");
    root.className = "pip-root";

    // Reparent the live stage element so WebRTC video tracks stay active at 0ms overhead
    root.appendChild(this.stageEl);

    const status = doc.createElement("div");
    status.className = "pip-status";
    status.textContent = "WatchTogether";
    this.statusEl = status;

    const controls = doc.createElement("div");
    controls.className = "pip-controls";
    const mkBtn = (label, cls, action) => {
      const b = doc.createElement("button");
      b.type = "button";
      b.className = `pip-btn ${cls || ""}`;
      b.textContent = label;
      b.addEventListener("click", () => this.onAction(action));
      return b;
    };
    const micBtn = mkBtn("Mic", "", "toggle-mic");
    const camBtn = mkBtn("Cam", "", "toggle-cam");
    const syncBtn = mkBtn("Sync Now", "sync", "force-sync");
    const laughBtn = mkBtn("😂", "", "emoji-laugh");
    const heartBtn = mkBtn("❤️", "", "emoji-heart");
    controls.append(micBtn, camBtn, syncBtn, laughBtn, heartBtn);
    this.controlsEl = { micBtn, camBtn };

    root.append(status, controls);
    doc.body.appendChild(root);

    pipWin.addEventListener("pagehide", () => {
      this.restoreStage();
    });
  }

  updateState({ statusText, micOn, camOn }) {
    if (!this.isOpen) return;
    if (this.statusEl && statusText) this.statusEl.textContent = statusText;
    if (this.controlsEl) {
      this.controlsEl.micBtn.textContent = micOn ? "Mic" : "Muted";
      this.controlsEl.micBtn.classList.toggle("off", !micOn);
      this.controlsEl.camBtn.textContent = camOn ? "Cam" : "Cam Off";
      this.controlsEl.camBtn.classList.toggle("off", !camOn);
    }
  }

  restoreStage() {
    if (this.stageEl && this.homeParentEl && this.stageEl.parentElement !== this.homeParentEl) {
      this.homeParentEl.prepend(this.stageEl);
    }
    this.pipWindow = null;
    this.controlsEl = null;
    this.statusEl = null;
    this.onAction("pip-closed");
  }

  close() {
    if (this.pipWindow && !this.pipWindow.closed) {
      this.pipWindow.close();
    } else {
      this.restoreStage();
    }
  }
}
