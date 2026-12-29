const statusEl = document.getElementById("status");
const btn = document.getElementById("btn-grant");

async function requestAccess() {
  statusEl.textContent = "Please click Allow in Chrome's permission prompt…";
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
    for (const track of stream.getTracks()) track.stop();
    statusEl.textContent = "Granted! Returning to WatchTogether…";
    statusEl.className = "status ok";
    chrome.runtime.sendMessage({ type: "MEDIA_PERMISSION_GRANTED" }).catch(() => {});
    setTimeout(() => window.close(), 400);
  } catch (err) {
    // Try audio-only fallback if camera is absent or busy
    try {
      const audioOnly = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      for (const track of audioOnly.getTracks()) track.stop();
      statusEl.textContent = "Microphone granted! Returning to WatchTogether…";
      statusEl.className = "status ok";
      chrome.runtime.sendMessage({ type: "MEDIA_PERMISSION_GRANTED" }).catch(() => {});
      setTimeout(() => window.close(), 400);
    } catch {
      statusEl.textContent =
        "Permission blocked (" + (err?.name || "error") + "). Allow camera/mic in Chrome site settings above, then click the button.";
    }
  }
}

btn.addEventListener("click", requestAccess);
requestAccess();
