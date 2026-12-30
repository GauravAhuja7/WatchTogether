// Stateless MV3 Service Worker Router for WatchTogether.
// Strictly isolates watch targets & active room sessions per individual tabId.

const SESSION_KEYS = {
  TARGETS_BY_TAB: "watchTargetsByTab",
  VIDEO_REGISTRY: "videoRegistry",
  PENDING_JOINS: "pendingJoinsByTab",
  ROOM_SESSIONS: "roomSessionsByTab",
};

function openNativeSidePanelForTab(tab) {
  if (!tab?.id) return;
  chrome.sidePanel
    .setOptions({ tabId: tab.id, path: "sidepanel/sidepanel.html", enabled: true })
    .catch(() => {});
  chrome.sidePanel.open({ tabId: tab.id }).catch(() => {});
}

// Clicking the extension toolbar icon toggles the sleek in-page overlay sidebar
// (falls back to tab-scoped native Chrome sidePanel on chrome:// or restricted pages)
chrome.action.onClicked.addListener(async (tab) => {
  if (!tab?.id) return;
  const res = await safeTabSend(tab.id, { type: "WWM_TOGGLE_SIDEBAR" }, { frameId: 0 });
  if (!res?.ok) {
    openNativeSidePanelForTab(tab);
  }
});

const LIVE_SIGNALING_URL = "https://watchtogether-signaling.watchtogether-signaling-worker.workers.dev";

function disableGlobalNativeSidePanel() {
  chrome.sidePanel.setOptions({ enabled: false }).catch(() => {});
  chrome.tabs.query({}).then((tabs) => {
    for (const t of tabs) {
      if (t.id != null) {
        chrome.sidePanel.setOptions({ tabId: t.id, enabled: false }).catch(() => {});
      }
    }
  }).catch(() => {});
}

chrome.runtime.onStartup.addListener(() => {
  disableGlobalNativeSidePanel();
});

