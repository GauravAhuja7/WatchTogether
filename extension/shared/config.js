export const DEFAULT_CONFIG = {
  signalingUrl: "https://watchtogether-signaling.watchtogether-signaling-worker.workers.dev",
  inviteBaseUrl: "",
  displayName: "You",
  videoDuckVolume: 0.3,
  autoDuckEnabled: true,
  callVolume: 1.0,
  videoMaxBitrateKbps: 650,
  episodeFollow: false,
  showFloatingLauncher: true,
};

export const FALLBACK_ICE_SERVERS = [
  {
    urls: [
      "stun:stun.cloudflare.com:3478",
      "stun:stun.l.google.com:19302",
      "stun:stun1.l.google.com:19302",
    ],
  },
];

export function randomToken(length = 24) {
  const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-";
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += alphabet[bytes[i] % alphabet.length];
  }
  return out;
}

export function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, "0");
  if (h > 0) {
    return `${h}:${String(m).padStart(2, "0")}:${ss}`;
  }
  return `${m}:${ss}`;
}

export function normalizeBaseUrl(rawUrl) {
  const trimmed = String(rawUrl || "").trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  return trimmed;
}

export function toWebSocketUrl(httpBaseUrl) {
  const clean = normalizeBaseUrl(httpBaseUrl);
  if (clean.startsWith("https://")) return "wss://" + clean.slice("https://".length);
  if (clean.startsWith("http://")) return "ws://" + clean.slice("http://".length);
  if (clean.startsWith("wss://") || clean.startsWith("ws://")) return clean;
  return `wss://${clean}`;
}
