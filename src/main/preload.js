'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('lyricApi', {
  getInitialState: () => ipcRenderer.invoke('app:get-initial-state'),
  updateSettings: (patch) => ipcRenderer.invoke('app:update-settings', patch),
  setMode: (mode) => ipcRenderer.invoke('app:set-mode', mode),
  setLocked: (locked) => ipcRenderer.invoke('app:set-locked', locked),
  setPinnedTarget: (target) => ipcRenderer.invoke('bridge:set-pin', target),
  setMouseIgnore: (ignore) => ipcRenderer.send('app:set-mouse-ignore', ignore),
  setOverlayOpen: (isOpen) => ipcRenderer.invoke('app:set-overlay-open', isOpen),
  hideWindow: () => ipcRenderer.send('app:hide-window'),
  quitApp: () => ipcRenderer.send('app:quit'),

  setOffset: (offsetMs) => ipcRenderer.invoke('track:set-offset', offsetMs),
  retranslate: () => ipcRenderer.invoke('track:retranslate'),
  searchLyrics: (query) => ipcRenderer.invoke('lyrics:search', query),
  selectLyricById: (id, metaHint) => ipcRenderer.invoke('lyrics:select-id', id, metaHint),
  useYouTubeCaptions: () => ipcRenderer.invoke('lyrics:use-yt-captions'),
  applyCustomLyrics: (rawText) => ipcRenderer.invoke('lyrics:apply-custom', rawText),
  clearCache: () => ipcRenderer.invoke('cache:clear'),
  refreshSmtc: () => ipcRenderer.invoke('track:refresh'),

  onMediaTick: (cb) => {
    const listener = (_e, payload) => cb(payload);
    ipcRenderer.on('media:tick', listener);
    return () => ipcRenderer.removeListener('media:tick', listener);
  },
  onLyricsUpdate: (cb) => {
    const listener = (_e, payload) => cb(payload);
    ipcRenderer.on('lyrics:update', listener);
    return () => ipcRenderer.removeListener('lyrics:update', listener);
  },
  onSettingsUpdate: (cb) => {
    const listener = (_e, payload) => cb(payload);
    ipcRenderer.on('settings:update', listener);
    return () => ipcRenderer.removeListener('settings:update', listener);
  },
  onLockUpdate: (cb) => {
    const listener = (_e, locked) => cb(locked);
    ipcRenderer.on('lock:update', listener);
    return () => ipcRenderer.removeListener('lock:update', listener);
  },
  onPinUpdate: (cb) => {
    const listener = (_e, payload) => cb(payload);
    ipcRenderer.on('pin:update', listener);
    return () => ipcRenderer.removeListener('pin:update', listener);
  }
});
