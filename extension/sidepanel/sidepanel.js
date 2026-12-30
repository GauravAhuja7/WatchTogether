// Main WatchTogether UI Controller.
// Supports independent per-participant Picture-in-Picture windows ('self' & 'friend'),
// full sidebar minimize (>), Fullscreen, Cinema Mode, Ad-Pause Sync, and Auto-Ducking.

import {
  DEFAULT_CONFIG,
  formatTime,
  normalizeBaseUrl,
  randomToken,
} from "../shared/config.js";
import { WatchSyncEngine } from "./sync-engine.js";
import { AudioDuckingManager } from "./audio-ducking.js";
import { WatchPeerClient } from "./webrtc.js";

const $ = (id) => document.getElementById(id);
const isOverlayMode = new URLSearchParams(location.search).get("mode") === "overlay";
const UI_CHANNEL = "WWM_OVERLAY_UI";

const els = {
  viewLobby: $("view-lobby"),
  viewRoom: $("view-room"),
  btnAttachTab: $("btn-attach-tab"),
  btnMinimize: $("btn-minimize"),
  btnFullscreen: $("btn-fullscreen"),
  btnCinema: $("btn-cinema"),

  mediaPermissionBanner: $("media-permission-banner"),
  btnEnableMedia: $("btn-enable-media"),
  roomScroll: $("room-scroll"),
  remoteVideo: $("remote-video"),
  localVideo: $("local-video"),

  inputRoomName: $("input-room-name"),
  inputDisplayName: $("input-display-name"),
  chkEpisodeFollowLobby: $("chk-episode-follow-lobby"),
  btnCreateRoom: $("btn-create-room"),
  inputJoinCode: $("input-join-code"),
  btnJoinRoom: $("btn-join-room"),
  lobbyHint: $("lobby-hint"),

  tabWatch: $("tab-watch"),
  tabChat: $("tab-chat"),
  panelWatch: $("panel-watch"),
  panelChat: $("panel-chat"),
  chatUnread: $("chat-unread"),

  outputRoomLink: $("output-room-link"),
  connBadge: $("conn-badge"),
  btnCopyLink: $("btn-copy-link"),
  btnShareTab: $("btn-share-tab"),
  btnSyncNow: $("btn-sync-now"),
  chkEpisodeFollowRoom: $("chk-episode-follow-room"),
  participantsHeading: $("participants-heading"),
  driftPill: $("drift-pill"),
  participantsList: $("participants-list"),
  emojiBar: $("emoji-bar"),

  incomingLinkCard: $("incoming-link-card"),
  incomingLinkTitle: $("incoming-link-title"),
  btnOpenIncoming: $("btn-open-incoming"),
  btnDismissIncoming: $("btn-dismiss-incoming"),

  chatMessages: $("chat-messages"),
  chatForm: $("chat-form"),
  chatInput: $("chat-input"),

  btnToggleMic: $("btn-toggle-mic"),
  selectMic: $("select-mic"),
  btnToggleCam: $("btn-toggle-cam"),
  selectCam: $("select-cam"),
  btnAudioSettings: $("btn-audio-settings"),
  btnLeaveRoom: $("btn-leave-room"),

  footerAvatar: $("footer-avatar"),
  profileChip: $("profile-chip"),
  btnEditName: $("btn-edit-name"),
  formInlineName: $("form-inline-name"),
  inputInlineName: $("input-inline-name"),
  btnOpenSettings: $("btn-open-settings"),
  btnToggleTheme: $("btn-toggle-theme"),

  dialogAudio: $("dialog-audio"),
  btnCloseAudio: $("btn-close-audio"),
  sliderDuckVolume: $("slider-duck-volume"),
  valDuckVolume: $("val-duck-volume"),
  chkAutoDuck: $("chk-auto-duck"),
  sliderCallVolume: $("slider-call-volume"),
  valCallVolume: $("val-call-volume"),

  dialogSettings: $("dialog-settings"),
  btnCloseSettings: $("btn-close-settings"),
  formSettings: $("form-settings"),
  setDisplayName: $("set-display-name"),
  setSignalingUrl: $("set-signaling-url"),
  setInviteUrl: $("set-invite-url"),
  setBitrate: $("set-bitrate"),
  setShowLauncher: $("set-show-launcher"),
};

// Runtime state
let settings = { ...DEFAULT_CONFIG };
let inRoom = false;
let activeTabInfo = { tabId: null, url: "", title: "" };
let localVideoState = {
  currentTime: 0,
  duration: 0,
  paused: true,
  buffering: false,
  adPlaying: false,
  videoScore: 0,
  url: "",
  title: "",
};
let remoteState = {
  peerId: null,
  name: "Friend",
  isHost: false,
  currentTime: 0,
  paused: true,
  buffering: false,
  adPlaying: false,
  micOn: true,
  camOn: true,
};
let pipOpen = { self: false, friend: false };
let speakingState = { local: false, remote: false };
let unreadChat = 0;
let activeTabName = "watch";
let clockSyncTimer = null;
let driftEvalTimer = null;
let localPeerId = randomToken(16);
let myWindowId = null;
let myTabId = null;
let pendingIncomingUrl = "";
let lastBroadcastNavUrl = "";
let preAdSnapshot = { time: 0, wasPaused: false };
let lastHeartbeatRecvAt = 0;
let suppressHeartbeatUntil = 0;
let driftSyncCooldownUntil = 0;
let stateMismatchTicks = 0;
let syncCmdInFlight = false;

function remoteName() {
  return !remoteState.name || remoteState.name === "You" ? "Friend" : remoteState.name;
}

function postToHost(type, extra = {}) {
  if (!isOverlayMode || window.parent === window) return;
  window.parent.postMessage({ channel: UI_CHANNEL, type, ...extra }, "*");
}

// Direct pull endpoint for sibling pip-card.html frames
window.__wwmGetCardData = (who) => {
  const isSelf = who === "self";
  return {
    stream: isSelf ? peerClient.localStream : peerClient.remoteStream,
    meta: isSelf
      ? {
          name: settings.displayName || "You",
          micOn: peerClient.micEnabled,
          timeText: formatTime(localVideoState.currentTime),
          speaking: speakingState.local,
          camOn: peerClient.camEnabled,
        }
      : {
          name: remoteName(),
          micOn: remoteState.micOn,
          timeText: formatTime(remoteState.currentTime),
          speaking: speakingState.remote,
          camOn: remoteState.camOn,
        },
  };
};

// Push MediaStream & metadata directly to an open pip-card.html sibling frame (0ms zero-copy)
function syncPipCard(who) {
  if (!isOverlayMode || window.parent === window) return;
  const isSelf = who === "self";
  const stream = isSelf ? peerClient.localStream : peerClient.remoteStream;
  const meta = isSelf
    ? {
        name: settings.displayName || "You",
        micOn: peerClient.micEnabled,
        timeText: formatTime(localVideoState.currentTime),
        speaking: speakingState.local,
        camOn: peerClient.camEnabled,
      }
    : {
        name: remoteName(),
        micOn: remoteState.micOn,
        timeText: formatTime(remoteState.currentTime),
        speaking: speakingState.remote,
        camOn: remoteState.camOn,
      };

  try {
    const frames = window.parent.frames;
    for (let i = 0; i < frames.length; i++) {
      const f = frames[i];
      if (f === window) continue;
      try {
        if (f.location.href.includes(`pip-card.html?who=${who}`)) {
          if (typeof f.__wwmSetStream === "function") f.__wwmSetStream(stream || null);
          if (typeof f.__wwmUpdateMeta === "function") f.__wwmUpdateMeta(meta);
        }
      } catch {
        // Cross-origin frame on host page; ignore
      }
    }
  } catch {
    // Ignore frame scan errors
  }
}

