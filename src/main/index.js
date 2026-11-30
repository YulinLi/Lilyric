'use strict';

const path = require('path');
const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  nativeImage,
  globalShortcut,
  ipcMain,
  screen
} = require('electron');

const { SmtcWatcher } = require('./smtc');
const { BrowserBridgeServer } = require('./bridge-server');
const { LocalStore } = require('./store');
const { fetchBestLyrics, searchLyricsManual, fetchLyricsById } = require('./lyrics');
const { AgyTranslator } = require('./translator');
const { generateTrayIconPng } = require('./tray-icon');
const { parseLrc, parsePlainLyrics, findActiveLineIndex } = require('../shared/furigana');

// Prevent multiple instances
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
  process.exit(0);
}

const store = new LocalStore();
const smtc = new SmtcWatcher({ intervalMs: 350 });
const bridge = new BrowserBridgeServer();
const translator = new AgyTranslator({
  model: store.getSettings().model,
  dataDir: store.dataDir
});

let mainWindow = null;
let tray = null;
let isLocked = false;
let pinnedTarget = null; // null | { type: 'tab', tabId, label } | { type: 'app', appId, label } | { type: 'track', trackHash, title, artist, appId, label }
let isOverlayModalOpen = false;
let savedPreModalBounds = null;
let boundsSaveTimer = null;

// Active playback & lyric state
let latestSmtcPayload = { active: null, sessions: [] };
let latestMediaPayload = { active: null, sessions: [] };
let currentTrackHash = '';
let currentTrackMeta = null; // { title, artist, album, durationMs, appLabel, videoId, url }
let currentLyricState = {
  trackHash: '',
  status: 'idle', // 'idle' | 'loading_lyrics' | 'translating' | 'ready' | 'not_found' | 'error'
  progressText: '',
  errorText: '',
  fromCache: false,
  lyricSource: '', // 'youtube-cc' | 'youtube-cc-auto' | 'lrclib' | 'netease' | 'custom'
  synced: false,
  userOffsetMs: 0,
  trackName: '',
  artistName: '',
  lrclibId: null,
  lines: []
};
let trackLoadSeq = 0;
let captionWaitResolvers = [];

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function getDefaultBoundsForMode(mode) {
  const settings = store.getSettings();
  const display = screen.getPrimaryDisplay();
  const wa = display.workArea;

  if (mode === 'full') {
    const saved = settings.fullBounds || {};
    const width = Math.max(340, saved.width || 460);
    const height = Math.max(360, saved.height || 640);
    const x = typeof saved.x === 'number' ? saved.x : Math.round(wa.x + wa.width - width - 28);
    const y = typeof saved.y === 'number' ? saved.y : Math.round(wa.y + (wa.height - height) / 2);
    return clampBoundsToScreen({ x, y, width, height });
  }

  const saved = settings.compactBounds || {};
  const width = Math.max(360, saved.width || 760);
  const height = Math.max(104, saved.height || 148);
  const x = typeof saved.x === 'number' ? saved.x : Math.round(wa.x + (wa.width - width) / 2);
  const y = typeof saved.y === 'number' ? saved.y : Math.round(wa.y + wa.height - height - 22);
  return clampBoundsToScreen({ x, y, width, height });
}

function clampBoundsToScreen(bounds) {
  const displays = screen.getAllDisplays();
  const matched =
    displays.find((d) => {
      const wa = d.workArea;
      return (
        bounds.x + bounds.width > wa.x + 40 &&
        bounds.x < wa.x + wa.width - 40 &&
        bounds.y + bounds.height > wa.y + 40 &&
        bounds.y < wa.y + wa.height - 40
      );
    }) || screen.getPrimaryDisplay();

  const wa = matched.workArea;
  const width = Math.min(bounds.width, wa.width);
  const height = Math.min(bounds.height, wa.height);
  const x = Math.max(wa.x, Math.min(bounds.x, wa.x + wa.width - width));
  const y = Math.max(wa.y, Math.min(bounds.y, wa.y + wa.height - height));
  return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
}

function persistCurrentBounds() {
  if (!mainWindow || mainWindow.isDestroyed() || isOverlayModalOpen) return;
  const bounds = mainWindow.getBounds();
  const mode = store.getSettings().mode;
  if (mode === 'full') {
    store.updateSettings({ fullBounds: bounds });
  } else {
    store.updateSettings({ compactBounds: bounds });
  }
}

function scheduleBoundsSave() {
  if (boundsSaveTimer) clearTimeout(boundsSaveTimer);
  boundsSaveTimer = setTimeout(persistCurrentBounds, 400);
}

function applyMode(nextMode) {
  const mode = nextMode === 'full' ? 'full' : 'compact';
  const prevMode = store.getSettings().mode;
  if (prevMode !== mode) {
    persistCurrentBounds();
  }
  isOverlayModalOpen = false;
  savedPreModalBounds = null;

  const updated = store.updateSettings({ mode });
  if (mainWindow && !mainWindow.isDestroyed()) {
    const targetBounds = getDefaultBoundsForMode(mode);
    if (mode === 'full') {
      mainWindow.setMinimumSize(340, 360);
    } else {
      mainWindow.setMinimumSize(360, 100);
    }
    mainWindow.setBounds(targetBounds, true);
  }
  sendToRenderer('settings:update', {
    settings: updated,
    cacheStats: store.getCacheStats()
  });
  updateTrayMenu();
  return updated;
}