chrome.runtime.onInstalled.addListener(async (details) => {
  disableGlobalNativeSidePanel();
  if (details.reason === "install" || details.reason === "update") {
    // Purge legacy window-scoped session keys if upgrading from an older build
    await chrome.storage.session
      .remove(["watchTargetsByWindow", "pendingJoin", "roomSessionsByWindow"])
      .catch(() => {});
    const existing = await chrome.storage.local.get("wwmSettings");
    if (!existing.wwmSettings) {
      await chrome.storage.local.set({
        wwmSettings: {
          signalingUrl: LIVE_SIGNALING_URL,
          inviteBaseUrl: "",
          displayName: "You",
          videoDuckVolume: 0.3,
          autoDuckEnabled: true,
          callVolume: 1.0,
          videoMaxBitrateKbps: 650,
          showFloatingLauncher: true,
        },
      });
    } else if (
      !existing.wwmSettings.signalingUrl ||
      /^https?:\/\/(localhost|127\.0\.0\.1):8787\/?$/i.test(existing.wwmSettings.signalingUrl)
    ) {
      await chrome.storage.local.set({
        wwmSettings: {
          ...existing.wwmSettings,
          signalingUrl: LIVE_SIGNALING_URL,
        },
      });
    }
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (command === "open-side-panel" && tab?.id !== undefined) {
      const res = await safeTabSend(tab.id, { type: "WWM_TOGGLE_SIDEBAR" }, { frameId: 0 });
      if (!res?.ok) {
        openNativeSidePanelForTab(tab);
      }
      return;
    }
    if (command === "force-sync") {
      await safeRuntimeSend({ type: "COMMAND_FORCE_SYNC", tabId: tab?.id, windowId: tab?.windowId });
      return;
    }
    if (command === "toggle-mic") {
      await safeRuntimeSend({ type: "COMMAND_TOGGLE_MIC", tabId: tab?.id, windowId: tab?.windowId });
    }
  } catch (err) {
    console.warn("[WWM SW] command error:", err?.message || err);
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const tabKey = String(tabId);
  const session = await chrome.storage.session.get([
    SESSION_KEYS.TARGETS_BY_TAB,
    SESSION_KEYS.VIDEO_REGISTRY,
    SESSION_KEYS.ROOM_SESSIONS,
    SESSION_KEYS.PENDING_JOINS,
  ]);

  const registry = session[SESSION_KEYS.VIDEO_REGISTRY] || {};
  let regChanged = false;
  for (const key of Object.keys(registry)) {
    if (key.startsWith(`${tabId}:`)) {
      delete registry[key];
      regChanged = true;
    }
  }

  const targets = session[SESSION_KEYS.TARGETS_BY_TAB] || {};
  const hadTarget = Object.prototype.hasOwnProperty.call(targets, tabKey);
  if (hadTarget) delete targets[tabKey];

  const roomSessions = session[SESSION_KEYS.ROOM_SESSIONS] || {};
  const hadRoom = Object.prototype.hasOwnProperty.call(roomSessions, tabKey);
  if (hadRoom) delete roomSessions[tabKey];

  const pendingJoins = session[SESSION_KEYS.PENDING_JOINS] || {};
  const hadPending = Object.prototype.hasOwnProperty.call(pendingJoins, tabKey);
  if (hadPending) delete pendingJoins[tabKey];

  const updates = {};
  if (regChanged) updates[SESSION_KEYS.VIDEO_REGISTRY] = registry;
  if (hadTarget) updates[SESSION_KEYS.TARGETS_BY_TAB] = targets;
  if (hadRoom) updates[SESSION_KEYS.ROOM_SESSIONS] = roomSessions;
  if (hadPending) updates[SESSION_KEYS.PENDING_JOINS] = pendingJoins;
  if (Object.keys(updates).length > 0) {
    await chrome.storage.session.set(updates);
  }

  chrome.sidePanel.setOptions({ tabId, enabled: false }).catch(() => {});
  await safeRuntimeSend({ type: "SP_TAB_CLOSED", tabId });
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (!changeInfo.url) return;
  const tabKey = String(tabId);
  const session = await chrome.storage.session.get([
    SESSION_KEYS.TARGETS_BY_TAB,
    SESSION_KEYS.VIDEO_REGISTRY,
    SESSION_KEYS.ROOM_SESSIONS,
  ]);

  const registry = session[SESSION_KEYS.VIDEO_REGISTRY] || {};
  let regChanged = false;
  for (const key of Object.keys(registry)) {
    if (key.startsWith(`${tabId}:`)) {
      delete registry[key];
      regChanged = true;
    }
  }

  const targets = session[SESSION_KEYS.TARGETS_BY_TAB] || {};
  const tabTarget = targets[tabKey];
  const updates = {};
  if (regChanged) updates[SESSION_KEYS.VIDEO_REGISTRY] = registry;

  if (tabTarget) {
    targets[tabKey] = { ...tabTarget, frameId: 0 };
    updates[SESSION_KEYS.TARGETS_BY_TAB] = targets;
  }

  if (Object.keys(updates).length > 0) {
    await chrome.storage.session.set(updates);
  }

  const activeRoom = (session[SESSION_KEYS.ROOM_SESSIONS] || {})[tabKey];
  if (activeRoom?.inRoom) {
    await safeRuntimeSend({
      type: "SP_HOST_TAB_NAVIGATED",
      windowId: tab.windowId,
      tabId,
      url: changeInfo.url,
      title: tab.title || "",
    });
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== "string") return false;

  if (message.type === "OPEN_SIDE_PANEL") {
    const tabId = sender.tab?.id;
    if (tabId !== undefined) {
      safeTabSend(tabId, { type: "WWM_OPEN_SIDEBAR" }, { frameId: 0 }).then((res) => {
        if (!res?.ok && sender.tab) {
          openNativeSidePanelForTab(sender.tab);
        }
        sendResponse({ ok: true });
      });
      return true;
    }
    sendResponse({ ok: false });
    return false;
  }

  if (message.type === "OPEN_SIDE_PANEL_AND_JOIN") {
    const windowId = sender.tab?.windowId;
    const senderTabId = sender.tab?.id;
    if (senderTabId === undefined) {
      sendResponse({ ok: false, error: "No source tab" });
      return false;
    }
    const tabKey = String(senderTabId);
    const videoUrl =
      typeof message.videoUrl === "string" && /^https?:\/\//i.test(message.videoUrl)
        ? message.videoUrl
        : "";
    const pendingJoin = {
      windowId,
      tabId: senderTabId,
      roomId: message.roomId,
      secret: message.secret,
      roomName: message.roomName || "",
      videoUrl,
      navigatedBySw: Boolean(videoUrl),
      ts: Date.now(),
    };

    const run = async () => {
      const data = await chrome.storage.session.get([
        SESSION_KEYS.TARGETS_BY_TAB,
        SESSION_KEYS.PENDING_JOINS,
      ]);
      const targets = data[SESSION_KEYS.TARGETS_BY_TAB] || {};
      const pendingJoins = data[SESSION_KEYS.PENDING_JOINS] || {};
      targets[tabKey] = { tabId: senderTabId, frameId: 0, inRoom: true };
      pendingJoins[tabKey] = pendingJoin;

      await chrome.storage.session.set({
        [SESSION_KEYS.PENDING_JOINS]: pendingJoins,
        [SESSION_KEYS.TARGETS_BY_TAB]: targets,
      });

      if (videoUrl) {
        await chrome.tabs.update(senderTabId, { url: videoUrl, active: true });
      } else {
        await safeTabSend(senderTabId, { type: "WWM_OPEN_SIDEBAR" }, { frameId: 0 });
      }
      await safeRuntimeSend({
        type: "SP_PENDING_JOIN",
        windowId,
        tabId: senderTabId,
        payload: pendingJoin,
      });
    };

    run()
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (message.type === "MEDIA_PERMISSION_GRANTED") {
    safeRuntimeSend({ type: "SP_RETRY_MEDIA" }).then(() => sendResponse({ ok: true }));
    return true;
  }

  (async () => {
    try {
      const result = await handleAsyncMessage(message, sender);
      sendResponse(result);
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || String(err) });
    }
  })();
  return true;
});

