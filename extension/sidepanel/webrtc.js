// WebRTC Peer-to-Peer manager for 2-person WatchTogether rooms.
// Implements:
// - Cloudflare Durable Object WebSocket signaling with reconnect
// - Perfect Negotiation pattern (zero offer collision deadlocks)
// - Dual DataChannels: 'sync-reliable' (ordered) & 'clock-fast' (unreliable/low-latency)
// - Dynamic ICE server fetching (/api/ice-servers) with STUN fallback
// - Outbound webcam bitrate capping + automatic ICE restart + device hot-swap

import { FALLBACK_ICE_SERVERS, normalizeBaseUrl, toWebSocketUrl } from "../shared/config.js";

export class WatchPeerClient {
  constructor(callbacks = {}) {
    this.cb = callbacks;
    this.signalingUrl = "";
    this.roomId = "";
    this.secret = "";
    this.roomName = "";
    this.peerId = "";
    this.displayName = "You";
    this.isHost = false;
    this.videoMaxBitrateKbps = 650;

    this.ws = null;
    this.wsPingTimer = null;
    this.wsReconnectTimer = null;
    this.closedIntentionally = false;
    this.reconnectAttempts = 0;

    this.pc = null;
    this.iceServers = FALLBACK_ICE_SERVERS;
    this.makingOffer = false;
    this.ignoreOffer = false;
    this.isSettingRemoteAnswerPending = false;
    this.disconnectTimer = null;

    this.syncChannel = null;
    this.clockChannel = null;
    this.localStream = null;
    this.remoteStream = new MediaStream();
    this.remotePeer = null;

    this.audioSender = null;
    this.videoSender = null;
    this.micEnabled = true;
    this.camEnabled = true;
  }

  get polite() {
    // Non-host peer yields during simultaneous offer glare
    return !this.isHost;
  }

  async connect({ signalingUrl, roomId, secret, roomName, peerId, displayName, videoMaxBitrateKbps }) {
    this.closedIntentionally = false;
    this.signalingUrl = normalizeBaseUrl(signalingUrl);
    this.roomId = roomId;
    this.secret = secret;
    this.roomName = roomName || "";
    this.peerId = peerId;
    this.displayName = displayName || "You";
    this.videoMaxBitrateKbps = videoMaxBitrateKbps || 650;

    await this.openWebSocket();
  }

  async fetchIceServers() {
    try {
      const endpoint = `${this.signalingUrl}/api/ice-servers?room=${encodeURIComponent(
        this.roomId
      )}&secret=${encodeURIComponent(this.secret)}`;
      const resp = await fetch(endpoint, { method: "POST" });
      if (resp.ok) {
        const data = await resp.json();
        if (Array.isArray(data.iceServers) && data.iceServers.length > 0) {
          this.iceServers = data.iceServers;
          return;
        }
      }
    } catch {
      // Fall back to public STUN if worker unreachable or offline
    }
    this.iceServers = FALLBACK_ICE_SERVERS;
  }

