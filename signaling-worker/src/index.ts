import { DurableObject } from "cloudflare:workers";

export interface Env {
  WATCH_ROOMS: DurableObjectNamespace<WatchRoomDO>;
  TURN_KEY_ID?: string;
  TURN_KEY_API_TOKEN?: string;
  CUSTOM_TURN_URLS?: string;
  CUSTOM_TURN_USERNAME?: string;
  CUSTOM_TURN_CRED?: string;
}

interface PeerAttachment {
  peerId: string;
  name: string;
  isHost: boolean;
  joinedAt: number;
}

interface SignalingMessage {
  type: string;
  to?: string;
  [key: string]: unknown;
}

const MAX_PEERS_PER_ROOM = 2;
const ROOM_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours after empty, clear stored room secret
const TURN_TTL_SECONDS = 4 * 60 * 60; // 4 hours

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

interface IceServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
}

const DEFAULT_STUN_SERVERS: IceServerConfig[] = [
  { urls: ["stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"] },
];

const INVITE_PAGE_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="dark light" />
    <meta name="watchtogether-invite" content="1" />
    <title>Join Watch Party — WatchTogether</title>
    <style>
      :root { color-scheme: dark light; --bg: light-dark(#f4f5f8, #121317); --card: light-dark(#fff, #1b1d23); --border: light-dark(#dde1e9, #2d313b); --text: light-dark(#151821, #f3f4f6); --muted: light-dark(#5f6778, #9ca3af); --accent: #ef4444; --accent-hover: #dc2626; --ok: #10b981; }
      * { box-sizing: border-box; }
      body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--text); }
      .card { width: min(420px, 100%); background: var(--card); border: 1px solid var(--border); border-radius: 16px; padding: 28px; box-shadow: 0 24px 60px rgba(0,0,0,0.35); }
      .brand { display: flex; align-items: center; gap: 10px; font-weight: 700; font-size: 17px; margin-bottom: 18px; }
      .badge { width: 30px; height: 30px; border-radius: 9px; background: linear-gradient(135deg, #f43f5e, #ef4444); display: grid; place-items: center; color: #fff; font-size: 13px; }
      h1 { margin: 0 0 6px; font-size: 20px; }
      p { margin: 0 0 18px; color: var(--muted); font-size: 13.5px; line-height: 1.5; }
      .box { background: light-dark(#f1f3f7, #13151a); border: 1px solid var(--border); border-radius: 11px; padding: 12px 14px; margin-bottom: 16px; }
      .label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); margin-bottom: 4px; }
      .name { font-size: 15px; font-weight: 600; word-break: break-word; }
      .btn { width: 100%; border: 0; border-radius: 10px; padding: 12px 16px; font-size: 14px; font-weight: 600; cursor: pointer; display: inline-flex; justify-content: center; text-decoration: none; }
      .btn-primary { background: var(--accent); color: #fff; margin-bottom: 8px; }
      .btn-primary:hover { background: var(--accent-hover); }
      .btn-secondary { background: light-dark(#eceef3, #272a33); color: var(--text); border: 1px solid var(--border); margin-bottom: 8px; }
      .status { margin-top: 10px; font-size: 12.5px; color: var(--muted); text-align: center; }
      .status.ok { color: var(--ok); }
      .hidden { display: none; }
    </style>
  </head>
  <body data-watchtogether-invite="1">
    <main class="card">
      <div class="brand"><span class="badge">▶</span><span>WatchTogether</span></div>
      <h1>Join Watch Party</h1>
      <p>Click below to open the WatchTogether side panel and sync with your friend.</p>
      <div class="box">
        <div class="label">Room</div>
        <div class="name" id="room-name">Watch Party</div>
      </div>
      <button type="button" class="btn btn-primary" id="wwm-join-btn">Join in WatchTogether</button>
      <a class="btn btn-secondary hidden" id="open-video-link" href="#">Open Video First</a>
      <button type="button" class="btn btn-secondary" id="copy-code-btn">Copy Room Code</button>
      <div class="status" id="status"></div>
    </main>
    <script>
      (function () {
        const p = new URLSearchParams(location.search);
        const room = p.get("room") || "";
        const name = p.get("name") || "Watch Party";
        const videoUrl = p.get("video") || "";
        const secret = location.hash ? decodeURIComponent(location.hash.slice(1)) : "";
        const code = room && secret ? room + ":" + secret : "";
        const nameEl = document.getElementById("room-name");
        const statusEl = document.getElementById("status");
        const joinBtn = document.getElementById("wwm-join-btn");
        const copyBtn = document.getElementById("copy-code-btn");
        const openVideoEl = document.getElementById("open-video-link");

        if (!room || !secret) {
          nameEl.textContent = "Invalid invite link";
          joinBtn.disabled = true;
          copyBtn.disabled = true;
          return;
        }
        nameEl.textContent = name;
        document.body.dataset.wwmRoom = room;
        document.body.dataset.wwmSecret = secret;
        document.body.dataset.wwmName = name;
        document.body.dataset.wwmVideo = videoUrl;

        if (videoUrl && /^https?:\\/\\//i.test(videoUrl)) {
          openVideoEl.href = videoUrl;
          openVideoEl.classList.remove("hidden");
        }

        joinBtn.addEventListener("click", () => {
          window.dispatchEvent(new CustomEvent("watchtogether:join", {
            detail: { roomId: room, secret, roomName: name, videoUrl },
          }));
          setTimeout(() => {
            if (document.body.dataset.wwmHandled === "1") {
              statusEl.textContent = "Opening WatchTogether side panel…";
              statusEl.className = "status ok";
            } else {
              statusEl.textContent = "Extension not detected in this browser. Install WatchTogether or copy the room code.";
            }
          }, 300);
        });

        copyBtn.addEventListener("click", async () => {
          try {
            await navigator.clipboard.writeText(code);
            statusEl.textContent = "Room code copied!";
            statusEl.className = "status ok";
          } catch {
            statusEl.textContent = code;
          }
        });
      })();
    </script>
  </body>
</html>`;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...CORS_HEADERS,
    },
  });
}

function isValidRoomId(roomId: string): boolean {
  return /^[a-zA-Z0-9_-]{4,64}$/.test(roomId);
}

function isValidPeerId(peerId: string): boolean {
  return /^[a-zA-Z0-9_-]{4,64}$/.test(peerId);
}

async function sha256Hex(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function buildIceServers(env: Env): Promise<IceServerConfig[]> {
  // 1) Cloudflare Realtime TURN (1 TB/month free tier, short-lived server-minted creds)
  if (env.TURN_KEY_ID && env.TURN_KEY_API_TOKEN) {
    try {
      const endpoint = `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(
        env.TURN_KEY_ID
      )}/credentials/generate-ice-servers`;
      const resp = await fetch(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ttl: TURN_TTL_SECONDS }),
      });
      if (resp.ok) {
        const data = (await resp.json()) as {
          iceServers?: IceServerConfig | IceServerConfig[];
        };
        if (Array.isArray(data.iceServers) && data.iceServers.length > 0) {
          return data.iceServers;
        }
        if (data.iceServers && !Array.isArray(data.iceServers)) {
          return [data.iceServers];
        }
      }
    } catch {
      // Fall through to custom TURN or STUN-only fallback
    }
  }

  // 2) Optional custom TURN fallback (e.g., Metered Open Relay or self-hosted Coturn)
  const servers: IceServerConfig[] = [...DEFAULT_STUN_SERVERS];
  if (env.CUSTOM_TURN_URLS) {
    const urls = env.CUSTOM_TURN_URLS.split(",")
      .map((u) => u.trim())
      .filter(Boolean);
    if (urls.length > 0) {
      servers.push({
        urls,
        ...(env.CUSTOM_TURN_USERNAME ? { username: env.CUSTOM_TURN_USERNAME } : {}),
        ...(env.CUSTOM_TURN_CRED ? { credential: env.CUSTOM_TURN_CRED } : {}),
      });
    }
  }
  return servers;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);

    if (url.pathname === "/join" && request.method === "GET") {
      return new Response(INVITE_PAGE_HTML, {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }

    if (url.pathname === "/health") {
      return jsonResponse({
        ok: true,
        service: "watchtogether-signaling",
        turnConfigured: Boolean((env.TURN_KEY_ID && env.TURN_KEY_API_TOKEN) || env.CUSTOM_TURN_URLS),
      });
    }

    if (url.pathname === "/api/ice-servers" && request.method === "POST") {
      const roomId = url.searchParams.get("room") ?? "";
      const secret = url.searchParams.get("secret") ?? "";
      if (!isValidRoomId(roomId) || secret.length < 8) {
        return jsonResponse({ error: "Invalid room or secret" }, 400);
      }

      // Authorize against the room DO so arbitrary callers cannot mint TURN credentials
      const stub = env.WATCH_ROOMS.get(env.WATCH_ROOMS.idFromName(roomId));
      const checkResp = await stub.fetch(
        new Request(`https://room.internal/verify?secret=${encodeURIComponent(secret)}`)
      );
      if (!checkResp.ok) {
        return jsonResponse({ error: "Room secret mismatch" }, 403);
      }

      const iceServers = await buildIceServers(env);
      return jsonResponse({ iceServers, ttlSeconds: TURN_TTL_SECONDS });
    }

    if (url.pathname === "/ws") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response("Expected Upgrade: websocket", { status: 426 });
      }
      const roomId = url.searchParams.get("room") ?? "";
      if (!isValidRoomId(roomId)) {
        return new Response("Invalid room id", { status: 400 });
      }

      const stub = env.WATCH_ROOMS.get(env.WATCH_ROOMS.idFromName(roomId));
      return stub.fetch(request);
    }

    return jsonResponse({ error: "Not found" }, 404);
  },
} satisfies ExportedHandler<Env>;