function findBestFrameForTab(registry, tabId) {
  let bestFrameId = 0;
  let bestScore = -1;
  let bestEntry = null;
  const now = Date.now();
  for (const entry of Object.values(registry)) {
    if (entry.tabId === tabId && now - entry.updatedAt < 12_000) {
      if (entry.score > bestScore) {
        bestScore = entry.score;
        bestFrameId = entry.frameId;
        bestEntry = entry;
      }
    }
  }
  return { frameId: bestFrameId, entry: bestEntry };
}

async function resolveWindowId(explicitWindowId, sender) {
  if (explicitWindowId !== undefined && explicitWindowId !== null) return explicitWindowId;
  if (sender?.tab?.windowId !== undefined) return sender.tab.windowId;
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab?.windowId ?? null;
}

async function resolveTabId(explicitTabId, explicitWindowId, sender) {
  if (explicitTabId !== undefined && explicitTabId !== null) return explicitTabId;
  if (sender?.tab?.id !== undefined) return sender.tab.id;
  const winId = await resolveWindowId(explicitWindowId, sender);
  if (winId == null) return null;
  const tabs = await chrome.tabs.query({ active: true, windowId: winId });
  const candidate = tabs[0];
  if (candidate && !String(candidate.url || "").startsWith("chrome-extension://")) {
    return candidate.id ?? null;
  }
  const allInWin = await chrome.tabs.query({ windowId: winId });
  const webTab = allInWin.find(
    (t) => t.url && !t.url.startsWith("chrome-extension://") && !t.url.startsWith("chrome://")
  );
  return webTab?.id ?? null;
}