function applyLocked(locked) {
  isLocked = Boolean(locked);
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (isLocked) {
      mainWindow.setIgnoreMouseEvents(true, { forward: true });
    } else {
      mainWindow.setIgnoreMouseEvents(false);
    }
  }
  sendToRenderer('lock:update', isLocked);
  updateTrayMenu();
  return isLocked;
}

function createMainWindow() {
  const settings = store.getSettings();
  const initialBounds = getDefaultBoundsForMode(settings.mode);
  const iconImg = nativeImage.createFromBuffer(generateTrayIconPng(64));

  mainWindow = new BrowserWindow({
    x: initialBounds.x,
    y: initialBounds.y,
    width: initialBounds.width,
    height: initialBounds.height,
    minWidth: settings.mode === 'full' ? 340 : 360,
    minHeight: settings.mode === 'full' ? 360 : 100,
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: true,
    alwaysOnTop: settings.alwaysOnTop,
    skipTaskbar: false,
    backgroundColor: '#00000000',
    icon: iconImg,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  if (settings.alwaysOnTop) {
    mainWindow.setAlwaysOnTop(true, 'screen-saver');
  }

  mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));

  mainWindow.on('move', scheduleBoundsSave);
  mainWindow.on('resize', scheduleBoundsSave);
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function updateTrayMenu() {
  if (!tray) return;
  const settings = store.getSettings();
  const isVisible = mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible();

  const template = [
    {
      label: currentTrackMeta
        ? `♪ ${currentTrackMeta.title}${currentTrackMeta.artist ? ' - ' + currentTrackMeta.artist : ''}`
        : '等待播放音樂...',
      enabled: false
    },
    { type: 'separator' },
    {
      label: isVisible ? '隱藏懸浮視窗 (Alt+Shift+H)' : '顯示懸浮視窗 (Alt+Shift+H)',
      click: () => toggleVisibility()
    },
    {
      label:
        settings.mode === 'compact'
          ? '切換為完整滾動面板 (Alt+Shift+M)'
          : '切換為極簡雙行懸浮條 (Alt+Shift+M)',
      click: () => applyMode(settings.mode === 'compact' ? 'full' : 'compact')
    },
    {
      label: isLocked ? '解除穿透鎖定 (Alt+Shift+L)' : '鎖定滑鼠穿透 (Alt+Shift+L)',
      type: 'checkbox',
      checked: isLocked,
      click: () => applyLocked(!isLocked)
    },
    { type: 'separator' },
    {
      label: '顯示假名注音（振り仮名）(Alt+Shift+F)',
      type: 'checkbox',
      checked: settings.showFurigana,
      click: () => {
        const updated = store.updateSettings({ showFurigana: !settings.showFurigana });
        sendToRenderer('settings:update', {
          settings: updated,
          cacheStats: store.getCacheStats()
        });
        updateTrayMenu();
      }
    },
    {
      label: '顯示繁體中文翻譯',
      type: 'checkbox',
      checked: settings.showTranslation,
      click: () => {
        const updated = store.updateSettings({ showTranslation: !settings.showTranslation });
        sendToRenderer('settings:update', {
          settings: updated,
          cacheStats: store.getCacheStats()
        });
        updateTrayMenu();
      }
    },
    { type: 'separator' },
    {
      label: '結束程式',
      click: () => app.quit()
    }
  ];

  tray.setContextMenu(Menu.buildFromTemplate(template));
}

function createTray() {
  const icon = nativeImage.createFromBuffer(generateTrayIconPng(32));
  tray = new Tray(icon);
  tray.setToolTip('日文雙語懸浮歌詞 (agy)');
  tray.on('click', () => toggleVisibility());
  updateTrayMenu();
}

function toggleVisibility() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isVisible()) {
    mainWindow.hide();
  } else {
    mainWindow.show();
    if (store.getSettings().alwaysOnTop) {
      mainWindow.setAlwaysOnTop(true, 'screen-saver');
    }
  }
  updateTrayMenu();
}

function registerShortcuts() {
  globalShortcut.register('Alt+Shift+M', () => {
    const mode = store.getSettings().mode;
    applyMode(mode === 'compact' ? 'full' : 'compact');
  });
  globalShortcut.register('Alt+Shift+L', () => {
    applyLocked(!isLocked);
  });
  globalShortcut.register('Alt+Shift+H', () => {
    toggleVisibility();
  });
  globalShortcut.register('Alt+Shift+F', () => {
    const settings = store.getSettings();
    const updated = store.updateSettings({ showFurigana: !settings.showFurigana });
    sendToRenderer('settings:update', {
      settings: updated,
      cacheStats: store.getCacheStats()
    });
    updateTrayMenu();
  });
}

