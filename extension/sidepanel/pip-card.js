const params = new URLSearchParams(location.search);
const who = params.get("who") === "friend" ? "friend" : "self";
document.body.dataset.who = who;

const vid = document.getElementById("vid");
const fallback = document.getElementById("fallback");
const avatar = document.getElementById("avatar");
const micIcon = document.getElementById("mic-icon");
const nameEl = document.getElementById("name");
const timeEl = document.getElementById("time");
let streamBound = false;

function refreshVideoVisibility() {
  const stream = vid.srcObject;
  const hasLiveVideo =
    Boolean(stream) &&
    stream.getVideoTracks().some((t) => t.readyState === "live" && t.enabled);
  fallback.classList.toggle("hidden", hasLiveVideo);
}

window.__wwmSetStream = (stream) => {
  streamBound = true;
  if (vid.srcObject !== stream) {
    vid.srcObject = stream || null;
  }
  if (stream) {
    vid.play().catch(() => {});
  }
  refreshVideoVisibility();
};

window.__wwmUpdateMeta = ({ name, micOn, timeText, speaking, camOn }) => {
  if (name) {
    nameEl.textContent = name;
    avatar.textContent = String(name)[0].toUpperCase();
  }
  if (typeof micOn === "boolean") {
    micIcon.textContent = micOn ? "🎙" : "🔇";
  }
  if (timeText !== undefined) {
    timeEl.textContent = timeText;
  }
  document.body.dataset.speaking = speaking ? "1" : "0";
  if (typeof camOn === "boolean" && !camOn) {
    fallback.classList.remove("hidden");
  } else {
    refreshVideoVisibility();
  }
};

// Direct pull from sibling sidepanel.html frame (zero race conditions!)
function pullFromSidebar() {
  try {
    const frames = window.parent.frames;
    for (let i = 0; i < frames.length; i++) {
      const f = frames[i];
      if (f === window) continue;
      try {
        if (typeof f.__wwmGetCardData === "function") {
          const data = f.__wwmGetCardData(who);
          if (data) {
            window.__wwmSetStream(data.stream);
            window.__wwmUpdateMeta(data.meta);
            return true;
          }
        }
      } catch {
        // Cross-origin frame on page
      }
    }
  } catch {
    // Ignore
  }
  return false;
}

if (!pullFromSidebar()) {
  window.parent.postMessage({ channel: "WWM_OVERLAY_UI", type: "PIP_CARD_READY", who }, "*");
  let tries = 0;
  const retryTimer = setInterval(() => {
    tries++;
    if (streamBound || pullFromSidebar() || tries >= 12) {
      clearInterval(retryTimer);
    } else {
      window.parent.postMessage({ channel: "WWM_OVERLAY_UI", type: "PIP_CARD_READY", who }, "*");
    }
  }, 150);
}