async function handleAsyncMessage(message, sender) {
  const tabId = sender.tab?.id;
  const windowId = sender.tab?.windowId;
  const frameId = sender.frameId ?? 0;

  switch (message.type) {
    case "LAUNCHER_CHECK_AUTO_OPEN": {
      if (tabId === undefined) return { shouldOpen: false };
      const tabKey = String(tabId);
      const session = await chrome.storage.session.get([
        SESSION_KEYS.PENDING_JOINS,
        SESSION_KEYS.ROOM_SESSIONS,
        SESSION_KEYS.TARGETS_BY_TAB,
      ]);
      const pending = (session[SESSION_KEYS.PENDING_JOINS] || {})[tabKey];
      const activeRoom = (session[SESSION_KEYS.ROOM_SESSIONS] || {})[tabKey];

      if (pending) {
        return { shouldOpen: true, reason: "pending-join" };
      }
      if (activeRoom && activeRoom.inRoom) {
        // Auto-reopen ONLY within the same tab after in-tab navigation / Episode Follow
        const targets = session[SESSION_KEYS.TARGETS_BY_TAB] || {};
        targets[tabKey] = { tabId, frameId: 0, inRoom: true };
        await chrome.storage.session.set({ [SESSION_KEYS.TARGETS_BY_TAB]: targets });
        return { shouldOpen: true, reason: "active-room" };
      }
      return { shouldOpen: false };
    }

    case "VIDEO_FOUND":
    case "VIDEO_HEARTBEAT": {
      if (tabId === undefined || windowId === undefined) return { ok: false };
      const tabKey = String(tabId);
      const session = await chrome.storage.session.get([
        SESSION_KEYS.VIDEO_REGISTRY,
        SESSION_KEYS.TARGETS_BY_TAB,
        SESSION_KEYS.ROOM_SESSIONS,
      ]);
      const registry = session[SESSION_KEYS.VIDEO_REGISTRY] || {};
      const key = `${tabId}:${frameId}`;
      const score = Number(message.videoScore) || 0;
      registry[key] = {
        tabId,
        windowId,
        frameId,
        score,
        url: message.url || sender.tab?.url || "",
        title: message.title || sender.tab?.title || "",
        currentTime: message.currentTime ?? 0,
        duration: message.duration ?? 0,
        paused: Boolean(message.paused),
        buffering: Boolean(message.buffering),
        adPlaying: Boolean(message.adPlaying),
        updatedAt: Date.now(),
      };

      const targets = session[SESSION_KEYS.TARGETS_BY_TAB] || {};
      let tabTarget = targets[tabKey];
      const activeRoom = (session[SESSION_KEYS.ROOM_SESSIONS] || {})[tabKey];
      const updates = { [SESSION_KEYS.VIDEO_REGISTRY]: registry };

      if (!tabTarget && activeRoom?.inRoom) {
        tabTarget = { tabId, frameId, inRoom: true };
        targets[tabKey] = tabTarget;
        updates[SESSION_KEYS.TARGETS_BY_TAB] = targets;
      } else if (tabTarget) {
        const currentFrame = tabTarget.frameId ?? 0;
        const currentEntry = registry[`${tabId}:${currentFrame}`];
        const currentStale = !currentEntry || Date.now() - currentEntry.updatedAt > 4000;
        if (currentStale || frameId === currentFrame || score > (currentEntry?.score ?? 0) + 5000) {
          targets[tabKey] = { ...tabTarget, frameId };
          updates[SESSION_KEYS.TARGETS_BY_TAB] = targets;
        }
      }

      await chrome.storage.session.set(updates);

      const winningFrame = targets[tabKey]?.frameId ?? 0;
      if (tabTarget && frameId === winningFrame) {
        await safeRuntimeSend({
          type: message.type === "VIDEO_FOUND" ? "SP_VIDEO_FOUND" : "SP_VIDEO_HEARTBEAT",
          windowId,
          tabId,
          frameId,
          payload: registry[key],
        });
      }
      return { ok: true };
    }

    case "VIDEO_EVENT": {
      if (tabId === undefined || windowId === undefined) return { ok: false };
      const tabKey = String(tabId);
      const session = await chrome.storage.session.get([
        SESSION_KEYS.TARGETS_BY_TAB,
        SESSION_KEYS.ROOM_SESSIONS,
      ]);
      const targets = session[SESSION_KEYS.TARGETS_BY_TAB] || {};
      let tabTarget = targets[tabKey];
      const activeRoom = (session[SESSION_KEYS.ROOM_SESSIONS] || {})[tabKey];
      if (!tabTarget && activeRoom?.inRoom) {
        tabTarget = { tabId, frameId, inRoom: true };
        targets[tabKey] = tabTarget;
        await chrome.storage.session.set({ [SESSION_KEYS.TARGETS_BY_TAB]: targets });
      }
      if (tabTarget && (tabTarget.frameId ?? 0) === frameId) {
        await safeRuntimeSend({
          type: "SP_VIDEO_EVENT",
          windowId,
          tabId,
          frameId,
          event: message.event,
          payload: message.payload,
        });
      }
      return { ok: true };
    }

    case "VIDEO_LOST": {
      if (tabId === undefined || windowId === undefined) return { ok: false };
      const session = await chrome.storage.session.get([
        SESSION_KEYS.VIDEO_REGISTRY,
        SESSION_KEYS.TARGETS_BY_TAB,
      ]);
      const registry = session[SESSION_KEYS.VIDEO_REGISTRY] || {};
      delete registry[`${tabId}:${frameId}`];
      await chrome.storage.session.set({ [SESSION_KEYS.VIDEO_REGISTRY]: registry });

      const tabTarget = (session[SESSION_KEYS.TARGETS_BY_TAB] || {})[String(tabId)];
      if (tabTarget && tabTarget.frameId === frameId) {
        await safeRuntimeSend({ type: "SP_VIDEO_LOST", windowId, tabId, frameId });
      }
      return { ok: true };
    }

    case "VIDEO_SPA_NAVIGATE": {
      if (tabId === undefined || windowId === undefined) return { ok: false };
      const session = await chrome.storage.session.get(SESSION_KEYS.ROOM_SESSIONS);
      const activeRoom = (session[SESSION_KEYS.ROOM_SESSIONS] || {})[String(tabId)];
      if (activeRoom?.inRoom) {
        await safeRuntimeSend({
          type: "SP_HOST_TAB_NAVIGATED",
          windowId,
          tabId,
          url: message.url,
          title: message.title || "",
        });
      }
      return { ok: true };
    }

    case "SP_GET_CONTEXT": {
      const winId = await resolveWindowId(null, sender);
      const targetTabId = await resolveTabId(null, winId, sender);
      return { ok: true, windowId: winId, tabId: targetTabId };
    }

    case "SP_SET_ROOM_STATE": {
      const targetTabId = await resolveTabId(message.tabId, message.windowId, sender);
      if (targetTabId == null) return { ok: false };
      const tabKey = String(targetTabId);
      const session = await chrome.storage.session.get([
        SESSION_KEYS.TARGETS_BY_TAB,
        SESSION_KEYS.ROOM_SESSIONS,
      ]);
      const targets = session[SESSION_KEYS.TARGETS_BY_TAB] || {};
      const existing = targets[tabKey] || { tabId: targetTabId, frameId: 0 };
      targets[tabKey] = { ...existing, inRoom: Boolean(message.inRoom) };

      const roomSessions = session[SESSION_KEYS.ROOM_SESSIONS] || {};
      if (message.inRoom && message.room) {
        roomSessions[tabKey] = {
          inRoom: true,
          tabId: targetTabId,
          roomId: message.room.roomId,
          secret: message.room.secret,
          roomName: message.room.roomName || "",
          episodeFollow: Boolean(message.room.episodeFollow),
        };
      } else if (!message.inRoom) {
        delete roomSessions[tabKey];
      }

      await chrome.storage.session.set({
        [SESSION_KEYS.TARGETS_BY_TAB]: targets,
        [SESSION_KEYS.ROOM_SESSIONS]: roomSessions,
      });
      return { ok: true };
    }

    case "SP_GET_ACTIVE_ROOM": {
      const targetTabId = await resolveTabId(message.tabId, message.windowId, sender);
      if (targetTabId == null) return { ok: true, room: null };
      const session = await chrome.storage.session.get(SESSION_KEYS.ROOM_SESSIONS);
      const room = (session[SESSION_KEYS.ROOM_SESSIONS] || {})[String(targetTabId)] || null;
      return { ok: true, room };
    }

    case "SP_ATTACH_TAB": {
      const winId = await resolveWindowId(message.windowId, sender);
      const targetTabId = await resolveTabId(message.tabId, winId, sender);
      if (targetTabId == null) return { ok: false, error: "No active video tab" };

      const tab = await chrome.tabs.get(targetTabId).catch(() => null);
      if (!tab) return { ok: false, error: "Tab no longer exists" };
      const effectiveWinId = winId ?? tab.windowId;
      const tabKey = String(targetTabId);
      const session = await chrome.storage.session.get([
        SESSION_KEYS.VIDEO_REGISTRY,
        SESSION_KEYS.TARGETS_BY_TAB,
      ]);
      const registry = session[SESSION_KEYS.VIDEO_REGISTRY] || {};
      const best = findBestFrameForTab(registry, targetTabId);

      const targets = session[SESSION_KEYS.TARGETS_BY_TAB] || {};
      const prev = targets[tabKey] || {};
      targets[tabKey] = {
        ...prev,
        tabId: targetTabId,
        frameId: best.frameId,
      };
      await chrome.storage.session.set({ [SESSION_KEYS.TARGETS_BY_TAB]: targets });

      const res = await safeTabSend(
        targetTabId,
        { type: "WWM_PING_VIDEO" },
        { frameId: best.frameId }
      );
      return {
        ok: true,
        windowId: effectiveWinId,
        tabId: targetTabId,
        frameId: best.frameId,
        tabTitle: tab.title || best.entry?.title || "",
        tabUrl: tab.url || best.entry?.url || "",
        video: res?.video || best.entry || null,
      };
    }

    case "SP_SEND_TO_VIDEO": {
      const targetTabId = await resolveTabId(message.tabId, message.windowId, sender);
      if (targetTabId == null) return { ok: false, error: "No attached tab" };
      const session = await chrome.storage.session.get(SESSION_KEYS.TARGETS_BY_TAB);
      const tabTarget = (session[SESSION_KEYS.TARGETS_BY_TAB] || {})[String(targetTabId)];
      const targetFrameId = message.frameId ?? tabTarget?.frameId ?? 0;
      const res = await safeTabSend(targetTabId, message.payload, { frameId: targetFrameId });
      return { ok: true, result: res };
    }

    case "SP_SEND_TO_TOP_FRAME": {
      const targetTabId = await resolveTabId(message.tabId, message.windowId, sender);
      if (targetTabId == null) return { ok: false, error: "No attached tab" };
      const res = await safeTabSend(targetTabId, message.payload, { frameId: 0 });
      return { ok: true, result: res };
    }

    case "SP_NAVIGATE_TAB": {
      const targetTabId = await resolveTabId(message.tabId, message.windowId, sender);
      if (!message.url || !/^https?:\/\//i.test(message.url)) {
        return { ok: false, error: "Invalid URL" };
      }
      if (targetTabId == null) return { ok: false, error: "No attached tab" };
      const updated = await chrome.tabs.update(targetTabId, { url: message.url, active: true });
      return { ok: true, tabId: updated.id };
    }

    case "SP_CONSUME_PENDING_JOIN": {
      const targetTabId = await resolveTabId(message.tabId, message.windowId, sender);
      if (targetTabId == null) return { ok: true, pendingJoin: null };
      const tabKey = String(targetTabId);
      const data = await chrome.storage.session.get(SESSION_KEYS.PENDING_JOINS);
      const pendingJoins = data[SESSION_KEYS.PENDING_JOINS] || {};
      const pending = pendingJoins[tabKey] || null;
      if (pending) {
        delete pendingJoins[tabKey];
        await chrome.storage.session.set({ [SESSION_KEYS.PENDING_JOINS]: pendingJoins });
        return { ok: true, pendingJoin: pending };
      }
      return { ok: true, pendingJoin: null };
    }

    case "OPEN_URL_IN_TAB": {
      if (tabId != null && message.url && /^https?:\/\//i.test(message.url)) {
        await chrome.tabs.update(tabId, { url: message.url, active: true });
      }
      return { ok: true };
    }

    default:
      return { ok: false, error: `Unknown message type: ${message.type}` };
  }
}

async function safeTabSend(tabId, message, options) {
  try {
    return await chrome.tabs.sendMessage(tabId, message, options);
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

async function safeRuntimeSend(message) {
  try {
    await chrome.runtime.sendMessage(message);
  } catch {
    // UI frame might be closed
  }
}
