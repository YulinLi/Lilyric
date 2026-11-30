'use strict';

function fmt(ms) {
  const s = Math.floor((ms || 0) / 1000);
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, '0')}`;
}

const el = {
  connPill: document.getElementById('connPill'),
  appPinHint: document.getElementById('appPinHint'),
  pinBanner: document.getElementById('pinBanner'),
  pinBannerSong: document.getElementById('pinBannerSong'),
  btnUnpinTop: document.getElementById('btnUnpinTop'),
  btnPinCurrent: document.getElementById('btnPinCurrent'),
  tabList: document.getElementById('tabList')
};

function setPin(tabId) {
  chrome.runtime.sendMessage({ type: 'SET_PIN_TAB', tabId }, () => {
    refresh();
  });
}

function render(st) {
  if (!st || !st.connected) {
    el.connPill.className = 'pill off';
    el.connPill.textContent = '🔴 未連線桌面懸浮視窗（請先開啟程式）';
  } else {
    el.connPill.className = 'pill ok';
    el.connPill.textContent = '🟢 已連線 Windows 桌面懸浮視窗';
  }

  if (st && st.desktopPinnedAppLabel) {
    el.appPinHint.style.display = 'block';
    el.appPinHint.textContent = `📌 桌面視窗目前鎖定在「${st.desktopPinnedAppLabel}」，若要改跟隨瀏覽器分頁，請點下方「鎖定」或於桌面視窗解鎖。`;
  } else {
    el.appPinHint.style.display = 'none';
  }

  const tabs = (st && Array.isArray(st.tabs)) ? st.tabs : [];
  const pinnedTab = st && st.pinnedTabId !== null
    ? tabs.find((t) => t.tabId === st.pinnedTabId)
    : null;

  if (st && st.pinnedTabId !== null) {
    el.pinBanner.classList.add('show');
    el.pinBannerSong.textContent = pinnedTab
      ? `${pinnedTab.title || 'YouTube 分頁'} (${pinnedTab.status === 'Playing' ? '播放中' : '已暫停'} · ${fmt(pinnedTab.positionMs)})`
      : `分頁 #${st.pinnedTabId}`;
  } else {
    el.pinBanner.classList.remove('show');
  }

  // Show quick "Lock current tab" button if current browser tab is a tracked YouTube/Apple Music tab,
  // OR show a 1-click Reload button if user is on YouTube/Apple Music Web but the tab hasn't injected yet!
  const currentYt = st && st.currentTabId !== null
    ? tabs.find((t) => t.tabId === st.currentTabId)
    : null;
  const isSupportedPage = Boolean(
    st &&
      st.currentTabUrl &&
      /^https:\/\/(?:www\.youtube\.com|music\.youtube\.com|music\.apple\.com)\//i.test(st.currentTabUrl)
  );

  if (currentYt && currentYt.tabId !== st.pinnedTabId) {
    const srcName = currentYt.source === 'apple-music-web' ? 'Apple Music 網頁版' : 'YouTube';
    el.btnPinCurrent.style.display = 'block';
    el.btnPinCurrent.textContent =
      st.pinnedTabId !== null
        ? `📌 改鎖定目前這頁 ${srcName}`
        : `📌 鎖定目前這頁 ${srcName}`;
    el.btnPinCurrent.onclick = () => setPin(currentYt.tabId);
  } else if (!currentYt && isSupportedPage && st.currentTabId !== null) {
    el.btnPinCurrent.style.display = 'block';
    el.btnPinCurrent.textContent = '🔄 重新整理目前分頁以啟用精準同步與鎖定';
    el.btnPinCurrent.onclick = () => {
      chrome.tabs.reload(st.currentTabId, {}, () => window.close());
    };
  } else {
    el.btnPinCurrent.style.display = 'none';
  }

  el.btnUnpinTop.onclick = () => setPin(null);

  el.tabList.textContent = '';
  if (tabs.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = '尚未偵測到播放中的音樂分頁。打開 YouTube 或 Apple Music 網頁版（若剛載入擴充功能請重新整理分頁）即會顯示於此。';
    el.tabList.appendChild(empty);
    return;
  }

  for (const t of tabs) {
    const isPinned = st.pinnedTabId === t.tabId;
    const isCurrent = st.currentTabId === t.tabId;
    const srcTag = t.source === 'apple-music-web' ? 'Apple Music' : 'YouTube';

    const card = document.createElement('div');
    card.className = `tab-card${isPinned ? ' pinned' : ''}`;

    const info = document.createElement('div');
    info.className = 'tab-info';

    const name = document.createElement('div');
    name.className = 'tab-name';
    name.textContent = `${isCurrent ? '▸ ' : ''}${t.title || srcTag}`;
    name.title = t.title || '';

    const meta = document.createElement('div');
    meta.className = 'tab-meta';
    meta.textContent = `${srcTag} · ${t.status === 'Playing' ? '▶ 播放中' : '⏸ 暫停'} · ${fmt(t.positionMs)}${t.hasCaptions ? ' · 📺 CC' : ''}`;

    info.appendChild(name);
    info.appendChild(meta);

    const btn = document.createElement('button');
    btn.className = `mini-pin-btn${isPinned ? ' active' : ''}`;
    btn.textContent = isPinned ? '📌 解鎖' : '📌 鎖定';
    btn.onclick = () => setPin(isPinned ? null : t.tabId);

    card.appendChild(info);
    card.appendChild(btn);
    el.tabList.appendChild(card);
  }
}

function refresh() {
  chrome.runtime.sendMessage({ type: 'GET_POPUP_STATUS' }, (st) => {
    render(st);
  });
}

refresh();