/**
 * Translate a loaded track result via local agy CLI in progressive waves and persist to cache.
 */
async function runTranslationPipeline(seq, trackHash, trackMeta, lyricRecord) {
  const startPosMs =
    (latestMediaPayload.active ? latestMediaPayload.active.positionMs : 0) +
    (lyricRecord.userOffsetMs || 0);
  const startIndex = Math.max(0, findActiveLineIndex(lyricRecord.lines, startPosMs));

  currentLyricState = {
    trackHash,
    status: 'translating',
    progressText: 'agy 翻譯與標注假名中...',
    errorText: '',
    fromCache: false,
    lyricSource: lyricRecord.source || '',
    synced: lyricRecord.synced,
    userOffsetMs: lyricRecord.userOffsetMs || 0,
    trackName: lyricRecord.trackName || trackMeta.title,
    artistName: lyricRecord.artistName || trackMeta.artist,
    lrclibId: lyricRecord.lrclibId || null,
    lines: lyricRecord.lines
  };
  sendToRenderer('lyrics:update', currentLyricState);

  const applyMapToLines = (map) => {
    return lyricRecord.lines.map((line) => {
      const hit = map.get((line.text || '').trim());
      if (!hit) return line;
      return {
        ...line,
        furigana: hit.furigana,
        zh: hit.zh
      };
    });
  };

  try {
    const fullMap = await translator.translateSong({
      title: lyricRecord.trackName || trackMeta.title,
      artist: lyricRecord.artistName || trackMeta.artist,
      lines: lyricRecord.lines,
      startIndex,
      onPartial: (partialMap, { wave, totalWaves }) => {
        if (seq !== trackLoadSeq) return;
        lyricRecord.lines = applyMapToLines(partialMap);
        currentLyricState = {
          ...currentLyricState,
          status: wave < totalWaves ? 'translating' : 'ready',
          progressText: wave < totalWaves ? `agy 翻譯中 (${wave}/${totalWaves})` : '',
          lines: lyricRecord.lines
        };
        sendToRenderer('lyrics:update', currentLyricState);
      }
    });

    if (seq !== trackLoadSeq || fullMap === null) {
      return;
    }

    lyricRecord.lines = applyMapToLines(fullMap);
    store.saveCachedTrack(trackHash, {
      title: trackMeta.title,
      artist: trackMeta.artist,
      trackName: lyricRecord.trackName || trackMeta.title,
      artistName: lyricRecord.artistName || trackMeta.artist,
      duration: lyricRecord.duration || 0,
      lrclibId: lyricRecord.lrclibId || null,
      source: lyricRecord.source || '',
      synced: lyricRecord.synced,
      userOffsetMs: lyricRecord.userOffsetMs || 0,
      model: store.getSettings().model,
      translated: true,
      lines: lyricRecord.lines
    });

    currentLyricState = {
      ...currentLyricState,
      status: 'ready',
      progressText: '',
      errorText: '',
      fromCache: false,
      lines: lyricRecord.lines
    };
    sendToRenderer('lyrics:update', currentLyricState);
    sendToRenderer('settings:update', {
      settings: store.getSettings(),
      cacheStats: store.getCacheStats()
    });
  } catch (err) {
    if (seq !== trackLoadSeq) return;
    currentLyricState = {
      ...currentLyricState,
      status: 'error',
      progressText: '',
      errorText: err && err.message ? err.message : 'agy 翻譯失敗'
    };
    sendToRenderer('lyrics:update', currentLyricState);
  }
}

function computeMediaTrackHash(media) {
  if (!media) return '';
  // Include BOTH videoId and title so a transient SPA title update can never poison a videoId cache key.
  // For Apple Music Web, share title+artist cache with Apple Music Desktop App!
  if (media.timelineMode === 'bridge' && media.source !== 'apple-music-web' && media.videoId) {
    return store.makeTrackHash(`yt:${media.videoId}`, media.title || '');
  }
  if (!media.title && !media.artist) return '';
  return store.makeTrackHash(media.title, media.artist);
}

function waitForBridgeCaptions(videoId, maxWaitMs = 700) {
  const cur = bridge.getFreshState();
  if (cur && cur.videoId === videoId && (cur.manualCaptions || cur.autoCaptions)) {
    return Promise.resolve(cur);
  }
  return new Promise((resolve) => {
    const entry = {
      videoId,
      resolve: (state) => {
        clearTimeout(timer);
        resolve(state);
      }
    };
    const timer = setTimeout(() => {
      captionWaitResolvers = captionWaitResolvers.filter((r) => r !== entry);
      resolve(bridge.getFreshState());
    }, maxWaitMs);
    captionWaitResolvers.push(entry);
  });
}