function setPipState(who, open) {
  pipOpen[who] = Boolean(open);
  postToHost("UI_SET_PIP", { who, open: pipOpen[who] });
  if (pipOpen[who]) {
    setTimeout(() => syncPipCard(who), 60);
  }
  renderParticipants();
}

function togglePip(who) {
  if (!isOverlayMode) {
    // Native sidePanel fallback: use browser video PiP for friend or local video
    const targetVid = who === "self" ? els.localVideo : els.remoteVideo;
    if (targetVid?.srcObject && targetVid.readyState >= 1) {
      targetVid.requestPictureInPicture().catch(() => {});
    }
    return;
  }
  setPipState(who, !pipOpen[who]);
}

// Theme initialization
function initTheme() {
  const saved = localStorage.getItem("wwm-color-scheme");
  const meta = document.querySelector('meta[name="color-scheme"]');
  meta.content = saved === "dark" || saved === "light" ? saved : "dark";
  window.addEventListener("storage", (e) => {
    if (e.key === "wwm-color-scheme") {
      meta.content = e.newValue === "dark" || e.newValue === "light" ? e.newValue : "light dark";
    }
  });
}

function toggleTheme() {
  const meta = document.querySelector('meta[name="color-scheme"]');
  const osDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
  const renderedDark =
    meta.content === "dark" || (meta.content === "light dark" && osDark);
  const target = renderedDark ? "light" : "dark";
  if ((target === "dark") === osDark) {
    localStorage.removeItem("wwm-color-scheme");
    meta.content = "light dark";
  } else {
    localStorage.setItem("wwm-color-scheme", target);
    meta.content = target;
  }
}

const syncEngine = new WatchSyncEngine({
  isMaster: false,
  localPeerId,
});

const audioDucking = new AudioDuckingManager({
  autoDuckEnabled: settings.autoDuckEnabled,
  duckVolume: settings.videoDuckVolume,
  callVolume: settings.callVolume,
  onDuckFactorChange: (factor) => {
    sendToVideo({ action: "set_ducking", factor });
  },
  onSpeakingChange: (state) => {
    speakingState = state;
    renderParticipants();
    if (pipOpen.self) syncPipCard("self");
    if (pipOpen.friend) syncPipCard("friend");
  },
});

const peerClient = new WatchPeerClient({
  onStatus: (status) => handleConnectionStatus(status),
  onError: (msg) => {
    if (!inRoom) setLobbyHint(msg, true);
    else appendSystemChat(msg);
  },
  onWelcome: ({ isHost, roomName, peers }) => {
    syncEngine.setMaster(isHost);
    if (roomName) {
      els.outputRoomLink.value = buildInviteDisplay(
        peerClient.roomId,
        peerClient.secret,
        roomName,
        activeTabInfo.url
      );
    }
    renderParticipants();
    updateConnBadge(isHost ? "Waiting…" : "Connecting…", "");
    if (Array.isArray(peers) && peers.length > 0 && !isHost) {
      peerClient.sendSync({ type: "REQUEST_LIVE_STATE", force: true });
      startDriftEvalLoop();
    }
  },
  onPeerJoined: (peer) => {
    remoteState.peerId = peer.peerId;
    remoteState.name = peer.name || "Friend";
    remoteState.isHost = Boolean(peer.isHost);
    appendSystemChat(`${remoteName()} joined the party`);
    renderParticipants();
    if (peerClient.isHost && localVideoState.videoScore > 0) {
      const vector = syncEngine.createLocalVector(
        localVideoState.buffering
          ? "buffering"
          : localVideoState.paused
          ? "paused"
          : "playing",
        localVideoState.currentTime
      );
      peerClient.sendSync({
        type: "TIMING_STATE",
        vector: { ...vector, forceSeek: true },
        senderIsMaster: true,
      });
    }
    startDriftEvalLoop();
  },
  onPeerUpdated: (peer) => {
    remoteState.name = peer.name || "Friend";
    renderParticipants();
    if (pipOpen.friend) syncPipCard("friend");
  },
  onPeerLeft: (peer) => {
    const leftName = !peer.name || peer.name === "You" ? "Friend" : peer.name;
    appendSystemChat(`${leftName} left the party`);
    remoteState.peerId = null;
    remoteState.adPlaying = false;
    els.remoteVideo.srcObject = null;
    audioDucking.detachRemote();
    if (pipOpen.friend) setPipState("friend", false);
    renderParticipants();
    updateConnBadge("Waiting…", "");
  },
  onHostPromoted: () => {
    syncEngine.setMaster(true);
    remoteState.isHost = false;
    appendSystemChat("You are now the host.");
    renderParticipants();
  },
  onLocalStream: (stream) => {
    els.mediaPermissionBanner.classList.add("hidden");
    els.localVideo.srcObject = stream;
    audioDucking.attachLocalStream(stream);
    // Automatically show your own PiP window when live camera starts (can be toggled off anytime)
    if (
      stream.getVideoTracks().some((t) => t.readyState === "live") &&
      !pipOpen.self &&
      isOverlayMode
    ) {
      setPipState("self", true);
    } else if (pipOpen.self) {
      syncPipCard("self");
    }
    renderParticipants();
    refreshDeviceLists();
  },
  onMediaError: (errName) => {
    const label = els.mediaPermissionBanner.querySelector("span");
    if (label) {
      label.textContent =
        errName === "NotFoundError"
          ? "No camera/mic found"
          : errName === "NotReadableError"
          ? "Camera busy in another app"
          : "Camera/mic permission needed";
    }
    els.mediaPermissionBanner.classList.remove("hidden");
  },
  onRemoteStream: (stream) => {
    els.remoteVideo.srcObject = stream;
    audioDucking.attachRemoteStream(stream);
    if (stream.getVideoTracks().length > 0 && !pipOpen.friend && isOverlayMode) {
      setPipState("friend", true);
    } else {
      if (pipOpen.friend) syncPipCard("friend");
      renderParticipants();
    }
  },
  onChannelOpen: (label) => {
    if (label === "clock-fast") {
      startClockSyncLoop();
      if (!peerClient.isHost) runClockProbeBurst();
    }
    if (label === "sync-reliable") {
      updateConnBadge("Connected", "ok");
      peerClient.sendSync({
        type: "HELLO",
        name: settings.displayName,
        micOn: peerClient.micEnabled,
        camOn: peerClient.camEnabled,
      });
      if (peerClient.isHost) {
        const vector = syncEngine.createLocalVector(
          localVideoState.buffering
            ? "buffering"
            : localVideoState.paused
            ? "paused"
            : "playing",
          localVideoState.currentTime
        );
        peerClient.sendSync({ type: "TIMING_STATE", vector, senderIsMaster: true });
      } else {
        peerClient.sendSync({ type: "REQUEST_LIVE_STATE" });
      }
      startDriftEvalLoop();
    }
  },
  onClockMessage: (msg) => handleClockMessage(msg),
  onSyncMessage: (msg) => handleSyncMessage(msg),
});

function setLobbyHint(text, isError = false) {
  els.lobbyHint.textContent = text || "";
  els.lobbyHint.classList.toggle("error", Boolean(isError));
}

function updateConnBadge(text, mode = "") {
  els.connBadge.textContent = text;
  els.connBadge.className = `conn-badge ${mode}`;
}

async function sendToVideo(cmd) {
  const res = await chrome.runtime
    .sendMessage({
      type: "SP_SEND_TO_VIDEO",
      windowId: myWindowId,
      tabId: myTabId,
      payload: { type: "WWM_SYNC_CMD", cmd },
    })
    .catch(() => null);
  const snap = res?.result?.state;
  if (snap && typeof snap.currentTime === "number") {
    localVideoState = { ...localVideoState, ...snap };
    lastHeartbeatRecvAt = Date.now();
    if (cmd.action === "play" || cmd.action === "pause" || cmd.action === "seek") {
      suppressHeartbeatUntil = Date.now() + 450;
    }
    if (inRoom) renderParticipants();
  }
  return res;
}

