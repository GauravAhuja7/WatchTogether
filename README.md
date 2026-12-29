# WatchTogether (2-Person, \$0/mo)

A private two-person watch party Chrome extension (Manifest V3):

- **Works on any website:** YouTube (with ad-aware auto-resync), Netflix (DRM-safe `MAIN`-world seek adapter), Prime Video, Disney+, Hotstar, HLS/DASH players, cross-origin embedded `<iframe>` players (`all_frames: true`), and local files.
- **Floating Edge Button + Right-Side Panel:** Click the small edge tab on any webpage (or the extension toolbar icon, or `Alt+Shift+W`) to open Chrome's right-side panel.
- **High-Accuracy Sync Engine:** Cristian's Algorithm + NTP min-RTT monotonic clock alignment, W3C Timing Vector state, deadband (`< 80 ms`), pitch-preserving soft slewing (`80–1500 ms`), hard seek (`> 1500 ms`), smart auto-buffer pause/resume, and **One-Click `Sync Now` / `Pull Friend`**.
- **Built-in WebRTC Voice, Video & Chat:** Direct P2P via dual DataChannels (`sync-reliable` + `clock-fast`), Perfect Negotiation, automatic ICE restart, webcam bitrate capping (650 kbps default).
- **Audio Settings with Auto-Ducking:** Real-time Web Audio API Voice Activity Detection smoothly lowers movie volume while anyone speaks (default 30%), plus an independent Call Participants slider (0–150%).
- **Always-On-Top Mini Webcam Window:** Pop out (`⤢`) into a **Document Picture-in-Picture** window that stays visible even during fullscreen video.
- **Episode Follow:** Host navigating to the next episode brings the friend along (auto-follow same origin; one-click toast cross-origin).

---

## Folder Structure

- `extension/` — Chrome Extension (Manifest V3), load unpacked in Chrome
- `signaling-worker/` — \$0 Cloudflare Worker + SQLite Durable Object (WebSocket Hibernation signaling + short-lived TURN credential minting)
- `invite-page/` — 1-file static HTML invite page (host free on Cloudflare Pages or GitHub Pages)

---

## Quick Setup (100% Free)

### 1. Deploy the Signaling Server (\$0 Cloudflare Workers Free)

```bash
cd signaling-worker
npm install
npx wrangler login
npx wrangler deploy
```

Copy the deployed URL (e.g., `https://watchtogether-signaling.<your-subdomain>.workers.dev`).

*(For local testing before deploying, just run `npx wrangler dev` — the extension defaults to `http://localhost:8787`.)*

### 2. Optional TURN Relay (for strict mobile hotspots / symmetric NATs)

Direct P2P works ~70–80% of the time with zero TURN server (using free `stun.cloudflare.com:3478`). For 100% connectivity everywhere, pick either free option:

- **Option A — Cloudflare Realtime TURN (1,000 GB/month FREE):**
  In the Cloudflare Dashboard → *Realtime* → *TURN Server*, create a TURN key, then run:
  ```bash
  npx wrangler secret put TURN_KEY_ID
  npx wrangler secret put TURN_KEY_API_TOKEN
  ```
- **Option B — Metered Open Relay (20 GB/month FREE, no card):**
  ```bash
  npx wrangler secret put CUSTOM_TURN_URLS
  npx wrangler secret put CUSTOM_TURN_USERNAME
  npx wrangler secret put CUSTOM_TURN_CRED
  ```

### 3. Optional Static Invite Link Page (\$0)

Deploy `invite-page/index.html` to Cloudflare Pages or GitHub Pages so your Room Link is a clickable `https://...` URL (without it, the extension automatically shares a simple `room:secret` code you can paste into **Join Friend's Room**).

### 4. Load the Chrome Extension (Both You & Your Friend)

1. Open `chrome://extensions`
2. Enable **Developer mode** (top right)
3. Click **Load unpacked** and select `WatchTogether/extension`
4. Open the extension side panel → click the bottom **⚙ Settings** icon → enter your **Display Name**, **Signaling Server URL**, and (optional) **Static Invite Page URL** → **Save Settings**.

*(To watch local `.mp4`/`.mkv` files from disk, enable **Allow access to file URLs** on the extension card in `chrome://extensions`.)*

---

## Keyboard Shortcuts

- `Alt+Shift+W` — Open WatchTogether sidebar
- `Alt+Shift+S` — Force **Sync Now**
- `Alt+Shift+M` — Mute / unmute microphone

---

## Verification

Run syntax & sync-engine unit checks anytime:

```bash
node --check extension/background/service-worker.js
node --check extension/sidepanel/sidepanel.js
```