function toYouTubeCaptionRecord(media, captionObj, isAuto) {
  return {
    lrclibId: `ytcc:${media.videoId}${isAuto ? ':auto' : ''}`,
    source: isAuto ? 'youtube-cc-auto' : 'youtube-cc',
    trackName: media.title || '',
    artistName: media.artist || '',
    synced: true,
    userOffsetMs: 0,
    lines: captionObj.lines.map((l) => ({
      id: l.id,
      timeMs: l.timeMs,
      text: l.text,
      furigana: '',
      zh: ''
    }))
  };
}

/**
 * Triggered whenever active media (YouTube Bridge or Windows SMTC) switches to a different song.
 */
async function handleTrackChanged(media, { forceRetranslate = false } = {}) {
  const seq = ++trackLoadSeq;
  translator.cancelCurrent();

  if (!media || (!media.title && !media.artist && !media.videoId)) {
    currentTrackHash = '';
    currentTrackMeta = null;
    currentLyricState = {
      trackHash: '',
      status: 'idle',
      progressText: '',
      errorText: '',
      fromCache: false,
      lyricSource: '',
      synced: false,
      userOffsetMs: 0,
      trackName: '',
      artistName: '',
      lrclibId: null,
      lines: []
    };
    sendToRenderer('lyrics:update', currentLyricState);
    updateTrayMenu();
    return;
  }

  const trackHash = computeMediaTrackHash(media);
  currentTrackHash = trackHash;
  currentTrackMeta = {
    title: media.title,
    artist: media.artist,
    album: media.album || '',
    durationMs: media.durationMs || 0,
    appLabel: media.appLabel || '',
    videoId: media.videoId || '',
    url: media.url || ''
  };
  updateTrayMenu();

  // Check local disk cache first
  const cached = store.getCachedTrack(trackHash);
  if (!forceRetranslate && cached && cached.translated && Array.isArray(cached.lines) && cached.lines.length > 0) {
    if (cached.duration > 0) {
      smtc.calibrateTrackDuration(cached.duration * 1000);
    }
    currentLyricState = {
      trackHash,
      status: 'ready',
      progressText: '',
      errorText: '',
      fromCache: true,
      lyricSource: cached.source || '',
      synced: Boolean(cached.synced),
      userOffsetMs: cached.userOffsetMs || 0,
      trackName: cached.trackName || media.title,
      artistName: cached.artistName || media.artist,
      lrclibId: cached.lrclibId || null,
      lines: cached.lines
    };
    sendToRenderer('lyrics:update', currentLyricState);
    return;
  }

  // If force retranslate and we already have lines loaded, reuse existing lines directly
  if (forceRetranslate && currentLyricState.trackHash === trackHash && currentLyricState.lines.length > 0) {
    const resetLines = currentLyricState.lines.map((l) => ({
      ...l,
      furigana: '',
      zh: ''
    }));
    await runTranslationPipeline(seq, trackHash, currentTrackMeta, {
      lrclibId: currentLyricState.lrclibId,
      source: currentLyricState.lyricSource,
      trackName: currentLyricState.trackName,
      artistName: currentLyricState.artistName,
      synced: currentLyricState.synced,
      userOffsetMs: currentLyricState.userOffsetMs || 0,
      lines: resetLines
    });
    return;
  }

  // Otherwise load lyrics: for YouTube Bridge, wait briefly for exact-timed YouTube Japanese CC first
  currentLyricState = {
    trackHash,
    status: 'loading_lyrics',
    progressText: media.timelineMode === 'bridge' ? '讀取 YouTube 字幕與歌詞庫...' : '正在搜尋同步歌詞...',
    errorText: '',
    fromCache: false,
    lyricSource: '',
    synced: false,
    userOffsetMs: cached ? cached.userOffsetMs || 0 : 0,
    trackName: media.title,
    artistName: media.artist,
    lrclibId: null,
    lines: []
  };
  sendToRenderer('lyrics:update', currentLyricState);

  let bridgeSnapshot = null;
  if (media.timelineMode === 'bridge' && media.videoId) {
    bridgeSnapshot = await waitForBridgeCaptions(media.videoId, 750);
    if (seq !== trackLoadSeq) return;

    // Priority 1 on YouTube: human-authored Japanese CC captions (100% millisecond-exact for this MV/cover!)
    if (
      bridgeSnapshot &&
      bridgeSnapshot.videoId === media.videoId &&
      bridgeSnapshot.manualCaptions &&
      bridgeSnapshot.manualCaptions.lines.length >= 4
    ) {
      const ytRecord = toYouTubeCaptionRecord(media, bridgeSnapshot.manualCaptions, false);
      ytRecord.userOffsetMs = cached ? cached.userOffsetMs || 0 : 0;
      await runTranslationPipeline(seq, trackHash, currentTrackMeta, ytRecord);
      return;
    }
  }

  // Priority 2: dual-engine LRCLIB + NetEase search
  let found = null;
  try {
    found = await fetchBestLyrics({
      title: media.title,
      artist: media.artist,
      album: media.album || '',
      durationMs: media.durationMs || 0
    });
  } catch (err) {
    if (seq !== trackLoadSeq) return;
    // Don't fail yet if YouTube auto-captions can still rescue us
    found = null;
    if (!bridgeSnapshot || !bridgeSnapshot.autoCaptions) {
      currentLyricState = {
        ...currentLyricState,
        status: 'error',
        progressText: '',
        errorText: `歌詞搜尋失敗：${err.message}`
      };
      sendToRenderer('lyrics:update', currentLyricState);
      return;
    }
  }

  if (seq !== trackLoadSeq) return;

  if (found && found.best && found.best.lines.length > 0) {
    if (found.best.duration > 0) {
      smtc.calibrateTrackDuration(found.best.duration * 1000);
    }
    const record = {
      ...found.best,
      userOffsetMs: cached ? cached.userOffsetMs || 0 : 0
    };
    await runTranslationPipeline(seq, trackHash, currentTrackMeta, record);
    return;
  }

  // Priority 3 on YouTube: fallback to auto-generated Japanese CC captions if lyric DBs had nothing
  const latestBridge = bridge.getFreshState();
  if (
    media.timelineMode === 'bridge' &&
    latestBridge &&
    latestBridge.videoId === media.videoId &&
    latestBridge.autoCaptions &&
    latestBridge.autoCaptions.lines.length >= 3
  ) {
    const ytAutoRecord = toYouTubeCaptionRecord(media, latestBridge.autoCaptions, true);
    ytAutoRecord.userOffsetMs = cached ? cached.userOffsetMs || 0 : 0;
    await runTranslationPipeline(seq, trackHash, currentTrackMeta, ytAutoRecord);
    return;
  }

  currentLyricState = {
    ...currentLyricState,
    status: 'not_found',
    progressText: '',
    errorText: '',
    lines: []
  };
  sendToRenderer('lyrics:update', currentLyricState);
}