async function toastOnTab(text, actionLabel = "", actionUrl = "") {
  await chrome.runtime
    .sendMessage({
      type: "SP_SEND_TO_TOP_FRAME",
      windowId: myWindowId,
      tabId: myTabId,
      payload: { type: "WWM_SHOW_TOAST", text, actionLabel, actionUrl },
    })
    .catch(() => {});
}

async function emojiOnTab(emoji) {
  await chrome.runtime
    .sendMessage({
      type: "SP_SEND_TO_TOP_FRAME",
      windowId: myWindowId,
      tabId: myTabId,
      payload: { type: "WWM_SHOW_EMOJI", emoji },
    })
    .catch(() => {});
}

async function chatToastOnTab(author, text) {
  await chrome.runtime
    .sendMessage({
      type: "SP_SEND_TO_TOP_FRAME",
      windowId: myWindowId,
      tabId: myTabId,
      payload: { type: "WWM_CHAT_NOTIFY", author, text },
    })
    .catch(() => {});
}

async function loadSettings() {
  const data = await chrome.storage.local.get("wwmSettings");
  settings = { ...DEFAULT_CONFIG, ...(data.wwmSettings || {}) };
  const name = settings.displayName || "You";
  els.profileChip.textContent = name;
  els.footerAvatar.textContent = name[0].toUpperCase();
  if (els.inputDisplayName) {
    els.inputDisplayName.value = name === "You" ? "" : name;
  }
  els.sliderDuckVolume.value = String(Math.round(settings.videoDuckVolume * 100));
  els.valDuckVolume.textContent = `${els.sliderDuckVolume.value}%`;
  els.chkAutoDuck.checked = settings.autoDuckEnabled !== false;
  els.sliderCallVolume.value = String(Math.round(settings.callVolume * 100));
  els.valCallVolume.textContent = `${els.sliderCallVolume.value}%`;

  audioDucking.setDuckVolume(settings.videoDuckVolume);
  audioDucking.setAutoDuckEnabled(settings.autoDuckEnabled !== false);
  audioDucking.setCallVolume(settings.callVolume);
}

async function saveSettings(patch) {
  settings = { ...settings, ...patch };
  await chrome.storage.local.set({ wwmSettings: settings });
  const name = settings.displayName || "You";
  els.profileChip.textContent = name;
  els.footerAvatar.textContent = name[0].toUpperCase();
  if (els.inputDisplayName && document.activeElement !== els.inputDisplayName) {
    els.inputDisplayName.value = name === "You" ? "" : name;
  }
}

async function applyDisplayName(rawName) {
  const displayName = String(rawName || "").trim().slice(0, 48) || "You";
  await saveSettings({ displayName });
  if (inRoom) {
    peerClient.updateDisplayName(displayName);
    peerClient.sendSync({
      type: "HELLO",
      name: displayName,
      micOn: peerClient.micEnabled,
      camOn: peerClient.camEnabled,
    });
    renderParticipants();
    if (pipOpen.self) syncPipCard("self");
  }
}

function buildInviteDisplay(roomId, secret, roomName, videoUrl = "") {
  const inviteBase = normalizeBaseUrl(settings.inviteBaseUrl);
  const base = inviteBase || `${normalizeBaseUrl(settings.signalingUrl)}/join`;
  const params = new URLSearchParams({
    room: roomId,
    name: roomName || "Watch Party",
  });
  if (videoUrl && /^https?:\/\//i.test(videoUrl)) {
    params.set("video", videoUrl);
  }
  return `${base}?${params.toString()}#${encodeURIComponent(secret)}`;
}

function parseJoinInput(raw) {
  const text = String(raw || "").trim();
  if (!text) return null;
  if (text.startsWith("http://") || text.startsWith("https://")) {
    try {
      const u = new URL(text);
      const roomId = u.searchParams.get("room") || "";
      const roomName = u.searchParams.get("name") || "";
      const videoUrl = u.searchParams.get("video") || "";
      const secret = u.hash ? decodeURIComponent(u.hash.slice(1)) : "";
      if (roomId && secret) return { roomId, secret, roomName, videoUrl };
    } catch {
      return null;
    }
  }
  const colonIdx = text.indexOf(":");
  if (colonIdx > 0) {
    const roomId = text.slice(0, colonIdx).trim();
    const secret = text.slice(colonIdx + 1).trim();
    if (roomId && secret) return { roomId, secret, roomName: "", videoUrl: "" };
  }
  return null;
}

async function attachActiveTab() {
  const res = await chrome.runtime
    .sendMessage({ type: "SP_ATTACH_TAB", windowId: myWindowId, tabId: myTabId })
    .catch(() => null);
  if (!res?.ok) {
    els.btnAttachTab.classList.remove("hidden");
    return null;
  }
  if (myTabId == null && res.tabId != null) myTabId = res.tabId;
  activeTabInfo = {
    tabId: res.tabId,
    url: res.tabUrl || "",
    title: res.tabTitle || "",
  };
  if (res.video) {
    localVideoState = { ...localVideoState, ...res.video };
    lastHeartbeatRecvAt = Date.now();
    els.btnAttachTab.classList.add("hidden");
  } else {
    localVideoState = { ...localVideoState, videoScore: 0 };
    els.btnAttachTab.classList.remove("hidden");
  }
  if (!inRoom && !els.inputRoomName.value.trim() && res.tabTitle) {
    els.inputRoomName.value = res.tabTitle.slice(0, 60);
  }
  return res;
}

async function enterRoom({ roomId, secret, roomName, episodeFollow }) {
  setLobbyHint("");
  inRoom = true;
  await chrome.runtime
    .sendMessage({
      type: "SP_SET_ROOM_STATE",
      windowId: myWindowId,
      tabId: myTabId,
      inRoom: true,
      room: { roomId, secret, roomName, episodeFollow },
    })
    .catch(() => {});
  await attachActiveTab();

  els.chkEpisodeFollowRoom.checked = Boolean(episodeFollow);
  els.viewLobby.classList.add("hidden");
  els.viewRoom.classList.remove("hidden");
  if (els.roomScroll) els.roomScroll.scrollTop = 0;
  els.outputRoomLink.value = buildInviteDisplay(roomId, secret, roomName, activeTabInfo.url);
  updateConnBadge("Waiting…", "");
  postToHost("UI_ROOM_STATE", { inRoom: true });
  renderParticipants();
  renderChatClear();

  await peerClient.acquireMedia({ wantVideo: true });
  await peerClient.connect({
    signalingUrl: settings.signalingUrl,
    roomId,
    secret,
    roomName,
    peerId: localPeerId,
    displayName: settings.displayName,
    videoMaxBitrateKbps: settings.videoMaxBitrateKbps,
  });
}

async function leaveRoom() {
  stopLoops();
  setPipState("self", false);
  setPipState("friend", false);
  peerClient.disconnect();
  audioDucking.detachLocal();
  audioDucking.detachRemote();

  inRoom = false;
  remoteState.peerId = null;
  remoteState.adPlaying = false;
  els.remoteVideo.srcObject = null;
  els.localVideo.srcObject = null;
  els.mediaPermissionBanner.classList.add("hidden");
  els.incomingLinkCard.classList.add("hidden");
  postToHost("UI_ROOM_STATE", { inRoom: false });

  els.viewRoom.classList.add("hidden");
  els.viewLobby.classList.remove("hidden");
  els.driftPill.textContent = "Idle";
  els.driftPill.className = "drift-pill";

  await Promise.allSettled([
    sendToVideo({ action: "reset_ducking" }),
    sendToVideo({ action: "set_rate", rate: 1.0 }),
    chrome.runtime.sendMessage({
      type: "SP_SET_ROOM_STATE",
      windowId: myWindowId,
      tabId: myTabId,
      inRoom: false,
    }),
  ]);
}

