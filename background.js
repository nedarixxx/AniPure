'use strict';

// Persisted in chrome.storage.session so MV3 service worker sleep never loses active iframe tracking.
// Every map write and storage save is serialized after sessionReady so hydration is strictly the first writer.
const activePlayerFrames = new Map(); // tabId -> frameId
const tabVideoFrames = new Map();     // tabId -> Set<frameId>

const sessionReady = (async () => {
  if (!chrome.storage || !chrome.storage.session) return;
  try {
    const res = await chrome.storage.session.get(['activePlayerFrames', 'tabVideoFrames']);
    if (res && res.activePlayerFrames && typeof res.activePlayerFrames === 'object') {
      for (const [k, v] of Object.entries(res.activePlayerFrames)) {
        const tid = Number(k);
        if (Number.isFinite(tid) && typeof v === 'number') {
          activePlayerFrames.set(tid, v);
        }
      }
    }
    if (res && res.tabVideoFrames && typeof res.tabVideoFrames === 'object') {
      for (const [k, arr] of Object.entries(res.tabVideoFrames)) {
        const tid = Number(k);
        if (Number.isFinite(tid) && Array.isArray(arr)) {
          tabVideoFrames.set(tid, new Set(arr.filter(n => typeof n === 'number')));
        }
      }
    }
  } catch (_) {}
})();

let sessionOpQueue = sessionReady;

function enqueueSessionOp(fn) {
  sessionOpQueue = sessionOpQueue.then(fn).catch(() => {});
  return sessionOpQueue;
}

async function saveSessionState() {
  if (!chrome.storage || !chrome.storage.session) return;
  try {
    const activeObj = {};
    for (const [k, v] of activePlayerFrames.entries()) activeObj[String(k)] = v;
    const framesObj = {};
    for (const [k, set] of tabVideoFrames.entries()) framesObj[String(k)] = Array.from(set);
    await chrome.storage.session.set({
      activePlayerFrames: activeObj,
      tabVideoFrames: framesObj
    });
  } catch (_) {}
}

function recordVideoFrame(tabId, frameId, setAsPrimary) {
  if (typeof tabId !== 'number' || typeof frameId !== 'number') return Promise.resolve();
  return enqueueSessionOp(async () => {
    let set = tabVideoFrames.get(tabId);
    if (!set) {
      set = new Set();
      tabVideoFrames.set(tabId, set);
    }
    set.add(frameId);
    if (setAsPrimary || !activePlayerFrames.has(tabId)) {
      activePlayerFrames.set(tabId, frameId);
    }
    await saveSessionState();
  });
}

// One-time migration from legacy lumascaleSettings key to anipureSettings
function migrateLegacySettings() {
  if (!chrome.storage || !chrome.storage.local) return;
  try {
    chrome.storage.local.get(['anipureSettings', 'lumascaleSettings'], (res) => {
      if (chrome.runtime.lastError || !res) return;
      if (!res.anipureSettings && res.lumascaleSettings) {
        chrome.storage.local.set({ anipureSettings: res.lumascaleSettings }, () => {
          chrome.storage.local.remove('lumascaleSettings');
        });
      } else if (res.anipureSettings && res.lumascaleSettings) {
        chrome.storage.local.remove('lumascaleSettings');
      }
    });
  } catch (_) {}
}

migrateLegacySettings();

chrome.runtime.onInstalled.addListener((details) => {
  migrateLegacySettings();
  if (details.reason === 'install') {
    chrome.tabs.create({
      url: chrome.runtime.getURL('src/pages/onboarding.html')
    });
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  enqueueSessionOp(async () => {
    activePlayerFrames.delete(tabId);
    tabVideoFrames.delete(tabId);
    await saveSessionState();
  });
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading') {
    enqueueSessionOp(async () => {
      activePlayerFrames.delete(tabId);
      tabVideoFrames.delete(tabId);
      await saveSessionState();
    });
  }
});