function applyPinnedTarget(target, reason = 'user') {
  if (!target) {
    pinnedTarget = null;
    bridge.setDesktopPinnedAppLabel(null);
    if (bridge.getPinnedTabId() !== null) {
      bridge.setPinnedTabId(null);
    }
    smtc.setPreferredSource(store.getSettings().preferredSource || 'auto');
  } else if (target.type === 'tab' && target.tabId !== null && target.tabId !== undefined) {
    pinnedTarget = {
      type: 'tab',
      tabId: target.tabId,
      label: target.label || '瀏覽器分頁'
    };
    bridge.setDesktopPinnedAppLabel(null);
    if (bridge.getPinnedTabId() !== target.tabId) {
      bridge.setPinnedTabId(target.tabId);
    }
    smtc.setPreferredSource(store.getSettings().preferredSource || 'auto');
  } else if (target.type === 'app' && target.appId) {
    pinnedTarget = {
      type: 'app',
      appId: target.appId,
      label: target.label || target.appId
    };
    bridge.setDesktopPinnedAppLabel(pinnedTarget.label);
    if (bridge.getPinnedTabId() !== null) {
      bridge.setPinnedTabId(null);
    }
    smtc.setPreferredSource(target.appId);
  } else if (target.type === 'track' && target.trackHash) {
    pinnedTarget = {
      type: 'track',
      trackHash: target.trackHash,
      title: target.title || '',
      artist: target.artist || '',
      appId: target.appId || '',
      label: target.label || `單曲：${target.title || '目前曲目'}`
    };
    bridge.setDesktopPinnedAppLabel(pinnedTarget.label);
    if (bridge.getPinnedTabId() !== null) {
      bridge.setPinnedTabId(null);
    }
    smtc.setPreferredSource(store.getSettings().preferredSource || 'auto');
  }

  sendToRenderer('pin:update', { pinnedTarget, reason });
  resolveAndDispatchMedia();
  return pinnedTarget;
}

// IPC Handlers
ipcMain.handle('app:get-initial-state', () => {
  return {
    settings: store.getSettings(),
    locked: isLocked,
    pinnedTarget,
    media: latestMediaPayload,
    lyrics: currentLyricState,
    cacheStats: store.getCacheStats()
  };
});

ipcMain.handle('bridge:set-pin', (_e, target) => {
  return applyPinnedTarget(target || null, 'user');
});

ipcMain.handle('app:update-settings', (_e, patch) => {
  const prev = store.getSettings();
  const updated = store.updateSettings(patch);

  if (patch.preferredSource !== undefined) {
    if (!pinnedTarget || pinnedTarget.type !== 'app') {
      smtc.setPreferredSource(updated.preferredSource);
    }
  }
  if (patch.model && patch.model !== prev.model) {
    translator.setModel(updated.model);
  }
  if (patch.alwaysOnTop !== undefined && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setAlwaysOnTop(Boolean(updated.alwaysOnTop), 'screen-saver');
  }

  sendToRenderer('settings:update', {
    settings: updated,
    cacheStats: store.getCacheStats()
  });
  updateTrayMenu();
  return updated;
});

ipcMain.handle('app:set-mode', (_e, mode) => applyMode(mode));
ipcMain.handle('app:set-locked', (_e, locked) => applyLocked(locked));