function handleConnectionStatus(status) {
  if (status === "connecting-signal") updateConnBadge("Connecting…", "");
  else if (status === "waiting-peer") updateConnBadge("Waiting…", "");
  else if (status === "connected") updateConnBadge("Connected", "ok");
  else if (status === "reconnecting" || status === "signal-reconnecting") {
    updateConnBadge(
      peerClient.ws?.readyState === WebSocket.OPEN ? "Synced" : "Reconnecting…",
      peerClient.ws?.readyState === WebSocket.OPEN ? "ok" : "warn"
    );
  }
}

function startClockSyncLoop() {
  clearInterval(clockSyncTimer);
  clockSyncTimer = setInterval(() => {
    if (
      !peerClient.isHost &&
      (peerClient.clockChannel?.readyState === "open" || peerClient.ws?.readyState === WebSocket.OPEN)
    ) {
      runClockProbeBurst();
    }
  }, 15_000);
}

function runClockProbeBurst() {
  let sent = 0;
  const burstTimer = setInterval(() => {
    if (
      sent >= 6 ||
      (peerClient.clockChannel?.readyState !== "open" && peerClient.ws?.readyState !== WebSocket.OPEN)
    ) {
      clearInterval(burstTimer);
      return;
    }
    peerClient.sendClock({ type: "PROBE", t1: performance.now(), seq: sent });
    sent++;
  }, 80);
}

function handleClockMessage(msg) {
  if (msg.type === "PROBE") {
    const t2 = performance.now();
    peerClient.sendClock({
      type: "PROBE_REPLY",
      t1: msg.t1,
      t2,
      t3: performance.now(),
      seq: msg.seq,
    });
  } else if (msg.type === "PROBE_REPLY" && !peerClient.isHost) {
    const t4 = performance.now();
    syncEngine.clock.addSample(msg.t1, msg.t2, msg.t3, t4);
  }
}

function formatDriftLabel(driftSec, state) {
  if (localVideoState.adPlaying) return { text: "Ad playing (friend paused)", cls: "warn" };
  if (state === "ad" || remoteState.adPlaying) return { text: "Waiting for friend's ad…", cls: "warn" };
  if (!localVideoState.videoScore) return { text: "Open a video", cls: "" };
  if (state === "buffering") return { text: "Buffering…", cls: "warn" };
  if (state === "paused") return { text: "Paused", cls: "ok" };
  const abs = Math.abs(driftSec || 0);
  if (abs < 0.35) return { text: "Synced", cls: "ok" };
  if (abs <= 1.5) return { text: "Syncing…", cls: "warn" };
  return {
    text: `${abs.toFixed(1)}s ${driftSec > 0 ? "behind" : "ahead"}`,
    cls: "warn",
  };
}

function startDriftEvalLoop() {
  clearInterval(driftEvalTimer);
  stateMismatchTicks = 0;
  driftEvalTimer = setInterval(async () => {
    if (!inRoom || !remoteState.peerId) return;
    const now = Date.now();
    if (!localVideoState.videoScore || now - lastHeartbeatRecvAt > 1400) {
      await attachActiveTab();
    }
    if (!localVideoState.videoScore) {
      els.driftPill.textContent =
        syncEngine.vector.state === "ad" || remoteState.adPlaying
          ? "Waiting for friend's ad…"
          : "Open a video";
      els.driftPill.className = `drift-pill ${
        syncEngine.vector.state === "ad" || remoteState.adPlaying ? "warn" : ""
      }`;
      return;
    }
    if (localVideoState.adPlaying) {
      els.driftPill.textContent = remoteState.adPlaying
        ? "Both watching ads…"
        : "Ad playing (friend paused)";
      els.driftPill.className = "drift-pill warn";
      return;
    }

    const decision = syncEngine.evaluateDrift(localVideoState);
    const badge = formatDriftLabel(decision.driftSec, syncEngine.vector.state);
    els.driftPill.textContent = badge.text;
    els.driftPill.className = `drift-pill ${badge.cls}`;

    if (syncCmdInFlight || now < driftSyncCooldownUntil) {
      return;
    }

    if (decision.action === "play" || decision.action === "pause") {
      stateMismatchTicks++;
      // Require 2 consecutive ticks (~1s) before letting the background drift loop override play/pause
      if (stateMismatchTicks < 2) return;
      stateMismatchTicks = 0;
      driftSyncCooldownUntil = now + 1100;
      syncCmdInFlight = true;
      try {
        await sendToVideo({
          action: decision.action,
          time: decision.targetTime,
          explicit: false,
        });
      } finally {
        syncCmdInFlight = false;
      }
      return;
    }

    stateMismatchTicks = 0;
    if (decision.action === "seek") {
      driftSyncCooldownUntil = now + 1100;
      syncCmdInFlight = true;
      try {
        await sendToVideo({
          action: "seek",
          time: decision.targetTime,
          resetRate: true,
          explicit: false,
        });
      } finally {
        syncCmdInFlight = false;
      }
    } else if (decision.action === "slew") {
      sendToVideo({ action: "set_rate", rate: decision.rate, explicit: false });
    }
  }, 500);
}

function stopLoops() {
  clearInterval(clockSyncTimer);
  clearInterval(driftEvalTimer);
  clockSyncTimer = null;
  driftEvalTimer = null;
}

async function forceSyncNow() {
  if (!inRoom) return;
  if (!peerClient.isHost && peerClient.clockChannel?.readyState === "open") {
    runClockProbeBurst();
  }
  peerClient.sendSync({ type: "REQUEST_LIVE_STATE", force: true });

  const target = syncEngine.getForceSyncAction();
  await sendToVideo({
    action: target.action,
    time: target.targetTime,
    resetRate: true,
  });
  els.driftPill.textContent = "Synced";
  els.driftPill.className = "drift-pill ok";
}

function pushMyTimeToFriend() {
  const vector = syncEngine.createLocalVector(
    localVideoState.paused ? "paused" : "playing",
    localVideoState.currentTime,
    { userAction: true }
  );
  peerClient.sendSync({
    type: "TIMING_STATE",
    vector: { ...vector, force: true },
    senderIsMaster: peerClient.isHost,
  });
}