async function dispatchToPlayerFrame(tabId, actionType) {
  await sessionOpQueue;
  const ordered = [];
  const primary = activePlayerFrames.get(tabId);
  if (typeof primary === 'number') ordered.push(primary);
  const tracked = tabVideoFrames.get(tabId);
  if (tracked) {
    for (const fid of tracked) {
      if (!ordered.includes(fid)) ordered.push(fid);
    }
  }

  for (const fid of ordered) {
    try {
      const res = await chrome.tabs.sendMessage(tabId, { type: actionType }, { frameId: fid });
      if (res && res.ok) return true;
    } catch (_) {}
  }

  try {
    const res = await chrome.tabs.sendMessage(tabId, { type: actionType });
    return Boolean(res && res.ok);
  } catch (_) {
    return false;
  }
}

async function queryTabTelemetry(tabId) {
  await sessionOpQueue;
  const candidateFrames = [];
  const primary = activePlayerFrames.get(tabId);
  if (typeof primary === 'number') candidateFrames.push(primary);
  const tracked = tabVideoFrames.get(tabId);
  if (tracked) {
    for (const fid of tracked) {
      if (!candidateFrames.includes(fid)) candidateFrames.push(fid);
    }
  }
  if (!candidateFrames.includes(0)) candidateFrames.push(0);

  let fallbackResp = null;
  for (const fid of candidateFrames) {
    try {
      const resp = await chrome.tabs.sendMessage(tabId, { type: 'GET_TELEMETRY' }, { frameId: fid });
      if (resp && resp.telemetry) {
        return resp;
      }
      if (resp && (resp.drmProtected || resp.videoCount > 0) && !fallbackResp) {
        fallbackResp = resp;
      }
    } catch (_) {}
  }
  return fallbackResp || { videoCount: 0, telemetry: null };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return false;

  const tabId = sender.tab ? sender.tab.id : null;
  const frameId = typeof sender.frameId === 'number' ? sender.frameId : null;

  if (msg.type === 'PLAYER_INTERACTION' && tabId && frameId !== null) {
    recordVideoFrame(tabId, frameId, true);
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'VIDEO_DETECTED' && tabId && frameId !== null) {
    recordVideoFrame(tabId, frameId, false);
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'GET_TOP_TAB_URL') {
    const topUrl = sender.tab ? (sender.tab.url || sender.tab.pendingUrl || '') : '';
    sendResponse({ url: topUrl });
    return false;
  }

  if (msg.type === 'GET_TAB_TELEMETRY') {
    const targetTabId = typeof msg.tabId === 'number' ? msg.tabId : tabId;
    if (!targetTabId) {
      sendResponse({ videoCount: 0, telemetry: null });
      return false;
    }
    queryTabTelemetry(targetTabId)
      .then((resp) => sendResponse(resp))
      .catch(() => sendResponse({ videoCount: 0, telemetry: null }));
    return true;
  }

  if (msg.type === 'OPEN_ONBOARDING') {
    chrome.tabs.create({
      url: chrome.runtime.getURL('src/pages/onboarding.html')
    });
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'BROADCAST_SETTINGS') {
    chrome.tabs.query({}, (tabs) => {
      tabs.forEach((tab) => {
        if (tab.id) {
          chrome.tabs.sendMessage(tab.id, {
            type: 'SETTINGS_UPDATED',
            settings: msg.settings
          }).catch(() => {});
        }
      });
    });
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'TRIGGER_SCREENSHOT') {
    if (tabId) {
      dispatchToPlayerFrame(tabId, 'EXECUTE_SCREENSHOT').catch(() => {});
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'TRIGGER_SKIP_OP') {
    if (tabId) {
      dispatchToPlayerFrame(tabId, 'EXECUTE_SKIP_OP').catch(() => {});
    }
    sendResponse({ ok: true });
    return false;
  }

  return false;
});