ipcMain.on('app:set-mouse-ignore', (_e, ignore) => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (!isLocked) {
    mainWindow.setIgnoreMouseEvents(false);
    return;
  }
  mainWindow.setIgnoreMouseEvents(Boolean(ignore), { forward: true });
});

ipcMain.handle('app:set-overlay-open', (_e, isOpen) => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const mode = store.getSettings().mode;
  if (mode !== 'compact') {
    isOverlayModalOpen = Boolean(isOpen);
    return;
  }

  if (isOpen && !isOverlayModalOpen) {
    isOverlayModalOpen = true;
    savedPreModalBounds = mainWindow.getBounds();
    const expandedHeight = Math.max(460, savedPreModalBounds.height);
    const expandedWidth = Math.max(540, savedPreModalBounds.width);
    const dy = expandedHeight - savedPreModalBounds.height;
    const target = clampBoundsToScreen({
      x: savedPreModalBounds.x,
      y: savedPreModalBounds.y - dy,
      width: expandedWidth,
      height: expandedHeight
    });
    mainWindow.setBounds(target, true);
  } else if (!isOpen && isOverlayModalOpen) {
    isOverlayModalOpen = false;
    if (savedPreModalBounds) {
      mainWindow.setBounds(clampBoundsToScreen(savedPreModalBounds), true);
      savedPreModalBounds = null;
    }
  }
});

ipcMain.on('app:hide-window', () => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.hide();
    updateTrayMenu();
  }
});

ipcMain.on('app:quit', () => app.quit());

ipcMain.handle('track:set-offset', (_e, offsetMs) => {
  const clamped = Math.max(-30000, Math.min(30000, Math.round(Number(offsetMs) || 0)));
  currentLyricState = {
    ...currentLyricState,
    userOffsetMs: clamped
  };
  if (currentTrackHash) {
    store.updateTrackOffset(currentTrackHash, clamped);
  }
  sendToRenderer('lyrics:update', currentLyricState);
  return clamped;
});

ipcMain.handle('track:retranslate', async () => {
  if (!latestMediaPayload.active) return false;
  await handleTrackChanged(latestMediaPayload.active, { forceRetranslate: true });
  return true;
});

ipcMain.handle('track:refresh', async () => {
  if (!latestMediaPayload.active) return false;
  await handleTrackChanged(latestMediaPayload.active, { forceRetranslate: false });
  return true;
});

ipcMain.handle('lyrics:search', async (_e, query) => {
  return await searchLyricsManual(query);
});

ipcMain.handle('lyrics:select-id', async (_e, id, metaHint) => {
  const fetched = await fetchLyricsById(id, metaHint || {});
  if (!fetched || fetched.lines.length === 0) {
    throw new Error('該筆歌詞沒有可用內容（可能是純音樂或未收錄歌詞）');
  }
  const seq = ++trackLoadSeq;
  translator.cancelCurrent();
  const trackMeta = currentTrackMeta || {
    title: fetched.trackName || 'Manual Track',
    artist: fetched.artistName || ''
  };
  const trackHash = currentTrackHash || store.makeTrackHash(trackMeta.title, trackMeta.artist);
  currentTrackHash = trackHash;
  const existing = store.getCachedTrack(trackHash);
  await runTranslationPipeline(seq, trackHash, trackMeta, {
    ...fetched,
    userOffsetMs: existing ? existing.userOffsetMs || 0 : 0
  });
  return true;
});

ipcMain.handle('lyrics:use-yt-captions', async () => {
  const bState = bridge.getFreshState();
  const cap = bState && (bState.manualCaptions || bState.autoCaptions);
  if (!bState || !cap || !cap.lines || cap.lines.length === 0) {
    throw new Error('這支 YouTube 影片目前沒有偵測到日文 CC 字幕');
  }
  const isAuto = !bState.manualCaptions;
  const seq = ++trackLoadSeq;
  translator.cancelCurrent();
  const trackHash = computeMediaTrackHash(bState);
  currentTrackHash = trackHash;
  currentTrackMeta = {
    title: bState.title,
    artist: bState.artist,
    album: '',
    durationMs: bState.durationMs || 0,
    appLabel: bState.appLabel,
    videoId: bState.videoId,
    url: bState.url
  };
  const ytRecord = toYouTubeCaptionRecord(bState, cap, isAuto);
  await runTranslationPipeline(seq, trackHash, currentTrackMeta, ytRecord);
  return true;
});

ipcMain.handle('lyrics:apply-custom', async (_e, rawText) => {
  const text = (rawText || '').trim();
  if (!text) throw new Error('請貼上歌詞內容');
  const parsedLrc = parseLrc(text);
  const parsed = parsedLrc.synced ? parsedLrc : parsePlainLyrics(text);
  if (parsed.lines.length === 0) throw new Error('無法解析歌詞內容');

  const seq = ++trackLoadSeq;
  translator.cancelCurrent();
  const trackMeta = currentTrackMeta || { title: '自訂歌詞', artist: '' };
  const trackHash = currentTrackHash || store.makeTrackHash(trackMeta.title, trackMeta.artist);
  currentTrackHash = trackHash;

  const record = {
    lrclibId: null,
    trackName: trackMeta.title,
    artistName: trackMeta.artist,
    synced: parsed.synced,
    userOffsetMs: 0,
    lines: parsed.lines.map((l) => ({
      id: l.id,
      timeMs: l.timeMs,
      text: l.text,
      furigana: '',
      zh: ''
    }))
  };
  await runTranslationPipeline(seq, trackHash, trackMeta, record);
  return true;
});