async function handleSyncMessage(msg) {
  switch (msg.type) {
    case "HELLO": {
      if (msg.name) remoteState.name = msg.name;
      if (typeof msg.micOn === "boolean") remoteState.micOn = msg.micOn;
      if (typeof msg.camOn === "boolean") remoteState.camOn = msg.camOn;
      renderParticipants();
      if (pipOpen.friend) syncPipCard("friend");
      break;
    }

    case "MEDIA_STATUS": {
      if (typeof msg.micOn === "boolean") remoteState.micOn = msg.micOn;
      if (typeof msg.camOn === "boolean") remoteState.camOn = msg.camOn;
      renderParticipants();
      if (pipOpen.friend) syncPipCard("friend");
      break;
    }

    case "TIMING_STATE": {
      const { accepted, vector } = syncEngine.applyRemoteVector(
        msg.vector,
        Boolean(msg.senderIsMaster)
      );
      if (!accepted) return;

      remoteState.adPlaying = vector.state === "ad";
      stateMismatchTicks = 0;
      driftSyncCooldownUntil = Date.now() + 1200;
      renderParticipants();
      if (localVideoState.adPlaying) return;

      const targetTime = syncEngine.computeExpectedPosition();
      const forceSeek = Boolean(msg.vector?.force || msg.vector?.forceSeek);
      syncCmdInFlight = true;
      try {
        if (vector.state === "ad") {
          await sendToVideo({ action: "pause", time: targetTime, forceSeek, explicit: true });
          els.driftPill.textContent = "Waiting for friend's ad…";
          els.driftPill.className = "drift-pill warn";
        } else if (vector.state === "buffering" || vector.state === "paused") {
          await sendToVideo({ action: "pause", time: targetTime, forceSeek, explicit: true });
        } else if (vector.state === "playing") {
          await sendToVideo({ action: "play", time: targetTime, forceSeek, explicit: true });
        }
      } finally {
        syncCmdInFlight = false;
      }
      break;
    }

    case "REQUEST_LIVE_STATE": {
      const state = localVideoState.adPlaying
        ? "ad"
        : localVideoState.buffering
        ? "buffering"
        : localVideoState.paused
        ? "paused"
        : "playing";
      const pos = localVideoState.adPlaying ? preAdSnapshot.time : localVideoState.currentTime;
      const vector = syncEngine.createLocalVector(state, pos, {
        keepVersion: !msg.force,
        userAction: false,
      });
      peerClient.sendSync({
        type: "TIMING_STATE",
        vector: { ...vector, force: Boolean(msg.force) },
        senderIsMaster: peerClient.isHost,
      });
      break;
    }

    case "PEER_HEARTBEAT": {
      remoteState.currentTime = Number(msg.currentTime) || 0;
      remoteState.paused = Boolean(msg.paused);
      remoteState.buffering = Boolean(msg.buffering);
      remoteState.adPlaying = Boolean(msg.adPlaying);
      renderParticipants();
      if (pipOpen.friend) syncPipCard("friend");
      break;
    }

    case "CHAT": {
      const displayAuthor = !msg.author || msg.author === "You" ? remoteName() : msg.author;
      appendChatMessage({
        author: displayAuthor,
        text: msg.text || "",
        ts: msg.ts || Date.now(),
        self: false,
      });
      if (activeTabName !== "chat") {
        unreadChat++;
        els.chatUnread.textContent = String(unreadChat);
        els.chatUnread.classList.remove("hidden");
      }
      if (activeTabName !== "chat" || hostUiMode !== "open" || !isOverlayMode) {
        chatToastOnTab(displayAuthor, msg.text || "");
      }
      break;
    }

    case "EMOJI": {
      emojiOnTab(msg.emoji);
      break;
    }

    case "NAVIGATE_EPISODE": {
      const url = String(msg.url || "");
      const title = String(msg.title || url);
      if (!/^https?:\/\//i.test(url)) return;

      let sameOrigin = false;
      try {
        sameOrigin =
          Boolean(activeTabInfo.url) &&
          new URL(activeTabInfo.url).origin === new URL(url).origin;
      } catch {
        sameOrigin = false;
      }

      if (msg.autoFollow && els.chkEpisodeFollowRoom.checked && sameOrigin) {
        await chrome.runtime
          .sendMessage({ type: "SP_NAVIGATE_TAB", windowId: myWindowId, tabId: myTabId, url })
          .catch(() => {});
      } else {
        pendingIncomingUrl = url;
        els.incomingLinkTitle.textContent = title;
        els.incomingLinkCard.classList.remove("hidden");
        toastOnTab(`${remoteName()} shared a video`, "Open & Sync", url);
      }
      break;
    }

    default:
      break;
  }
}

let hostOverlayAck = false;
let hostUiMode = "open";

// Overlay host messages (mode changes, mini-dock shortcuts, PiP card lifecycle)
window.addEventListener("message", (event) => {
  const msg = event.data;
  if (!msg || msg.channel !== UI_CHANNEL) return;

  if (msg.type === "HOST_MODE_STATE") {
    hostOverlayAck = true;
    if (msg.uiMode) hostUiMode = msg.uiMode;
    els.btnFullscreen.classList.toggle("active", Boolean(msg.isFullscreen));
    els.btnCinema.classList.toggle("active", Boolean(msg.cinemaActive));
  } else if (msg.type === "PIP_CARD_READY") {
    syncPipCard(msg.who);
  } else if (msg.type === "HOST_PIP_CLOSED") {
    pipOpen[msg.who] = false;
    renderParticipants();
  } else if (msg.type === "HOST_COPY_LINK") {
    navigator.clipboard.writeText(els.outputRoomLink.value).catch(() => {});
  } else if (msg.type === "HOST_SYNC_NOW") {
    forceSyncNow();
  } else if (msg.type === "HOST_OPEN_CHAT") {
    switchTab("chat");
  } else if (msg.type === "HOST_LEAVE_ROOM") {
    leaveRoom();
  } else if (msg.type === "HOST_SEND_EMOJI" && msg.emoji) {
    peerClient.sendSync({ type: "EMOJI", emoji: msg.emoji });
  }
});

// Inbound messages from service worker (strictly scoped to myTabId)
chrome.runtime.onMessage.addListener((message) => {
  if (!message || typeof message.type !== "string") return false;
  if (message.tabId != null && myTabId != null && message.tabId !== myTabId) {
    return false;
  }
  if (message.windowId != null && myWindowId != null && message.windowId !== myWindowId) {
    return false;
  }

  if (message.type === "SP_TAB_CLOSED") {
    if (inRoom) leaveRoom();
    return false;
  }

  if (message.type === "SP_PENDING_JOIN" && message.payload) {
    handlePendingJoin(message.payload);
    return false;
  }
  if (message.type === "SP_RETRY_MEDIA") {
    peerClient.acquireMedia({ wantVideo: true });
    return false;
  }
  if (message.type === "SP_VIDEO_LOST") {
    localVideoState.videoScore = 0;
    els.btnAttachTab.classList.remove("hidden");
    return false;
  }
  if (message.type === "COMMAND_FORCE_SYNC") {
    forceSyncNow();
    return false;
  }
  if (message.type === "COMMAND_TOGGLE_MIC") {
    toggleMic();
    return false;
  }

  if (message.type === "SP_VIDEO_FOUND" || message.type === "SP_VIDEO_HEARTBEAT") {
    const p = message.payload;
    lastHeartbeatRecvAt = Date.now();
    if (message.type === "SP_VIDEO_HEARTBEAT" && Date.now() < suppressHeartbeatUntil) {
      return false;
    }
    const wasMissing = !localVideoState.videoScore;
    localVideoState = { ...localVideoState, ...p };
    activeTabInfo = { tabId: message.tabId, url: p.url || activeTabInfo.url, title: p.title || activeTabInfo.title };
    els.btnAttachTab.classList.add("hidden");

    if (inRoom) {
      peerClient.sendSync({
        type: "PEER_HEARTBEAT",
        currentTime: p.currentTime,
        paused: p.paused,
        buffering: p.buffering,
        adPlaying: p.adPlaying,
      });
      if (wasMissing && remoteState.peerId && !peerClient.isHost) {
        peerClient.sendSync({ type: "REQUEST_LIVE_STATE", force: true });
      }
      if (pipOpen.self) syncPipCard("self");
    }
    renderParticipants();
    return false;
  }

  if (message.type === "SP_VIDEO_EVENT" && inRoom) {
    const evt = message.event;
    const p = message.payload || {};
    localVideoState = { ...localVideoState, ...p };
    lastHeartbeatRecvAt = Date.now();
    suppressHeartbeatUntil = Date.now() + 450;
    driftSyncCooldownUntil = Date.now() + 1000;
    stateMismatchTicks = 0;

    if (evt === "ad_started") {
      preAdSnapshot = {
        time: Number.isFinite(p.preAdTime) ? p.preAdTime : localVideoState.currentTime,
        wasPaused: Boolean(p.preAdPaused),
      };
      const vector = syncEngine.createLocalVector("ad", preAdSnapshot.time, {
        adBy: localPeerId,
        userAction: true,
      });
      peerClient.sendSync({
        type: "TIMING_STATE",
        vector,
        senderIsMaster: peerClient.isHost,
      });
      els.driftPill.textContent = remoteState.adPlaying
        ? "Both watching ads…"
        : "Ad playing (friend paused)";
      els.driftPill.className = "drift-pill warn";
      renderParticipants();
      return false;
    }

    if (evt === "ad_ended") {
      const resumeTime =
        p.currentTime > 1.5 || preAdSnapshot.time <= 1.5 ? p.currentTime : preAdSnapshot.time;

      if (remoteState.adPlaying) {
        sendToVideo({ action: "pause", time: resumeTime });
        const vector = syncEngine.createLocalVector("ad", resumeTime, {
          adBy: remoteState.peerId,
          userAction: true,
        });
        peerClient.sendSync({
          type: "TIMING_STATE",
          vector,
          senderIsMaster: peerClient.isHost,
        });
        els.driftPill.textContent = "Waiting for friend's ad…";
        els.driftPill.className = "drift-pill warn";
      } else {
        const nextState = !p.paused || !preAdSnapshot.wasPaused ? "playing" : "paused";
        const vector = syncEngine.createLocalVector(nextState, resumeTime, { userAction: true });
        vector.forceSeek = true;
        if (nextState === "playing") {
          sendToVideo({ action: "play", time: resumeTime });
        } else {
          sendToVideo({ action: "pause", time: resumeTime });
        }
        peerClient.sendSync({
          type: "TIMING_STATE",
          vector,
          senderIsMaster: peerClient.isHost,
        });
      }
      renderParticipants();
      return false;
    }

    if (evt === "seek_rejected") {
      toastOnTab("This player blocked auto-seek. Try Sync Now.");
      return false;
    }

    let nextState = null;
    let forceSeek = false;
    if (evt === "play") nextState = "playing";
    else if (evt === "pause") nextState = "paused";
    else if (evt === "seeked") {
      const tinyPausedNudge =
        p.paused && Math.abs((p.currentTime || 0) - syncEngine.vector.position) < 0.35;
      if (!tinyPausedNudge) {
        nextState = p.paused ? "paused" : "playing";
        forceSeek = true;
      }
    } else if (evt === "buffering") nextState = "buffering";
    else if (evt === "ready" && syncEngine.vector.bufferedBy === localPeerId) {
      nextState = p.paused ? "paused" : "playing";
    }

    if (nextState) {
      const isExplicitAction =
        evt === "play" || evt === "pause" || evt === "seeked";
      const vector = syncEngine.createLocalVector(nextState, p.currentTime, {
        userAction: isExplicitAction,
      });
      if (forceSeek) vector.forceSeek = true;
      peerClient.sendSync({
        type: "TIMING_STATE",
        vector,
        senderIsMaster: peerClient.isHost,
      });
    }
    return false;
  }

  if (message.type === "SP_HOST_TAB_NAVIGATED" && inRoom) {
    const newUrl = message.url || "";
    if (
      peerClient.isHost &&
      els.chkEpisodeFollowRoom.checked &&
      newUrl &&
      newUrl !== lastBroadcastNavUrl &&
      /^https?:\/\//i.test(newUrl)
    ) {
      lastBroadcastNavUrl = newUrl;
      peerClient.sendSync({
        type: "NAVIGATE_EPISODE",
        url: newUrl,
        title: message.title || newUrl,
        autoFollow: true,
      });
    }
    return false;
  }

  return false;
});

async function handlePendingJoin(payload) {
  if (!payload?.roomId || !payload?.secret) return;
  if (inRoom) await leaveRoom();
  if (payload.videoUrl && /^https?:\/\//i.test(payload.videoUrl) && !payload.navigatedBySw) {
    const curUrl = activeTabInfo.url || "";
    if (!curUrl || curUrl.includes("/join")) {
      await chrome.runtime
        .sendMessage({
          type: "SP_NAVIGATE_TAB",
          windowId: myWindowId,
          tabId: myTabId,
          url: payload.videoUrl,
        })
        .catch(() => {});
    }
  }
  await enterRoom({
    roomId: payload.roomId,
    secret: payload.secret,
    roomName: payload.roomName || "Watch Party",
    episodeFollow: true,
  });
}

const participantCache = new Map(); // who -> { li, avatar, miniVid, nameEl, subEl, pipBtn, syncBtn, stream, hasVid }

function renderParticipants() {
  const count = remoteState.peerId ? 2 : 1;
  els.participantsHeading.textContent = `Participants (${count})`;

  const myLabel =
    !settings.displayName || settings.displayName === "You"
      ? "You"
      : `${settings.displayName} (You)`;

  const desired = [
    {
      who: "self",
      name: myLabel,
      initial: (settings.displayName || "Y")[0],
      isHost: peerClient.isHost,
      time: localVideoState.currentTime,
      paused: localVideoState.paused,
      buffering: localVideoState.buffering,
      adPlaying: localVideoState.adPlaying,
      micOn: peerClient.micEnabled,
      camOn: peerClient.camEnabled,
      stream: peerClient.localStream,
      speaking: speakingState.local,
      pipActive: pipOpen.self,
      onTogglePip: () => togglePip("self"),
      actionTitle: remoteState.peerId ? "Pull friend to your timestamp" : "",
      onAction: () => pushMyTimeToFriend(),
    },
  ];

  if (remoteState.peerId) {
    const friendLabel = remoteName();
    desired.push({
      who: "friend",
      name: friendLabel,
      initial: friendLabel[0],
      isHost: remoteState.isHost,
      time: remoteState.currentTime,
      paused: remoteState.paused,
      buffering: remoteState.buffering,
      adPlaying: remoteState.adPlaying,
      micOn: remoteState.micOn,
      camOn: remoteState.camOn,
      stream: peerClient.remoteStream,
      speaking: speakingState.remote,
      pipActive: pipOpen.friend,
      onTogglePip: () => togglePip("friend"),
      actionTitle: "Sync to friend's timestamp",
      onAction: () => forceSyncNow(),
    });
  } else if (participantCache.has("friend")) {
    participantCache.get("friend").li.remove();
    participantCache.delete("friend");
  }

  for (const p of desired) {
    upsertParticipantItem(p);
  }
}

function upsertParticipantItem(p) {
  let rec = participantCache.get(p.who);
  if (!rec) {
    const li = document.createElement("li");
    const avatar = document.createElement("div");
    avatar.className = "avatar";

    const meta = document.createElement("div");
    meta.className = "participant-meta";
    const nameEl = document.createElement("div");
    nameEl.className = "participant-name";
    const subEl = document.createElement("div");
    subEl.className = "participant-sub";
    meta.append(nameEl, subEl);

    const actions = document.createElement("div");
    actions.className = "row-actions";

    const syncBtn = document.createElement("button");
    syncBtn.type = "button";
    syncBtn.className = "mini-btn hidden";
    syncBtn.textContent = "↻";

    const pipBtn = document.createElement("button");
    pipBtn.type = "button";
    pipBtn.dataset.pipWho = p.who;
    pipBtn.innerHTML =
      '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="16" rx="2"/><rect x="12" y="11" width="8" height="7" rx="1" fill="currentColor"/></svg>';

    actions.append(syncBtn, pipBtn);
    li.append(avatar, meta, actions);
    els.participantsList.appendChild(li);

    rec = { li, avatar, miniVid: null, nameEl, subEl, syncBtn, pipBtn, onAction: null, onTogglePip: null };
    syncBtn.addEventListener("click", () => rec.onAction?.());
    pipBtn.addEventListener("click", () => rec.onTogglePip?.());
    participantCache.set(p.who, rec);
  }

  rec.onAction = p.onAction;
  rec.onTogglePip = p.onTogglePip;
  rec.li.className = `participant${p.speaking ? " speaking" : ""}`;
  rec.nameEl.textContent = p.isHost ? `${p.name} 👑` : p.name;

  const micLabel = p.micOn ? "🎙" : "🔇";
  if (p.adPlaying) {
    rec.subEl.textContent = `${micLabel} · Watching ad…`;
  } else if (p.buffering) {
    rec.subEl.textContent = `${micLabel} · ${formatTime(p.time)} · Buffering`;
  } else {
    rec.subEl.textContent = `${micLabel} · ${formatTime(p.time)}`;
  }

  if (p.actionTitle) {
    rec.syncBtn.classList.remove("hidden");
    rec.syncBtn.title = p.actionTitle;
    rec.syncBtn.setAttribute("aria-label", p.actionTitle);
  } else {
    rec.syncBtn.classList.add("hidden");
  }

  rec.pipBtn.className = `pip-toggle-btn${p.pipActive ? " active" : ""}`;
  rec.pipBtn.title = p.pipActive ? "Close Picture-in-Picture" : "Open Picture-in-Picture";
  rec.pipBtn.setAttribute("aria-label", rec.pipBtn.title);

  // Update live circular webcam preview smoothly without recreating <video>
  const hasLiveVideo =
    p.camOn &&
    Boolean(p.stream) &&
    p.stream.getVideoTracks().some((t) => t.readyState === "live" && t.enabled);

  if (hasLiveVideo) {
    if (!rec.miniVid) {
      const miniVid = document.createElement("video");
      miniVid.className = `avatar-video${p.who === "self" ? " self" : ""}`;
      miniVid.autoplay = true;
      miniVid.playsInline = true;
      miniVid.muted = true;
      rec.miniVid = miniVid;
      rec.avatar.textContent = "";
      rec.avatar.appendChild(miniVid);
    }
    if (rec.miniVid.srcObject !== p.stream) {
      rec.miniVid.srcObject = p.stream;
      rec.miniVid.play().catch(() => {});
    }
  } else {
    if (rec.miniVid) {
      rec.miniVid.srcObject = null;
      rec.miniVid.remove();
      rec.miniVid = null;
    }
    rec.avatar.textContent = String(p.initial || "?").toUpperCase();
  }
}

function renderChatClear() {
  els.chatMessages.textContent = "";
  unreadChat = 0;
  els.chatUnread.classList.add("hidden");
  appendSystemChat("Chat is direct peer-to-peer.");
}

function appendSystemChat(text) {
  const div = document.createElement("div");
  div.className = "chat-msg system";
  div.textContent = text;
  els.chatMessages.appendChild(div);
  els.chatMessages.scrollTop = els.chatMessages.scrollHeight;
}

function appendChatMessage({ author, text, ts, self }) {
  const wrap = document.createElement("div");
  wrap.className = `chat-msg${self ? " self" : ""}`;
  const meta = document.createElement("div");
  meta.className = "chat-meta";
  const timeStr = new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  meta.textContent = `${author} · ${timeStr}`;
  const body = document.createElement("div");
  body.textContent = text;
  wrap.append(meta, body);
  els.chatMessages.appendChild(wrap);
  els.chatMessages.scrollTop = els.chatMessages.scrollHeight;
}

function toggleMic() {
  const next = !peerClient.micEnabled;
  peerClient.setMicEnabled(next);
  els.btnToggleMic.classList.toggle("off", !next);
  peerClient.sendSync({ type: "MEDIA_STATUS", micOn: next, camOn: peerClient.camEnabled });
  renderParticipants();
  if (pipOpen.self) syncPipCard("self");
}

function toggleCam() {
  const next = !peerClient.camEnabled;
  peerClient.setCamEnabled(next);
  els.btnToggleCam.classList.toggle("off", !next);
  peerClient.sendSync({ type: "MEDIA_STATUS", micOn: peerClient.micEnabled, camOn: next });
  if (pipOpen.self) syncPipCard("self");
}

async function refreshDeviceLists() {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const mics = devices.filter((d) => d.kind === "audioinput");
    const cams = devices.filter((d) => d.kind === "videoinput");

    els.selectMic.textContent = "";
    for (const d of mics) {
      const opt = document.createElement("option");
      opt.value = d.deviceId;
      opt.textContent = d.label || "Microphone";
      els.selectMic.appendChild(opt);
    }

    els.selectCam.textContent = "";
    for (const d of cams) {
      const opt = document.createElement("option");
      opt.value = d.deviceId;
      opt.textContent = d.label || "Camera";
      els.selectCam.appendChild(opt);
    }
  } catch {
    // Ignore when permission pending
  }
}