export class WatchRoomDO extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS room_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        secret_hash TEXT NOT NULL,
        host_peer_id TEXT NOT NULL,
        room_name TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      )
    `);
  }

  private getMeta(): { secret_hash: string; host_peer_id: string; room_name: string } | null {
    const rows = this.sql
      .exec<{ secret_hash: string; host_peer_id: string; room_name: string }>(
        "SELECT secret_hash, host_peer_id, room_name FROM room_meta WHERE id = 1"
      )
      .toArray();
    return rows[0] ?? null;
  }

  private setMeta(secretHash: string, hostPeerId: string, roomName: string): void {
    this.sql.exec(
      `INSERT INTO room_meta (id, secret_hash, host_peer_id, room_name, created_at)
       VALUES (1, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         secret_hash = excluded.secret_hash,
         host_peer_id = excluded.host_peer_id,
         room_name = excluded.room_name`,
      secretHash,
      hostPeerId,
      roomName,
      Date.now()
    );
  }

  private getActiveSockets(): Array<{ ws: WebSocket; meta: PeerAttachment }> {
    const list: Array<{ ws: WebSocket; meta: PeerAttachment }> = [];
    for (const ws of this.ctx.getWebSockets()) {
      const meta = ws.deserializeAttachment() as PeerAttachment | null;
      if (meta) list.push({ ws, meta });
    }
    return list;
  }

  private sendJson(ws: WebSocket, payload: unknown): void {
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // Ignore closed sockets; close handler cleans them up
    }
  }

  private broadcastExcept(senderWs: WebSocket, payload: unknown): void {
    const serialized = JSON.stringify(payload);
    for (const { ws } of this.getActiveSockets()) {
      if (ws === senderWs) continue;
      try {
        ws.send(serialized);
      } catch {
        // Ignore stale socket
      }
    }
  }

  async alarm(): Promise<void> {
    if (this.getActiveSockets().length === 0) {
      this.sql.exec("DELETE FROM room_meta");
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // Internal secret verification endpoint for /api/ice-servers
    if (url.pathname === "/verify") {
      const secret = url.searchParams.get("secret") ?? "";
      if (secret.length < 8) return new Response("Forbidden", { status: 403 });
      const meta = this.getMeta();
      if (!meta) return new Response("Room not initialized", { status: 403 });
      const providedHash = await sha256Hex(secret);
      if (!timingSafeEqualHex(meta.secret_hash, providedHash)) {
        return new Response("Forbidden", { status: 403 });
      }
      return new Response("OK", { status: 200 });
    }

    const secret = url.searchParams.get("secret") ?? "";
    const peerId = url.searchParams.get("peer") ?? "";
    const name = (url.searchParams.get("name") ?? "Friend").slice(0, 48);
    const roomName = (url.searchParams.get("roomName") ?? "").slice(0, 80);

    if (secret.length < 8 || !isValidPeerId(peerId)) {
      return new Response("Missing or invalid secret/peer parameter", { status: 400 });
    }

    const providedHash = await sha256Hex(secret);
    let roomMeta = this.getMeta();

    if (!roomMeta) {
      this.setMeta(providedHash, peerId, roomName);
      roomMeta = { secret_hash: providedHash, host_peer_id: peerId, room_name: roomName };
    } else if (!timingSafeEqualHex(roomMeta.secret_hash, providedHash)) {
      return new Response("Invalid room secret", { status: 403 });
    }

    // Replace stale socket if same peerId reconnects
    const existing = this.getActiveSockets();
    for (const item of existing) {
      if (item.meta.peerId === peerId) {
        try {
          item.ws.close(4000, "Replaced by newer connection");
        } catch {
          // Ignore
        }
      }
    }

    const others = this.getActiveSockets().filter((item) => item.meta.peerId !== peerId);
    if (others.length >= MAX_PEERS_PER_ROOM) {
      return new Response("Room is full (max 2 people)", { status: 409 });
    }

    // Cancel pending room wipe while active
    await this.ctx.storage.deleteAlarm();

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    // If the original host left and re-enters, keep them host; if empty, promote joiner
    let isHost = roomMeta.host_peer_id === peerId;
    if (others.length === 0 && !isHost) {
      this.setMeta(roomMeta.secret_hash, peerId, roomName || roomMeta.room_name);
      isHost = true;
    }

    const attachment: PeerAttachment = {
      peerId,
      name,
      isHost,
      joinedAt: Date.now(),
    };

    // Hibernation API: do NOT call server.accept() separately
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(attachment);

    // Tell the connecting peer who is already here
    this.sendJson(server, {
      type: "welcome",
      self: attachment,
      roomName: roomMeta.room_name,
      peers: others.map((o) => o.meta),
    });

    // Notify existing peer
    this.broadcastExcept(server, {
      type: "peer-joined",
      peer: attachment,
    });

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") return;
    if (message.length > 128 * 1024) return; // Reject oversized frames

    const sender = ws.deserializeAttachment() as PeerAttachment | null;
    if (!sender) return;

    let data: SignalingMessage;
    try {
      data = JSON.parse(message) as SignalingMessage;
    } catch {
      return;
    }

    if (data.type === "ping") {
      this.sendJson(ws, { type: "pong", ts: data.ts ?? Date.now() });
      return;
    }

    if (data.type === "update-profile" && typeof data.name === "string") {
      const cleanName = data.name.trim().slice(0, 48) || sender.name;
      const updated: PeerAttachment = { ...sender, name: cleanName };
      ws.serializeAttachment(updated);
      this.broadcastExcept(ws, { type: "peer-updated", peer: updated });
      return;
    }

    // Relay WebRTC signaling payloads + fallback sync/clock payloads when DataChannel is not open yet
    const relayTypes = new Set([
      "sdp-offer",
      "sdp-answer",
      "ice-candidate",
      "polite-reset",
      "request-offer",
      "relay-sync",
      "relay-clock",
    ]);
    if (relayTypes.has(data.type)) {
      this.broadcastExcept(ws, {
        ...data,
        from: sender.peerId,
      });
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    const meta = ws.deserializeAttachment() as PeerAttachment | null;
    const remaining = this.getActiveSockets().filter((item) => item.ws !== ws);

    // If the same peerId already opened a replacement socket, skip peer-left churn
    const hasReplacement =
      Boolean(meta) && remaining.some((item) => item.meta.peerId === meta!.peerId);

    if (meta && !hasReplacement) {
      this.broadcastExcept(ws, {
        type: "peer-left",
        peerId: meta.peerId,
        name: meta.name,
      });
    }

    if (remaining.length === 0) {
      await this.ctx.storage.setAlarm(Date.now() + ROOM_TTL_MS);
    } else if (meta?.isHost && !hasReplacement) {
      // Promote remaining peer so the session keeps a valid clock master
      const nextHost = remaining[0];
      const currentMeta = this.getMeta();
      const promoted: PeerAttachment = { ...nextHost.meta, isHost: true };
      nextHost.ws.serializeAttachment(promoted);
      if (currentMeta) {
        this.setMeta(currentMeta.secret_hash, promoted.peerId, currentMeta.room_name);
      }
      this.sendJson(nextHost.ws, {
        type: "host-promoted",
        peerId: promoted.peerId,
      });
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws);
  }
}