ipcMain.handle('cache:clear', () => {
  const removed = store.clearCache();
  sendToRenderer('settings:update', {
    settings: store.getSettings(),
    cacheStats: store.getCacheStats()
  });
  return { removed };
});

function isDedicatedMusicAppId(appId) {
  const low = (appId || '').toLowerCase();
  return (
    low.includes('applemusic') ||
    low.includes('music.apple.com') ||
    low.includes('apple.music') ||
    low.includes('spotify') ||
    low.includes('itunes') ||
    low.includes('cider')
  );
}

function resolveAndDispatchMedia() {
  const pref = store.getSettings().preferredSource || 'auto';
  const smtcActive = latestSmtcPayload.active;
  const bridgeState = bridge.getFreshState();

  let chosen = smtcActive;
  let freezeTrackSwitch = false;

  if (pinnedTarget && pinnedTarget.type === 'tab') {
    // Strictly lock onto the pinned browser tab (YouTube or Apple Music Web)
    chosen = bridgeState || null;
  } else if (pinnedTarget && pinnedTarget.type === 'app') {
    // Strictly lock onto the pinned dedicated desktop app (e.g. Apple Music):
    // If Apple Music is running as an Edge/Chrome PWA and the AppleMusicWebBridge has exact timing,
    // prefer the bridge's exact per-song duration & seek position; otherwise use SMTC!
    if (
      bridgeState &&
      bridgeState.source === 'apple-music-web' &&
      /applemusic|music\.apple\.com|apple\.music/i.test(pinnedTarget.appId || '') &&
      bridgeState.durationMs > 0 &&
      (!smtcActive || bridgeState.title === smtcActive.title)
    ) {
      chosen = bridgeState;
    } else {
      chosen = smtcActive || null;
    }
  } else if (pinnedTarget && pinnedTarget.type === 'track') {
    // Track-level lock (used when pinning a YouTube/browser song via SMTC without extension):
    // If browser bridge later connects for the exact same song title, seamlessly upgrade timeline;
    // if user switches to ANY other song/tab, freeze playback & NEVER switch translated lyrics!
    const matchesPinned = (cand) => {
      if (!cand) return false;
      const h = store.makeTrackHash(cand.title, cand.artist);
      return h === pinnedTarget.trackHash || (pinnedTarget.title && cand.title === pinnedTarget.title);
    };

    if (bridgeState && matchesPinned(bridgeState)) {
      chosen = bridgeState;
    } else if (smtcActive && matchesPinned(smtcActive)) {
      chosen = smtcActive;
    } else {
      // Another tab/song is playing — hold the pinned track frozen cleanly!
      freezeTrackSwitch = true;
      const prevActive = latestMediaPayload.active;
      chosen = {
        appId: pinnedTarget.appId || (prevActive && prevActive.appId) || 'PinnedTrack',
        appLabel: (prevActive && prevActive.appLabel) || '已鎖定曲目',
        source: (prevActive && prevActive.source) || '',
        tabId: null,
        title: pinnedTarget.title,
        artist: pinnedTarget.artist,
        album: '',
        url: '',
        videoId: '',
        status: 'Paused',
        isAd: false,
        positionMs: prevActive ? prevActive.positionMs : 0,
        durationMs: prevActive ? prevActive.durationMs : 0,
        anchorPosMs: prevActive ? prevActive.positionMs : 0,
        anchorTimeMs: Date.now(),
        playbackRate: 1.0,
        timelineMode: (prevActive && prevActive.timelineMode) || 'smtc',
        sampledAtMs: Date.now()
      };
    }
  } else {
    const bridgeAllowed =
      pref === 'auto' ||
      pref === 'YouTubeBridge' ||
      pref === 'YouTubeMusicBridge' ||
      pref === 'AppleMusicWebBridge' ||
      (pref === 'Apple Music' && bridgeState && bridgeState.source === 'apple-music-web') ||
      /edge|chrome|brave|firefox|opera/i.test(pref);

    if (bridgeState && bridgeAllowed) {
      const dedicatedSmtcPlaying =
        smtcActive && smtcActive.status === 'Playing' && isDedicatedMusicAppId(smtcActive.appId);

      if (bridgeState.isAd) {
        if (dedicatedSmtcPlaying) {
          chosen = smtcActive;
        } else {
          chosen = {
            ...bridgeState,
            status: 'Paused'
          };
        }
      } else if (dedicatedSmtcPlaying && bridgeState.status !== 'Playing') {
        chosen = smtcActive;
      } else if (
        bridgeState.status === 'Playing' ||
        !smtcActive ||
        !isDedicatedMusicAppId(smtcActive.appId)
      ) {
        chosen = bridgeState;
      }
    }
  }

  // Strip heavy caption arrays before broadcasting 3Hz ticks to renderer
  const activeForUi = chosen
    ? {
        appId: chosen.appId,
        appLabel: chosen.appLabel,
        source: chosen.source || '',
        tabId: chosen.tabId ?? null,
        trackHash: store.makeTrackHash(chosen.title, chosen.artist),
        isDedicatedMusicApp: isDedicatedMusicAppId(chosen.appId),
        isPinned: Boolean(pinnedTarget),
        title: chosen.title,
        artist: chosen.artist,
        album: chosen.album || '',
        url: chosen.url || '',
        videoId: chosen.videoId || '',
        status: chosen.status,
        isAd: Boolean(chosen.isAd),
        positionMs: chosen.positionMs,
        durationMs: chosen.durationMs,
        anchorPosMs: chosen.anchorPosMs,
        anchorTimeMs: chosen.anchorTimeMs,
        playbackRate: chosen.playbackRate || 1.0,
        timelineMode: chosen.timelineMode || 'smtc',
        hasYtManualCaptions: Boolean(chosen.manualCaptions && chosen.manualCaptions.lines.length),
        hasYtAutoCaptions: Boolean(chosen.autoCaptions && chosen.autoCaptions.lines.length),
        sampledAtMs: chosen.sampledAtMs
      }
    : null;

  const sessions = [...(latestSmtcPayload.sessions || [])];
  if (bridgeState) {
    sessions.unshift({
      appId: bridgeState.appId,
      appLabel: bridgeState.appLabel,
      title: bridgeState.title,
      artist: bridgeState.artist,
      status: bridgeState.status
    });
  }

  latestMediaPayload = { active: activeForUi, sessions };
  sendToRenderer('media:tick', latestMediaPayload);

  // Skip track switches while YouTube is playing an ad OR while track-level pin is holding lyrics frozen!
  if (freezeTrackSwitch || (activeForUi && activeForUi.isAd)) {
    return;
  }

  if (pinnedTarget && pinnedTarget.type === 'track') {
    // Keep current loaded lyrics strictly pinned (never switch to another song hash)
    return;
  }

  const nextHash = computeMediaTrackHash(activeForUi);
  if (nextHash !== currentTrackHash) {
    handleTrackChanged(activeForUi);
  }
}