function sendEmoji(emoji) {
  emojiOnTab(emoji);
  peerClient.sendSync({ type: "EMOJI", emoji });
}

function switchTab(name) {
  activeTabName = name;
  const isWatch = name === "watch";
  els.tabWatch.classList.toggle("active", isWatch);
  els.tabWatch.setAttribute("aria-selected", String(isWatch));
  els.tabChat.classList.toggle("active", !isWatch);
  els.tabChat.setAttribute("aria-selected", String(!isWatch));
  els.panelWatch.classList.toggle("hidden", !isWatch);
  els.panelChat.classList.toggle("hidden", isWatch);
  if (!isWatch) {
    unreadChat = 0;
    els.chatUnread.classList.add("hidden");
    els.chatInput.focus();
  }
}

function installDialogLightDismissFallback() {
  if ("closedBy" in HTMLDialogElement.prototype) return;
  const isOutside = (e, dialog) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
    let pressedOutside = false;
    dialog.addEventListener("pointerdown", (e) => {
      pressedOutside = isOutside(e, dialog);
    });
    dialog.addEventListener("pointerup", (e) => {
      if (pressedOutside && isOutside(e, dialog)) dialog.close();
    });
  }
}

function bindEvents() {
  els.btnToggleTheme.addEventListener("click", toggleTheme);
  els.btnAttachTab.addEventListener("click", () => attachActiveTab());

  els.btnMinimize.addEventListener("click", () => {
    if (isOverlayMode) postToHost("UI_MINIMIZE");
    else window.close();
  });
  els.btnFullscreen.addEventListener("click", () => {
    if (isOverlayMode) postToHost("UI_TOGGLE_FULLSCREEN");
  });
  els.btnCinema.addEventListener("click", () => {
    if (isOverlayMode) postToHost("UI_TOGGLE_CINEMA");
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && isOverlayMode) postToHost("UI_EXIT_CINEMA");
  });

  els.btnEnableMedia.addEventListener("click", () => {
    chrome.tabs.create({ url: chrome.runtime.getURL("sidepanel/permissions.html") });
  });

  if (els.inputDisplayName) {
    els.inputDisplayName.addEventListener("change", () => {
      applyDisplayName(els.inputDisplayName.value);
    });
  }

  els.btnEditName.addEventListener("click", () => {
    els.btnEditName.classList.add("hidden");
    els.formInlineName.classList.remove("hidden");
    els.inputInlineName.value = settings.displayName === "You" ? "" : settings.displayName || "";
    els.inputInlineName.focus();
    els.inputInlineName.select();
  });

  const closeInlineNameEditor = () => {
    els.formInlineName.classList.add("hidden");
    els.btnEditName.classList.remove("hidden");
  };

  els.inputInlineName.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      closeInlineNameEditor();
    }
  });

  els.formInlineName.addEventListener("submit", async (e) => {
    e.preventDefault();
    await applyDisplayName(els.inputInlineName.value);
    closeInlineNameEditor();
  });

  els.btnCreateRoom.addEventListener("click", async () => {
    if (els.inputDisplayName && els.inputDisplayName.value.trim()) {
      await applyDisplayName(els.inputDisplayName.value);
    }
    const roomId = randomToken(10);
    const secret = randomToken(22);
    const roomName = els.inputRoomName.value.trim() || activeTabInfo.title || "Watch Party";
    await enterRoom({
      roomId,
      secret,
      roomName,
      episodeFollow: els.chkEpisodeFollowLobby.checked,
    });
  });

  els.btnJoinRoom.addEventListener("click", async () => {
    if (els.inputDisplayName && els.inputDisplayName.value.trim()) {
      await applyDisplayName(els.inputDisplayName.value);
    }
    const parsed = parseJoinInput(els.inputJoinCode.value);
    if (!parsed) {
      setLobbyHint("Paste a valid invite link or room:secret code.", true);
      return;
    }
    if (parsed.videoUrl && /^https?:\/\//i.test(parsed.videoUrl)) {
      const sameUrl = activeTabInfo.url === parsed.videoUrl;
      if (!sameUrl) {
        // Save active room first so after tab navigation the sidebar auto-opens & joins seamlessly
        await chrome.runtime
          .sendMessage({
            type: "SP_SET_ROOM_STATE",
            windowId: myWindowId,
            tabId: myTabId,
            inRoom: true,
            room: {
              roomId: parsed.roomId,
              secret: parsed.secret,
              roomName: parsed.roomName || "Watch Party",
              episodeFollow: true,
            },
          })
          .catch(() => {});
        await chrome.runtime
          .sendMessage({
            type: "SP_NAVIGATE_TAB",
            windowId: myWindowId,
            tabId: myTabId,
            url: parsed.videoUrl,
          })
          .catch(() => {});
        return;
      }
    }
    await enterRoom({
      roomId: parsed.roomId,
      secret: parsed.secret,
      roomName: parsed.roomName || "Watch Party",
      episodeFollow: true,
    });
  });

  els.btnLeaveRoom.addEventListener("click", () => leaveRoom());
  els.tabWatch.addEventListener("click", () => switchTab("watch"));
  els.tabChat.addEventListener("click", () => switchTab("chat"));

  els.btnCopyLink.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(els.outputRoomLink.value);
      els.btnCopyLink.style.opacity = "0.6";
      setTimeout(() => {
        els.btnCopyLink.style.opacity = "";
      }, 900);
    } catch {
      els.outputRoomLink.select();
    }
  });

  els.btnShareTab.addEventListener("click", async () => {
    const attached = await attachActiveTab();
    const url = attached?.tabUrl || activeTabInfo.url;
    if (!url || !/^https?:\/\//i.test(url)) return;
    peerClient.sendSync({
      type: "NAVIGATE_EPISODE",
      url,
      title: attached?.tabTitle || activeTabInfo.title || url,
      autoFollow: false,
    });
    toastOnTab("Sent video link to friend");
  });

  els.btnSyncNow.addEventListener("click", () => forceSyncNow());

  els.btnOpenIncoming.addEventListener("click", async () => {
    if (pendingIncomingUrl) {
      await chrome.runtime
        .sendMessage({
          type: "SP_NAVIGATE_TAB",
          windowId: myWindowId,
          tabId: myTabId,
          url: pendingIncomingUrl,
        })
        .catch(() => {});
    }
    els.incomingLinkCard.classList.add("hidden");
  });
  els.btnDismissIncoming.addEventListener("click", () => {
    els.incomingLinkCard.classList.add("hidden");
  });

  els.emojiBar.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-emoji]");
    if (btn) sendEmoji(btn.dataset.emoji);
  });

  els.chatForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const text = els.chatInput.value.trim();
    if (!text) return;
    const msg = {
      type: "CHAT",
      author: settings.displayName || "You",
      text,
      ts: Date.now(),
    };
    peerClient.sendSync(msg);
    appendChatMessage({ ...msg, self: true });
    els.chatInput.value = "";
  });

  els.btnToggleMic.addEventListener("click", toggleMic);
  els.btnToggleCam.addEventListener("click", toggleCam);
  els.selectMic.addEventListener("change", () => {
    if (els.selectMic.value) peerClient.switchAudioDevice(els.selectMic.value).catch(() => {});
  });
  els.selectCam.addEventListener("change", () => {
    if (els.selectCam.value) peerClient.switchVideoDevice(els.selectCam.value).catch(() => {});
  });

  els.btnAudioSettings.addEventListener("click", () => els.dialogAudio.showModal());
  els.btnCloseAudio.addEventListener("click", () => els.dialogAudio.close());
  els.sliderDuckVolume.addEventListener("input", () => {
    const pct = Number(els.sliderDuckVolume.value);
    els.valDuckVolume.textContent = `${pct}%`;
    const vol = pct / 100;
    audioDucking.setDuckVolume(vol);
    saveSettings({ videoDuckVolume: vol });
  });
  els.chkAutoDuck.addEventListener("change", () => {
    const enabled = els.chkAutoDuck.checked;
    audioDucking.setAutoDuckEnabled(enabled);
    saveSettings({ autoDuckEnabled: enabled });
  });
  els.sliderCallVolume.addEventListener("input", () => {
    const pct = Number(els.sliderCallVolume.value);
    els.valCallVolume.textContent = `${pct}%`;
    const vol = pct / 100;
    audioDucking.setCallVolume(vol);
    saveSettings({ callVolume: vol });
  });

  els.btnOpenSettings.addEventListener("click", () => {
    els.setDisplayName.value = settings.displayName || "";
    els.setSignalingUrl.value = settings.signalingUrl || "";
    els.setInviteUrl.value = settings.inviteBaseUrl || "";
    els.setBitrate.value = String(settings.videoMaxBitrateKbps || 650);
    els.setShowLauncher.checked = settings.showFloatingLauncher !== false;
    els.dialogSettings.showModal();
  });
  els.btnCloseSettings.addEventListener("click", () => els.dialogSettings.close());
  els.formSettings.addEventListener("submit", async (e) => {
    e.preventDefault();
    const displayName = els.setDisplayName.value.trim() || "You";
    const signalingUrl = normalizeBaseUrl(els.setSignalingUrl.value) || DEFAULT_CONFIG.signalingUrl;
    const inviteBaseUrl = normalizeBaseUrl(els.setInviteUrl.value);
    const videoMaxBitrateKbps = Math.min(2000, Math.max(150, Number(els.setBitrate.value) || 650));
    const showFloatingLauncher = els.setShowLauncher.checked;
    await saveSettings({
      signalingUrl,
      inviteBaseUrl,
      videoMaxBitrateKbps,
      showFloatingLauncher,
    });
    await applyDisplayName(displayName);
    if (inRoom) {
      peerClient.setVideoMaxBitrate(videoMaxBitrateKbps);
      els.outputRoomLink.value = buildInviteDisplay(
        peerClient.roomId,
        peerClient.secret,
        peerClient.roomName,
        activeTabInfo.url
      );
    }
    els.dialogSettings.close();
  });

  installDialogLightDismissFallback();
}