  async openWebSocket() {
    if (this.closedIntentionally) return;
    if (this.ws) {
      try { this.ws.close(); } catch {}
    }

    const wsBase = toWebSocketUrl(this.signalingUrl);
    const wsUrl =
      `${wsBase}/ws?room=${encodeURIComponent(this.roomId)}` +
      `&secret=${encodeURIComponent(this.secret)}` +
      `&peer=${encodeURIComponent(this.peerId)}` +
      `&name=${encodeURIComponent(this.displayName)}` +
      `&roomName=${encodeURIComponent(this.roomName)}`;

    this.cb.onStatus?.("connecting-signal");
    const ws = new WebSocket(wsUrl);
    this.ws = ws;

    ws.addEventListener("open", () => {
      this.reconnectAttempts = 0;
      clearInterval(this.wsPingTimer);
      this.wsPingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "ping", ts: Date.now() }));
        }
      }, 25_000);
    });

    ws.addEventListener("message", async (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      await this.handleSignalingMessage(msg);
    });

    ws.addEventListener("close", (event) => {
      clearInterval(this.wsPingTimer);
      if (this.closedIntentionally) return;
      if (event.code === 4000) return; // Replaced by newer socket

      const delay = Math.min(8000, 1000 * Math.pow(1.5, this.reconnectAttempts++));
      this.cb.onStatus?.("signal-reconnecting");
      clearTimeout(this.wsReconnectTimer);
      this.wsReconnectTimer = setTimeout(() => this.openWebSocket(), delay);
    });

    ws.addEventListener("error", () => {
      this.cb.onError?.("Could not reach signaling server. Check the server URL in Settings.");
    });
  }

  sendSignal(payload) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  async handleSignalingMessage(msg) {
    switch (msg.type) {
      case "welcome": {
        this.isHost = Boolean(msg.self?.isHost);
        if (msg.roomName) this.roomName = msg.roomName;
        this.cb.onWelcome?.({
          isHost: this.isHost,
          roomName: this.roomName,
          peers: msg.peers || [],
        });
        await this.fetchIceServers();
        if (Array.isArray(msg.peers) && msg.peers.length > 0) {
          this.remotePeer = msg.peers[0];
          this.cb.onPeerJoined?.(this.remotePeer);
          await this.ensurePeerConnection(true);
        } else {
          this.cb.onStatus?.("waiting-peer");
        }
        break;
      }

      case "peer-joined": {
        this.remotePeer = msg.peer;
        this.cb.onPeerJoined?.(msg.peer);
        await this.fetchIceServers();
        await this.ensurePeerConnection(this.isHost);
        break;
      }

      case "peer-updated": {
        if (this.remotePeer && msg.peer?.peerId === this.remotePeer.peerId) {
          this.remotePeer = msg.peer;
          this.cb.onPeerUpdated?.(msg.peer);
        }
        break;
      }

      case "peer-left": {
        if (this.remotePeer && msg.peerId === this.remotePeer.peerId) {
          this.remotePeer = null;
          this.closePeerConnection();
          this.cb.onPeerLeft?.(msg);
          this.cb.onStatus?.("waiting-peer");
        }
        break;
      }

      case "host-promoted": {
        this.isHost = true;
        this.cb.onHostPromoted?.();
        break;
      }

      case "sdp-offer":
      case "sdp-answer": {
        if (!this.pc) await this.ensurePeerConnection(false);
        const description = msg.description;
        if (!description) return;
        try {
          const readyForOffer =
            !this.makingOffer &&
            (this.pc.signalingState === "stable" || this.isSettingRemoteAnswerPending);
          const offerCollision = description.type === "offer" && !readyForOffer;
          this.ignoreOffer = !this.polite && offerCollision;
          if (this.ignoreOffer) return;

          this.isSettingRemoteAnswerPending = description.type === "answer";
          await this.pc.setRemoteDescription(description);
          this.isSettingRemoteAnswerPending = false;

          if (description.type === "offer") {
            await this.pc.setLocalDescription();
            this.sendSignal({
              type: "sdp-answer",
              description: this.pc.localDescription,
            });
          }
        } catch (err) {
          console.warn("[WWM WebRTC] SDP error:", err);
        }
        break;
      }

      case "ice-candidate": {
        if (!this.pc || !msg.candidate) return;
        try {
          await this.pc.addIceCandidate(msg.candidate);
        } catch (err) {
          if (!this.ignoreOffer) {
            console.warn("[WWM WebRTC] ICE candidate error:", err);
          }
        }
        break;
      }

      case "relay-sync": {
        if (msg.payload) this.cb.onSyncMessage?.(msg.payload);
        break;
      }

      case "relay-clock": {
        if (msg.payload) this.cb.onClockMessage?.(msg.payload);
        break;
      }

      case "pong":
      default:
        break;
    }
  }

  async ensurePeerConnection(createDataChannels = false) {
    if (this.pc) {
      if (createDataChannels && !this.syncChannel && this.isHost) {
        this.setupOutgoingDataChannels();
      }
      return this.pc;
    }

    const pc = new RTCPeerConnection({
      iceServers: this.iceServers,
      bundlePolicy: "max-bundle",
      iceCandidatePoolSize: 4,
    });
    this.pc = pc;
    this.remoteStream = new MediaStream();

    pc.addEventListener("icecandidate", ({ candidate }) => {
      if (candidate) {
        this.sendSignal({ type: "ice-candidate", candidate });
      }
    });

    pc.addEventListener("negotiationneeded", async () => {
      if (!this.pc || !this.remotePeer) return;
      try {
        this.makingOffer = true;
        await this.pc.setLocalDescription();
        this.sendSignal({
          type: "sdp-offer",
          description: this.pc.localDescription,
        });
      } catch (err) {
        console.warn("[WWM WebRTC] negotiation error:", err);
      } finally {
        this.makingOffer = false;
      }
    });

    pc.addEventListener("track", (event) => {
      this.remoteStream.addTrack(event.track);
      this.cb.onRemoteStream?.(this.remoteStream);
    });

    pc.addEventListener("datachannel", (event) => {
      this.bindDataChannel(event.channel);
    });

    pc.addEventListener("iceconnectionstatechange", () => {
      const state = pc.iceConnectionState;
      clearTimeout(this.disconnectTimer);
      if (state === "connected" || state === "completed") {
        this.cb.onStatus?.("connected");
      } else if (state === "disconnected") {
        this.disconnectTimer = setTimeout(() => {
          if (this.pc && this.pc.iceConnectionState === "disconnected") {
            this.pc.restartIce();
          }
        }, 4000);
      } else if (state === "failed") {
        this.cb.onStatus?.("reconnecting");
        try { pc.restartIce(); } catch {}
      }
    });

    pc.addEventListener("connectionstatechange", () => {
      this.cb.onConnectionState?.(pc.connectionState);
    });

    // Attach existing local tracks if already captured
    if (this.localStream) {
      this.attachLocalTracksToPc();
    }

    if (createDataChannels || this.isHost) {
      this.setupOutgoingDataChannels();
    }

    return pc;
  }

  setupOutgoingDataChannels() {
    if (!this.pc || this.syncChannel) return;
    const syncDc = this.pc.createDataChannel("sync-reliable", { ordered: true });
    const clockDc = this.pc.createDataChannel("clock-fast", {
      ordered: false,
      maxRetransmits: 0,
    });
    this.bindDataChannel(syncDc);
    this.bindDataChannel(clockDc);
  }

  bindDataChannel(channel) {
    if (channel.label === "sync-reliable") {
      this.syncChannel = channel;
    } else if (channel.label === "clock-fast") {
      this.clockChannel = channel;
    }

    channel.addEventListener("open", () => {
      this.cb.onChannelOpen?.(channel.label);
    });

    channel.addEventListener("message", (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (channel.label === "clock-fast") {
          this.cb.onClockMessage?.(msg);
        } else {
          this.cb.onSyncMessage?.(msg);
        }
      } catch {
        // Ignore malformed packets
      }
    });
  }

  sendSync(payload) {
    if (this.syncChannel && this.syncChannel.readyState === "open") {
      this.syncChannel.send(JSON.stringify(payload));
      return true;
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.sendSignal({ type: "relay-sync", payload });
      return true;
    }
    return false;
  }

  sendClock(payload) {
    if (this.clockChannel && this.clockChannel.readyState === "open") {
      this.clockChannel.send(JSON.stringify(payload));
      return true;
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.sendSignal({ type: "relay-clock", payload });
      return true;
    }
    return false;
  }

  attachLocalTracksToPc() {
    if (!this.pc || !this.localStream) return;
    for (const track of this.localStream.getTracks()) {
      if (track.kind === "audio") {
        if (this.audioSender) {
          this.audioSender.replaceTrack(track).catch(() => {});
        } else {
          this.audioSender = this.pc.addTrack(track, this.localStream);
        }
      } else if (track.kind === "video") {
        if (this.videoSender) {
          this.videoSender.replaceTrack(track).catch(() => {});
        } else {
          this.videoSender = this.pc.addTrack(track, this.localStream);
        }
        this.applyVideoBitrateCap();
      }
    }
  }

  async applyVideoBitrateCap() {
    if (!this.videoSender) return;
    try {
      const params = this.videoSender.getParameters();
      if (!params.encodings || params.encodings.length === 0) {
        params.encodings = [{}];
      }
      params.encodings[0].maxBitrate = Math.max(150, this.videoMaxBitrateKbps) * 1000;
      params.encodings[0].maxFramerate = 24;
      await this.videoSender.setParameters(params);
    } catch {
      // Browser may not allow dynamic modification yet
    }
  }

  setVideoMaxBitrate(kbps) {
    this.videoMaxBitrateKbps = kbps;
    this.applyVideoBitrateCap();
  }

  async acquireMedia({ audioDeviceId, videoDeviceId, wantVideo = true } = {}) {
    const audioConstraints = {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      ...(audioDeviceId ? { deviceId: { exact: audioDeviceId } } : {}),
    };
    const videoConstraints = wantVideo
      ? {
          width: { ideal: 640, max: 1280 },
          height: { ideal: 360, max: 720 },
          frameRate: { ideal: 24, max: 30 },
          ...(videoDeviceId ? { deviceId: { exact: videoDeviceId } } : {}),
        }
      : false;

    let stream = null;
    let lastError = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: audioConstraints,
        video: videoConstraints,
      });
    } catch (err) {
      lastError = err;
      // Graceful fallback: try audio-only if camera missing or busy
      if (wantVideo) {
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            audio: audioConstraints,
            video: false,
          });
          lastError = null;
        } catch (err2) {
          lastError = err2;
          stream = null;
        }
      }
    }

    if (!stream) {
      this.cb.onMediaError?.(lastError?.name || "PermissionError");
      return null;
    }

    if (this.localStream) {
      for (const t of this.localStream.getTracks()) t.stop();
    }
    this.localStream = stream;
    for (const t of stream.getAudioTracks()) t.enabled = this.micEnabled;
    for (const t of stream.getVideoTracks()) t.enabled = this.camEnabled;
    this.attachLocalTracksToPc();
    this.cb.onLocalStream?.(stream);
    return stream;
  }

  async switchAudioDevice(deviceId) {
    const newStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: { exact: deviceId },
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    const newTrack = newStream.getAudioTracks()[0];
    if (!newTrack) return;
    newTrack.enabled = this.micEnabled;
    if (this.localStream) {
      for (const old of this.localStream.getAudioTracks()) {
        this.localStream.removeTrack(old);
        old.stop();
      }
      this.localStream.addTrack(newTrack);
    } else {
      this.localStream = new MediaStream([newTrack]);
    }
    if (this.audioSender) {
      await this.audioSender.replaceTrack(newTrack);
    } else if (this.pc) {
      this.audioSender = this.pc.addTrack(newTrack, this.localStream);
    }
    this.cb.onLocalStream?.(this.localStream);
  }

  async switchVideoDevice(deviceId) {
    const newStream = await navigator.mediaDevices.getUserMedia({
      video: {
        deviceId: { exact: deviceId },
        width: { ideal: 640, max: 1280 },
        height: { ideal: 360, max: 720 },
        frameRate: { ideal: 24, max: 30 },
      },
    });
    const newTrack = newStream.getVideoTracks()[0];
    if (!newTrack) return;
    newTrack.enabled = this.camEnabled;
    if (this.localStream) {
      for (const old of this.localStream.getVideoTracks()) {
        this.localStream.removeTrack(old);
        old.stop();
      }
      this.localStream.addTrack(newTrack);
    } else {
      this.localStream = new MediaStream([newTrack]);
    }
    if (this.videoSender) {
      await this.videoSender.replaceTrack(newTrack);
      this.applyVideoBitrateCap();
    } else if (this.pc) {
      this.videoSender = this.pc.addTrack(newTrack, this.localStream);
      this.applyVideoBitrateCap();
    }
    this.cb.onLocalStream?.(this.localStream);
  }

  setMicEnabled(enabled) {
    this.micEnabled = Boolean(enabled);
    if (this.localStream) {
      for (const t of this.localStream.getAudioTracks()) t.enabled = this.micEnabled;
    }
  }

  setCamEnabled(enabled) {
    this.camEnabled = Boolean(enabled);
    if (this.localStream) {
      for (const t of this.localStream.getVideoTracks()) t.enabled = this.camEnabled;
    }
  }

  updateDisplayName(name) {
    this.displayName = name;
    this.sendSignal({ type: "update-profile", name });
  }

  closePeerConnection() {
    clearTimeout(this.disconnectTimer);
    if (this.syncChannel) {
      try { this.syncChannel.close(); } catch {}
      this.syncChannel = null;
    }
    if (this.clockChannel) {
      try { this.clockChannel.close(); } catch {}
      this.clockChannel = null;
    }
    if (this.pc) {
      try { this.pc.close(); } catch {}
      this.pc = null;
    }
    this.audioSender = null;
    this.videoSender = null;
    this.remoteStream = new MediaStream();
  }

  disconnect() {
    this.closedIntentionally = true;
    clearInterval(this.wsPingTimer);
    clearTimeout(this.wsReconnectTimer);
    this.closePeerConnection();
    if (this.ws) {
      try { this.ws.close(1000, "User left room"); } catch {}
      this.ws = null;
    }
    if (this.localStream) {
      for (const t of this.localStream.getTracks()) t.stop();
      this.localStream = null;
    }
    this.remotePeer = null;
  }
}