// Wire SMTC updates
smtc.setPreferredSource(store.getSettings().preferredSource);
smtc.on('update', (payload) => {
  latestSmtcPayload = payload;
  resolveAndDispatchMedia();
});

// Wire Browser Bridge updates (exact YouTube video.currentTime + URL + CC captions)
bridge.on('update', (state) => {
  if (state && (state.manualCaptions || state.autoCaptions)) {
    const matched = captionWaitResolvers.filter((r) => r.videoId === state.videoId);
    if (matched.length > 0) {
      captionWaitResolvers = captionWaitResolvers.filter((r) => r.videoId !== state.videoId);
      matched.forEach((r) => r.resolve(state));
    }
  }
  resolveAndDispatchMedia();
});

bridge.on('pin-change', (pinnedTabId) => {
  if (pinnedTabId !== null && pinnedTabId !== undefined) {
    const st = bridge.getFreshState();
    const lbl = st && st.source === 'apple-music-web' ? 'Apple Music 網頁分頁' : 'YouTube 分頁';
    if (!pinnedTarget || pinnedTarget.type !== 'tab' || pinnedTarget.tabId !== pinnedTabId) {
      pinnedTarget = { type: 'tab', tabId: pinnedTabId, label: lbl };
      bridge.setDesktopPinnedAppLabel(null);
      smtc.setPreferredSource(store.getSettings().preferredSource || 'auto');
      sendToRenderer('pin:update', { pinnedTarget, reason: 'user' });
      resolveAndDispatchMedia();
    }
  } else if (pinnedTarget && pinnedTarget.type === 'tab') {
    pinnedTarget = null;
    sendToRenderer('pin:update', { pinnedTarget: null, reason: 'user' });
    resolveAndDispatchMedia();
  }
});

bridge.on('pinned-tab-closed', () => {
  if (pinnedTarget && pinnedTarget.type === 'tab') {
    pinnedTarget = null;
    sendToRenderer('pin:update', { pinnedTarget: null, reason: 'tab-closed' });
    resolveAndDispatchMedia();
  }
});

bridge.on('error', () => {
  // Ignore EADDRINUSE silently if another service occupies port; SMTC continues working normally
});

app.on('second-instance', () => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.show();
    mainWindow.focus();
  }
});

app.whenReady().then(() => {
  createMainWindow();
  createTray();
  registerShortcuts();
  bridge.start();
  smtc.start();
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  bridge.stop();
  smtc.stop();
  translator.disposeWorker();
  persistCurrentBounds();
});

app.on('window-all-closed', () => {
  app.quit();
});
