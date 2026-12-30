(() => {
  const UI_CHANNEL = "WWM_OVERLAY_UI";
  const params = new URLSearchParams(location.search);
  const view = params.get("view") || "pill";

  const pillEl = document.getElementById("pill");
  const dockEl = document.getElementById("mini-dock");
  const emojiEl = document.getElementById("mini-emoji-bar");
  const cinemaEl = document.getElementById("cinema-bar");

  function sendToHost(type, extra = {}) {
    window.parent.postMessage({ channel: UI_CHANNEL, view, type, ...extra }, "*");
  }

  if (view === "pill") {
    pillEl.classList.remove("hidden");
    let dragging = false;
    let moved = false;
    let startScreenY = 0;

    pillEl.addEventListener("pointerdown", (e) => {
      dragging = true;
      moved = false;
      startScreenY = e.screenY;
    });

    pillEl.addEventListener("pointermove", (e) => {
      if (!dragging) return;
      const dy = e.screenY - startScreenY;
      if (!moved && Math.abs(dy) > 4) {
        moved = true;
        try {
          pillEl.setPointerCapture(e.pointerId);
        } catch {
          // Ignore capture failures
        }
      }
      if (moved) {
        startScreenY = e.screenY;
        sendToHost("UI_DRAG_PILL", { dy });
      }
    });

    pillEl.addEventListener("pointerup", () => {
      dragging = false;
    });

    pillEl.addEventListener("click", (e) => {
      if (moved) {
        e.preventDefault();
        moved = false;
        return;
      }
      sendToHost("UI_OPEN_SIDEBAR");
    });
  } else if (view === "dock") {
    dockEl.classList.remove("hidden");
    document.getElementById("dock-expand").addEventListener("click", () => sendToHost("UI_OPEN_SIDEBAR"));
    document.getElementById("dock-copy").addEventListener("click", () => sendToHost("UI_DOCK_CMD", { cmd: "HOST_COPY_LINK" }));
    document.getElementById("dock-sync").addEventListener("click", () => sendToHost("UI_DOCK_CMD", { cmd: "HOST_SYNC_NOW" }));
    document.getElementById("dock-chat").addEventListener("click", () => sendToHost("UI_DOCK_OPEN_CHAT"));
    document.getElementById("dock-leave").addEventListener("click", () => sendToHost("UI_DOCK_CMD", { cmd: "HOST_LEAVE_ROOM" }));
  } else if (view === "emoji") {
    emojiEl.classList.remove("hidden");
    for (const em of ["😂", "❤️", "😱", "🔥", "👏", "😭"]) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "mini-emoji-btn";
      b.textContent = em;
      b.addEventListener("click", () => sendToHost("UI_SEND_EMOJI", { emoji: em }));
      emojiEl.appendChild(b);
    }
    const close = document.createElement("button");
    close.type = "button";
    close.className = "mini-emoji-btn";
    close.textContent = "×";
    close.title = "Hide reaction bar";
    close.addEventListener("click", () => sendToHost("UI_HIDE_EMOJI"));
    emojiEl.appendChild(close);
  } else if (view === "cinema") {
    cinemaEl.classList.remove("hidden");
    cinemaEl.addEventListener("click", () => sendToHost("UI_EXIT_CINEMA"));
    window.addEventListener("message", (event) => {
      const msg = event.data;
      if (msg?.channel === UI_CHANNEL && msg.type === "HOST_CINEMA_LABEL" && msg.label) {
        cinemaEl.textContent = String(msg.label);
      }
    });
  }

  sendToHost("CTRL_READY");
})();
