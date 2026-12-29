// Stateless MV3 Service Worker Router for WatchTogether.
// Isolates watch targets & active room sessions per browser windowId.

const SESSION_KEYS = {
  TARGETS_BY_WINDOW: "watchTargetsByWindow",
  VIDEO_REGISTRY: "videoRegistry",
  PENDING_JOIN: "pendingJoin",
  ROOM_SESSIONS: "roomSessionsByWindow",
};

// Clicking the extension toolbar icon toggles the sleek in-page overlay sidebar
// (falls back to native Chrome sidePanel on chrome:// or restricted pages)
chrome.action.onClicked.addListener(async (tab) => {
  if (!tab?.id) return;
  const res = await safeTabSend(tab.id, { type: "WWM_TOGGLE_SIDEBAR" }, { frameId: 0 });
  if (!res?.ok && tab.windowId !== undefined) {
    chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
  }
});

const LIVE_SIGNALING_URL = "https://watchtogether-signaling.watchtogether-signaling-worker.workers.dev";

chrome.runtime.onInstalled.addListener(async (details) => {
  if (details.reason === "install" || details.reason === "update") {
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
      if (!res?.ok && tab.windowId !== undefined) {
        await chrome.sidePanel.open({ windowId: tab.windowId });
      }
      return;
    }
    if (command === "force-sync") {
      await safeRuntimeSend({ type: "COMMAND_FORCE_SYNC", windowId: tab?.windowId });
      return;
    }
    if (command === "toggle-mic") {
      await safeRuntimeSend({ type: "COMMAND_TOGGLE_MIC", windowId: tab?.windowId });
    }
  } catch (err) {
    console.warn("[WWM SW] command error:", err?.message || err);
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const session = await chrome.storage.session.get([
    SESSION_KEYS.TARGETS_BY_WINDOW,
    SESSION_KEYS.VIDEO_REGISTRY,
  ]);
  const registry = session[SESSION_KEYS.VIDEO_REGISTRY] || {};
  let regChanged = false;
  for (const key of Object.keys(registry)) {
    if (key.startsWith(`${tabId}:`)) {
      delete registry[key];
      regChanged = true;
    }
  }

  const targets = session[SESSION_KEYS.TARGETS_BY_WINDOW] || {};
  let targetsChanged = false;
  for (const [winId, t] of Object.entries(targets)) {
    if (t && t.tabId === tabId) {
      targets[winId] = { ...t, tabId: null, frameId: 0 };
      targetsChanged = true;
    }
  }

  const updates = {};
  if (regChanged) updates[SESSION_KEYS.VIDEO_REGISTRY] = registry;
  if (targetsChanged) updates[SESSION_KEYS.TARGETS_BY_WINDOW] = targets;
  if (Object.keys(updates).length > 0) {
    await chrome.storage.session.set(updates);
  }
});

