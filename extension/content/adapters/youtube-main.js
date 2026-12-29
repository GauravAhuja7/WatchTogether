// Runs in YouTube MAIN world to detect pre-roll/mid-roll ads and SPA video navigation.
(() => {
  if (window.__wwmYoutubeMainLoaded) return;
  window.__wwmYoutubeMainLoaded = true;

  const CHANNEL = "WWM_YOUTUBE_BRIDGE";
  let lastAdState = false;
  let lastHref = location.href;

  function post(type, payload = {}) {
    window.postMessage(
      {
        channel: CHANNEL,
        direction: "from-main",
        type,
        ...payload,
      },
      window.location.origin
    );
  }

  function checkAdState() {
    const player = document.querySelector("#movie_player, .html5-video-player");
    const hasAdOverlay = Boolean(
      document.querySelector(".ytp-ad-player-overlay, .ytp-ad-player-overlay-layout")
    );
    const isAd = Boolean(
      (player &&
        (player.classList.contains("ad-showing") || player.classList.contains("ad-interrupting"))) ||
        hasAdOverlay
    );
    if (isAd !== lastAdState) {
      lastAdState = isAd;
      post("AD_STATE", { isAdPlaying: isAd });
    }
  }

  function checkNavigation() {
    if (location.href !== lastHref) {
      lastHref = location.href;
      post("SPA_NAVIGATE", { url: location.href, title: document.title || "" });
    }
  }

  window.addEventListener("yt-navigate-finish", () => {
    setTimeout(() => {
      checkNavigation();
      checkAdState();
    }, 250);
  });

  // Watch player class toggles cleanly without heavy polling
  const classObserver = new MutationObserver(() => checkAdState());
  function attachPlayerObserver() {
    const player = document.querySelector("#movie_player, .html5-video-player");
    if (player) {
      classObserver.disconnect();
      classObserver.observe(player, { attributes: true, attributeFilter: ["class"] });
      checkAdState();
    }
  }

  attachPlayerObserver();
  setInterval(() => {
    attachPlayerObserver();
    checkNavigation();
    checkAdState();
  }, 500);
})();