(async function init() {
  initTheme();
  bindEvents();

  const ctx = await chrome.runtime.sendMessage({ type: "SP_GET_CONTEXT" }).catch(() => null);
  if (ctx?.windowId != null) {
    myWindowId = ctx.windowId;
  } else {
    try {
      const win = await chrome.windows.getCurrent();
      myWindowId = win.id;
    } catch {
      myWindowId = null;
    }
  }
  if (ctx?.tabId != null) {
    myTabId = ctx.tabId;
  }

  await loadSettings();
  await attachActiveTab();
  els.btnCreateRoom.disabled = false;
  els.btnJoinRoom.disabled = false;
  postToHost("UI_READY");

  const pendingRes = await chrome.runtime
    .sendMessage({ type: "SP_CONSUME_PENDING_JOIN", windowId: myWindowId, tabId: myTabId })
    .catch(() => null);
  if (pendingRes?.pendingJoin) {
    await handlePendingJoin(pendingRes.pendingJoin);
    return;
  }

  const activeRoomRes = await chrome.runtime
    .sendMessage({ type: "SP_GET_ACTIVE_ROOM", windowId: myWindowId, tabId: myTabId })
    .catch(() => null);
  if (activeRoomRes?.room?.inRoom && activeRoomRes.room.roomId && activeRoomRes.room.secret) {
    await enterRoom(activeRoomRes.room);
  }
})();
