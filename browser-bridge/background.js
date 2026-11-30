'use strict';

const BRIDGE_STATE_URL = 'http://127.0.0.1:17890/bridge/state';
const BRIDGE_PIN_URL = 'http://127.0.0.1:17890/bridge/pin';
const HEALTH_URL = 'http://127.0.0.1:17890/health';

const tabStates = new Map(); // Map<tabId, { tabId, title, artist, videoId, status, positionMs, hasCaptions, updatedAt }>
let desktopConnected = false;
let pinnedTabId = null;

function syncActionBadge() {
  if (pinnedTabId !== null) {
    chrome.action.setBadgeText({ text: 'PIN' });
    chrome.action.setBadgeBackgroundColor({ color: '#f43f5e' });
  } else {
    chrome.action.setBadgeText({ text: '' });
  }
}

async function postStateToDesktop(payload) {
  try {
    const res = await fetch(BRIDGE_STATE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    desktopConnected = res.ok;
    if (res.ok) {
      const data = await res.json().catch(() => null);
      if (data && 'pinnedTabId' in data) {
        const nextPin = data.pinnedTabId ?? null;
        if (nextPin !== pinnedTabId) {
          pinnedTabId = nextPin;
          syncActionBadge();
        }
      }
    }
  } catch {
    desktopConnected = false;
  }
}

async function postPinToDesktop(tabId) {
  const nextPin = tabId === null || tabId === undefined ? null : Number(tabId);
  pinnedTabId = nextPin;
  syncActionBadge();

  try {
    const res = await fetch(BRIDGE_PIN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tabId: nextPin })
    });
    desktopConnected = res.ok;
  } catch {
    desktopConnected = false;
  }
  return pinnedTabId;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const tabId = sender && sender.tab ? sender.tab.id : null;

  if (msg && msg.type === 'BRIDGE_STATE' && msg.payload && tabId !== null) {
    const p = msg.payload;
    const prev = tabStates.get(tabId);
    const sameVid = Boolean(prev && prev.videoId === p.videoId);

    tabStates.set(tabId, {
      tabId,
      source: p.source || 'youtube',
      title: p.title || '',
      artist: p.artist || '',
      videoId: p.videoId || '',
      status: p.status || 'Paused',
      positionMs: p.positionMs || 0,
      hasCaptions: Boolean(p.captions || p.autoCaptions) || (sameVid && prev.hasCaptions),
      updatedAt: Date.now()
    });

    // Forward every tab's state so desktop knows all open YT tabs AND can switch pins instantly;
    // desktop server strictly ignores non-pinned tabs when pinnedTabId is set.
    postStateToDesktop({ ...p, tabId });
    sendResponse({ ok: true, pinnedTabId });
    return;
  }

  if (msg && msg.type === 'BRIDGE_DISCONNECT' && tabId !== null) {
    tabStates.delete(tabId);
    if (pinnedTabId === tabId) {
      pinnedTabId = null;
      syncActionBadge();
    }
    postStateToDesktop({ disconnected: true, tabId });
    sendResponse({ ok: true });
    return;
  }

  if (msg && msg.type === 'SET_PIN_TAB') {
    postPinToDesktop(msg.tabId ?? null).then((resultPin) => {
      sendResponse({ ok: true, pinnedTabId: resultPin, connected: desktopConnected });
    });
    return true;
  }

  if (msg && msg.type === 'GET_POPUP_STATUS') {
    Promise.all([
      fetch(HEALTH_URL)
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null),
      chrome.tabs.query({ active: true, currentWindow: true }).catch(() => [])
    ]).then(([health, activeTabs]) => {
      desktopConnected = Boolean(health && health.ok);
      if (health && 'pinnedTabId' in health) {
        pinnedTabId = health.pinnedTabId ?? null;
        syncActionBadge();
      }

      const currentTab = activeTabs && activeTabs[0] ? activeTabs[0] : null;
      const now = Date.now();
      const openYtTabs = Array.from(tabStates.values())
        .filter((t) => t.tabId === pinnedTabId || now - t.updatedAt < 60000)
        .sort((a, b) => {
          if (a.tabId === pinnedTabId) return -1;
          if (b.tabId === pinnedTabId) return 1;
          if (a.status === 'Playing' && b.status !== 'Playing') return -1;
          if (b.status === 'Playing' && a.status !== 'Playing') return 1;
          return b.updatedAt - a.updatedAt;
        });

      sendResponse({
        connected: desktopConnected,
        pinnedTabId,
        desktopPinnedAppLabel: health ? health.desktopPinnedAppLabel || null : null,
        currentTabId: currentTab ? currentTab.id : null,
        currentTabUrl: currentTab ? currentTab.url || '' : '',
        tabs: openYtTabs
      });
    });
    return true;
  }
});

chrome.tabs.onRemoved.addListener((closedTabId) => {
  const existed = tabStates.delete(closedTabId);
  if (pinnedTabId === closedTabId) {
    pinnedTabId = null;
    syncActionBadge();
  }
  if (existed) {
    postStateToDesktop({ disconnected: true, tabId: closedTabId });
  }
});