chrome.tabs.onActivated.addListener(async ({ tabId, windowId }) => {
  const session = await chrome.storage.session.get([
    SESSION_KEYS.TARGETS_BY_WINDOW,
    SESSION_KEYS.VIDEO_REGISTRY,
  ]);
  const targets = session[SESSION_KEYS.TARGETS_BY_WINDOW] || {};
  const winTarget = targets[String(windowId)];
  if (!winTarget) return;

  const registry = session[SESSION_KEYS.VIDEO_REGISTRY] || {};
  const oldEntry =
    winTarget.tabId != null
      ? registry[`${winTarget.tabId}:${winTarget.frameId ?? 0}`]
      : null;
  if (!oldEntry || oldEntry.score <= 0) {
    const best = findBestFrameForTab(registry, tabId);
    targets[String(windowId)] = {
      ...winTarget,
      tabId,
      frameId: best.frameId,
    };
    await chrome.storage.session.set({ [SESSION_KEYS.TARGETS_BY_WINDOW]: targets });
    if (best.entry) {
      await safeRuntimeSend({
        type: "SP_VIDEO_FOUND",
        windowId,
        tabId,
        frameId: best.frameId,
        payload: best.entry,
      });
    }
  }
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (!changeInfo.url) return;
  const session = await chrome.storage.session.get([
    SESSION_KEYS.TARGETS_BY_WINDOW,
    SESSION_KEYS.VIDEO_REGISTRY,
  ]);

  const registry = session[SESSION_KEYS.VIDEO_REGISTRY] || {};
  let regChanged = false;
  for (const key of Object.keys(registry)) {
    if (key.startsWith(`${tabId}:`)) {
      delete registry[key];
      regChanged = true;
    }
  }

  const targets = session[SESSION_KEYS.TARGETS_BY_WINDOW] || {};
  const winKey = String(tab.windowId);
  const winTarget = targets[winKey];
  const updates = {};
  if (regChanged) updates[SESSION_KEYS.VIDEO_REGISTRY] = registry;

  if (winTarget && winTarget.tabId === tabId) {
    targets[winKey] = { ...winTarget, frameId: 0 };
    updates[SESSION_KEYS.TARGETS_BY_WINDOW] = targets;
  }

  if (Object.keys(updates).length > 0) {
    await chrome.storage.session.set(updates);
  }

  if (winTarget?.inRoom && winTarget.tabId === tabId) {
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
    const windowId = sender.tab?.windowId;
    if (tabId !== undefined) {
      safeTabSend(tabId, { type: "WWM_OPEN_SIDEBAR" }, { frameId: 0 }).then((res) => {
        if (!res?.ok && windowId !== undefined) {
          chrome.sidePanel.open({ windowId }).catch(() => {});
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
    const videoUrl =
      typeof message.videoUrl === "string" && /^https?:\/\//i.test(message.videoUrl)
        ? message.videoUrl
        : "";
    const pendingJoin = {
      windowId,
      roomId: message.roomId,
      secret: message.secret,
      roomName: message.roomName || "",
      videoUrl,
      navigatedBySw: Boolean(senderTabId !== undefined && videoUrl),
      ts: Date.now(),
    };

    const run = async () => {
      const data = await chrome.storage.session.get(SESSION_KEYS.TARGETS_BY_WINDOW);
      const targets = data[SESSION_KEYS.TARGETS_BY_WINDOW] || {};
      if (windowId !== undefined && senderTabId !== undefined) {
        targets[String(windowId)] = {
          tabId: senderTabId,
          frameId: 0,
          inRoom: true,
        };
      }
      await chrome.storage.session.set({
        [SESSION_KEYS.PENDING_JOIN]: pendingJoin,
        [SESSION_KEYS.TARGETS_BY_WINDOW]: targets,
      });

      if (senderTabId !== undefined && videoUrl) {
        await chrome.tabs.update(senderTabId, { url: videoUrl, active: true });
      } else if (senderTabId !== undefined) {
        await safeTabSend(senderTabId, { type: "WWM_OPEN_SIDEBAR" }, { frameId: 0 });
      }
      await safeRuntimeSend({ type: "SP_PENDING_JOIN", windowId, payload: pendingJoin });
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

async function handleAsyncMessage(message, sender) {
  const tabId = sender.tab?.id;
  const windowId = sender.tab?.windowId;
  const frameId = sender.frameId ?? 0;

  switch (message.type) {
    case "LAUNCHER_CHECK_AUTO_OPEN": {
      if (windowId === undefined || tabId === undefined) return { shouldOpen: false };
      const session = await chrome.storage.session.get([
        SESSION_KEYS.PENDING_JOIN,
        SESSION_KEYS.ROOM_SESSIONS,
        SESSION_KEYS.TARGETS_BY_WINDOW,
      ]);
      const pending = session[SESSION_KEYS.PENDING_JOIN];
      const roomSessions = session[SESSION_KEYS.ROOM_SESSIONS] || {};
      const activeRoom = roomSessions[String(windowId)];

      if (pending && (pending.windowId === undefined || pending.windowId === windowId)) {
        return { shouldOpen: true, reason: "pending-join" };
      }
      if (activeRoom && activeRoom.inRoom) {
        // Auto-reopen sidebar seamlessly after page navigation / episode follow
        const targets = session[SESSION_KEYS.TARGETS_BY_WINDOW] || {};
        targets[String(windowId)] = { tabId, frameId: 0, inRoom: true };
        await chrome.storage.session.set({ [SESSION_KEYS.TARGETS_BY_WINDOW]: targets });
        return { shouldOpen: true, reason: "active-room" };
      }
      return { shouldOpen: false };
    }

    case "VIDEO_FOUND":
    case "VIDEO_HEARTBEAT": {
      if (tabId === undefined || windowId === undefined) return { ok: false };
      const session = await chrome.storage.session.get([
        SESSION_KEYS.VIDEO_REGISTRY,
        SESSION_KEYS.TARGETS_BY_WINDOW,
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

      const targets = session[SESSION_KEYS.TARGETS_BY_WINDOW] || {};
      const winKey = String(windowId);
      const winTarget = targets[winKey];
      const updates = { [SESSION_KEYS.VIDEO_REGISTRY]: registry };

      if (winTarget && winTarget.tabId === tabId) {
        const currentFrame = winTarget.frameId ?? 0;
        const currentEntry = registry[`${tabId}:${currentFrame}`];
        const currentStale = !currentEntry || Date.now() - currentEntry.updatedAt > 4000;
        if (currentStale || frameId === currentFrame || score > (currentEntry?.score ?? 0) + 5000) {
          targets[winKey] = { ...winTarget, frameId };
          updates[SESSION_KEYS.TARGETS_BY_WINDOW] = targets;
        }
      }

      await chrome.storage.session.set(updates);

      const winningFrame = targets[winKey]?.frameId ?? 0;
      if (winTarget?.tabId === tabId && frameId === winningFrame) {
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
      const session = await chrome.storage.session.get(SESSION_KEYS.TARGETS_BY_WINDOW);
      const winTarget = (session[SESSION_KEYS.TARGETS_BY_WINDOW] || {})[String(windowId)];
      if (winTarget?.tabId === tabId && (winTarget.frameId ?? 0) === frameId) {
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
        SESSION_KEYS.TARGETS_BY_WINDOW,
      ]);
      const registry = session[SESSION_KEYS.VIDEO_REGISTRY] || {};
      delete registry[`${tabId}:${frameId}`];
      await chrome.storage.session.set({ [SESSION_KEYS.VIDEO_REGISTRY]: registry });

      const winTarget = (session[SESSION_KEYS.TARGETS_BY_WINDOW] || {})[String(windowId)];
      if (winTarget?.tabId === tabId && winTarget.frameId === frameId) {
        await safeRuntimeSend({ type: "SP_VIDEO_LOST", windowId, tabId, frameId });
      }
      return { ok: true };
    }

    case "VIDEO_SPA_NAVIGATE": {
      if (tabId === undefined || windowId === undefined) return { ok: false };
      const session = await chrome.storage.session.get(SESSION_KEYS.TARGETS_BY_WINDOW);
      const winTarget = (session[SESSION_KEYS.TARGETS_BY_WINDOW] || {})[String(windowId)];
      if (winTarget?.inRoom && winTarget.tabId === tabId) {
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
      return { ok: true, windowId: winId, tabId: sender.tab?.id ?? null };
    }

    case "SP_SET_ROOM_STATE": {
      const winId = await resolveWindowId(message.windowId, sender);
      if (winId == null) return { ok: false };
      const session = await chrome.storage.session.get([
        SESSION_KEYS.TARGETS_BY_WINDOW,
        SESSION_KEYS.ROOM_SESSIONS,
      ]);
      const targets = session[SESSION_KEYS.TARGETS_BY_WINDOW] || {};
      const existing = targets[String(winId)] || { tabId: sender.tab?.id ?? null, frameId: 0 };
      targets[String(winId)] = { ...existing, inRoom: Boolean(message.inRoom) };

      const roomSessions = session[SESSION_KEYS.ROOM_SESSIONS] || {};
      if (message.inRoom && message.room) {
        roomSessions[String(winId)] = {
          inRoom: true,
          roomId: message.room.roomId,
          secret: message.room.secret,
          roomName: message.room.roomName || "",
          episodeFollow: Boolean(message.room.episodeFollow),
        };
      } else if (!message.inRoom) {
        delete roomSessions[String(winId)];
      }

      await chrome.storage.session.set({
        [SESSION_KEYS.TARGETS_BY_WINDOW]: targets,
        [SESSION_KEYS.ROOM_SESSIONS]: roomSessions,
      });
      return { ok: true };
    }

    case "SP_GET_ACTIVE_ROOM": {
      const winId = await resolveWindowId(message.windowId, sender);
      if (winId == null) return { ok: true, room: null };
      const session = await chrome.storage.session.get(SESSION_KEYS.ROOM_SESSIONS);
      const room = (session[SESSION_KEYS.ROOM_SESSIONS] || {})[String(winId)] || null;
      return { ok: true, room };
    }

    case "SP_ATTACH_TAB": {
      const winId = await resolveWindowId(message.windowId, sender);
      let targetTabId = message.tabId ?? sender.tab?.id;
      if (targetTabId === undefined && winId != null) {
        const tabs = await chrome.tabs.query({ active: true, windowId: winId });
        const candidate = tabs[0];
        if (candidate && !String(candidate.url || "").startsWith("chrome-extension://")) {
          targetTabId = candidate.id;
        } else {
          const allInWin = await chrome.tabs.query({ windowId: winId });
          const webTab = allInWin.find(
            (t) => t.url && !t.url.startsWith("chrome-extension://") && !t.url.startsWith("chrome://")
          );
          targetTabId = webTab?.id;
        }
      }
      if (targetTabId === undefined) return { ok: false, error: "No active video tab in window" };

      const tab = await chrome.tabs.get(targetTabId).catch(() => null);
      const effectiveWinId = winId ?? tab?.windowId;
      const session = await chrome.storage.session.get([
        SESSION_KEYS.VIDEO_REGISTRY,
        SESSION_KEYS.TARGETS_BY_WINDOW,
      ]);
      const registry = session[SESSION_KEYS.VIDEO_REGISTRY] || {};
      const best = findBestFrameForTab(registry, targetTabId);

      if (effectiveWinId != null) {
        const targets = session[SESSION_KEYS.TARGETS_BY_WINDOW] || {};
        const prev = targets[String(effectiveWinId)] || {};
        targets[String(effectiveWinId)] = {
          ...prev,
          tabId: targetTabId,
          frameId: best.frameId,
        };
        await chrome.storage.session.set({ [SESSION_KEYS.TARGETS_BY_WINDOW]: targets });
      }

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
        tabTitle: tab?.title || best.entry?.title || "",
        tabUrl: tab?.url || best.entry?.url || "",
        video: res?.video || best.entry || null,
      };
    }

    case "SP_SEND_TO_VIDEO": {
      const winId = await resolveWindowId(message.windowId, sender);
      const session = await chrome.storage.session.get(SESSION_KEYS.TARGETS_BY_WINDOW);
      const winTarget = winId != null ? (session[SESSION_KEYS.TARGETS_BY_WINDOW] || {})[String(winId)] : null;
      const targetTabId = message.tabId ?? winTarget?.tabId;
      const targetFrameId = message.frameId ?? winTarget?.frameId ?? 0;
      if (targetTabId == null) return { ok: false, error: "No attached tab" };
      const res = await safeTabSend(targetTabId, message.payload, { frameId: targetFrameId });
      return { ok: true, result: res };
    }

    case "SP_SEND_TO_TOP_FRAME": {
      const winId = await resolveWindowId(message.windowId, sender);
      const session = await chrome.storage.session.get(SESSION_KEYS.TARGETS_BY_WINDOW);
      const winTarget = winId != null ? (session[SESSION_KEYS.TARGETS_BY_WINDOW] || {})[String(winId)] : null;
      const targetTabId = message.tabId ?? winTarget?.tabId;
      if (targetTabId == null) return { ok: false, error: "No attached tab" };
      const res = await safeTabSend(targetTabId, message.payload, { frameId: 0 });
      return { ok: true, result: res };
    }

    case "SP_NAVIGATE_TAB": {
      const winId = await resolveWindowId(message.windowId, sender);
      const session = await chrome.storage.session.get(SESSION_KEYS.TARGETS_BY_WINDOW);
      const targets = session[SESSION_KEYS.TARGETS_BY_WINDOW] || {};
      const winTarget = winId != null ? targets[String(winId)] : null;
      const targetTabId = message.tabId ?? winTarget?.tabId;
      if (!message.url || !/^https?:\/\//i.test(message.url)) {
        return { ok: false, error: "Invalid URL" };
      }
      if (targetTabId != null) {
        const updated = await chrome.tabs.update(targetTabId, { url: message.url, active: true });
        return { ok: true, tabId: updated.id };
      }
      const created = await chrome.tabs.create({
        url: message.url,
        active: true,
        ...(winId != null ? { windowId: winId } : {}),
      });
      if (winId != null) {
        targets[String(winId)] = { ...(winTarget || {}), tabId: created.id, frameId: 0 };
        await chrome.storage.session.set({ [SESSION_KEYS.TARGETS_BY_WINDOW]: targets });
      }
      return { ok: true, tabId: created.id };
    }

    case "SP_CONSUME_PENDING_JOIN": {
      const winId = await resolveWindowId(message.windowId, sender);
      const data = await chrome.storage.session.get(SESSION_KEYS.PENDING_JOIN);
      const pending = data[SESSION_KEYS.PENDING_JOIN] || null;
      if (pending && (pending.windowId === undefined || pending.windowId === winId)) {
        await chrome.storage.session.remove(SESSION_KEYS.PENDING_JOIN);
        return { ok: true, pendingJoin: pending };
      }
      return { ok: true, pendingJoin: null };
    }

    case "OPEN_URL_IN_TAB": {
      const winId = sender.tab?.windowId ?? (await resolveWindowId(null, sender));
      if (message.url && /^https?:\/\//i.test(message.url)) {
        const session = await chrome.storage.session.get(SESSION_KEYS.TARGETS_BY_WINDOW);
        const targets = session[SESSION_KEYS.TARGETS_BY_WINDOW] || {};
        const winTarget = winId != null ? targets[String(winId)] : null;
        if (winTarget?.tabId != null) {
          await chrome.tabs.update(winTarget.tabId, { url: message.url, active: true });
        } else {
          const created = await chrome.tabs.create({
            url: message.url,
            active: true,
            ...(winId != null ? { windowId: winId } : {}),
          });
          if (winId != null) {
            targets[String(winId)] = { ...(winTarget || {}), tabId: created.id, frameId: 0 };
            await chrome.storage.session.set({ [SESSION_KEYS.TARGETS_BY_WINDOW]: targets });
          }
        }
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
