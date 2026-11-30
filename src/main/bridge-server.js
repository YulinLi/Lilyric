'use strict';

const http = require('http');
const { EventEmitter } = require('events');

const DEFAULT_BRIDGE_PORT = 17890;
const BRIDGE_HOST = '127.0.0.1';
const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2MB

/**
 * Clean & normalize YouTube caption cues into sorted lyric lines: [{ id, timeMs, text }].
 */
function normalizeYouTubeCaptions(rawLines) {
  if (!Array.isArray(rawLines) || rawLines.length === 0) return [];
  const sorted = rawLines
    .filter((item) => item && typeof item.timeMs === 'number' && !Number.isNaN(item.timeMs))
    .map((item) => ({
      timeMs: Math.max(0, Math.round(item.timeMs)),
      text: String(item.text || '')
        .replace(/\r?\n+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
    }))
    .filter((item) => {
      if (!item.text) return false;
      if (/^[\[\(（【]\s*(?:音楽|拍手|歓声|笑い|music|applause|laughter)\s*[\]\)）】]$/i.test(item.text)) {
        return false;
      }
      return true;
    })
    .sort((a, b) => a.timeMs - b.timeMs);

  const deduped = [];
  for (const line of sorted) {
    const prev = deduped[deduped.length - 1];
    if (prev && prev.text === line.text && Math.abs(line.timeMs - prev.timeMs) < 400) {
      continue;
    }
    deduped.push({
      id: deduped.length,
      timeMs: line.timeMs,
      text: line.text
    });
  }
  return deduped;
}

/**
 * Loopback-only HTTP server receiving live YouTube / browser playback telemetry
 * from the Edge/Chrome companion extension, with per-tab isolation and tab pinning.
 */
class BrowserBridgeServer extends EventEmitter {
  constructor({ port = DEFAULT_BRIDGE_PORT } = {}) {
    super();
    this.port = port;
    this.server = null;
    this.tabStates = new Map(); // Map<tabKey, { state, receivedAtMs }>
    this.pinnedTabId = null; // number | string | null
    this.desktopPinnedAppLabel = null; // non-null when desktop app pinned a native app (e.g. Apple Music)
    this.lastActiveTabKey = null;
    this.staleAfterMs = 4500;
  }

  setDesktopPinnedAppLabel(label) {
    this.desktopPinnedAppLabel = label || null;
  }

  start() {
    if (this.server) return;
    this.server = http.createServer((req, res) => this._handleRequest(req, res));
    this.server.on('error', (err) => {
      this.emit('error', err);
    });
    this.server.listen(this.port, BRIDGE_HOST, () => {
      this.emit('listening', { host: BRIDGE_HOST, port: this.port });
    });
  }

  stop() {
    if (this.server) {
      try {
        this.server.close();
      } catch {
        // ignore
      }
      this.server = null;
    }
  }

  _normalizeTabKey(tabId) {
    if (tabId === null || tabId === undefined || tabId === '') return '__default__';
    return String(tabId);
  }

  getPinnedTabId() {
    return this.pinnedTabId;
  }

  setPinnedTabId(tabId) {
    const nextPin = tabId === null || tabId === undefined || tabId === '' ? null : Number(tabId);
    const normalized = Number.isNaN(nextPin) ? String(tabId) : nextPin;
    if (this.pinnedTabId === normalized) {
      return this.pinnedTabId;
    }
    this.pinnedTabId = normalized;
    this.emit('pin-change', this.pinnedTabId);
    this.emit('update', this.getFreshState());
    return this.pinnedTabId;
  }

  listTabs(nowMs = Date.now()) {
    const out = [];
    for (const [key, entry] of this.tabStates.entries()) {
      const isPinned = this.pinnedTabId !== null && String(this.pinnedTabId) === key;
      // Keep pinned tab listed indefinitely; prune non-pinned tabs after 30s of silence
      if (!isPinned && nowMs - entry.receivedAtMs > 30000) {
        continue;
      }
      out.push({
        tabId: entry.state.tabId,
        title: entry.state.title,
        artist: entry.state.artist,
        status: entry.state.status,
        videoId: entry.state.videoId,
        pinned: isPinned
      });
    }
    return out;
  }

  getFreshState(nowMs = Date.now()) {
    // 1. Strict tab pin: return ONLY the pinned tab (never expire while tab remains open,
    //    because Chrome/Edge throttles paused background tab timers!)
    if (this.pinnedTabId !== null) {
      const pinKey = this._normalizeTabKey(this.pinnedTabId);
      const pinnedEntry = this.tabStates.get(pinKey);
      if (pinnedEntry) {
        return { ...pinnedEntry.state, isPinnedTab: true };
      }
      return null;
    }

    // 2. Unlocked mode: pick freshest actively Playing tab, else most recently updated fresh tab
    const freshEntries = [];
    for (const [key, entry] of this.tabStates.entries()) {
      if (nowMs - entry.receivedAtMs <= this.staleAfterMs) {
        freshEntries.push({ key, ...entry });
      }
    }
    if (freshEntries.length === 0) return null;

    const playing = freshEntries.filter((e) => e.state.status === 'Playing' && !e.state.isAd);
    if (playing.length === 1) {
      this.lastActiveTabKey = playing[0].key;
      return { ...playing[0].state, isPinnedTab: false };
    }
    if (playing.length > 1) {
      const keepPrev = playing.find((e) => e.key === this.lastActiveTabKey);
      const chosen = keepPrev || playing.sort((a, b) => b.receivedAtMs - a.receivedAtMs)[0];
      this.lastActiveTabKey = chosen.key;
      return { ...chosen.state, isPinnedTab: false };
    }

    const keepPrev = freshEntries.find((e) => e.key === this.lastActiveTabKey);
    const chosen = keepPrev || freshEntries.sort((a, b) => b.receivedAtMs - a.receivedAtMs)[0];
    this.lastActiveTabKey = chosen.key;
    return { ...chosen.state, isPinnedTab: false };
  }

  _sendJson(res, statusCode, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    });
    res.end(body);
  }

  _readJsonBody(req, callback) {
    let bytes = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        callback(null, text ? JSON.parse(text) : {});
      } catch (err) {
        callback(err);
      }
    });
  }

  _handleRequest(req, res) {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type'
      });
      res.end();
      return;
    }

    if (req.method === 'GET' && req.url === '/health') {
      const active = this.getFreshState();
      this._sendJson(res, 200, {
        ok: true,
        app: 'agy-bilingual-lyrics',
        connected: Boolean(active),
        pinnedTabId: this.pinnedTabId,
        desktopPinnedAppLabel: this.desktopPinnedAppLabel,
        activeTabId: active ? active.tabId : null,
        tabs: this.listTabs()
      });
      return;
    }

    if (req.method === 'POST' && req.url === '/bridge/pin') {
      this._readJsonBody(req, (err, payload) => {
        if (err) {
          this._sendJson(res, 400, { ok: false, error: err.message });
          return;
        }
        const pinned = this.setPinnedTabId(payload.tabId ?? null);
        this._sendJson(res, 200, { ok: true, pinnedTabId: pinned });
      });
      return;
    }

    if (req.method === 'POST' && req.url === '/bridge/state') {
      this._readJsonBody(req, (err, payload) => {
        if (err) {
          this._sendJson(res, 400, { ok: false, error: err.message });
          return;
        }
        this._processPayload(payload);
        this._sendJson(res, 200, { ok: true, pinnedTabId: this.pinnedTabId });
      });
      return;
    }

    this._sendJson(res, 404, { ok: false, error: 'Not found' });
  }

  _processPayload(payload) {
    if (!payload || typeof payload !== 'object') return;
    const nowMs = Date.now();
    const tabKey = this._normalizeTabKey(payload.tabId);

    // Tab closed or navigated away from YouTube
    if (payload.disconnected) {
      const wasPinned = this.pinnedTabId !== null && String(this.pinnedTabId) === tabKey;
      this.tabStates.delete(tabKey);
      if (this.lastActiveTabKey === tabKey) {
        this.lastActiveTabKey = null;
      }
      if (wasPinned) {
        this.pinnedTabId = null;
        this.emit('pin-change', null);
        this.emit('pinned-tab-closed');
      }
      this.emit('update', this.getFreshState(nowMs));
      return;
    }

    const prevEntry = this.tabStates.get(tabKey);
    const prevState = prevEntry ? prevEntry.state : null;
    const sameVideo = Boolean(prevState && payload.videoId && prevState.videoId === payload.videoId);

    let manualCaptions = sameVideo ? prevState.manualCaptions : null;
    let autoCaptions = sameVideo ? prevState.autoCaptions : null;

    if (payload.captions && Array.isArray(payload.captions.lines)) {
      const normalized = normalizeYouTubeCaptions(payload.captions.lines);
      if (normalized.length > 0) {
        if (payload.captions.isAuto) {
          autoCaptions = { lang: payload.captions.lang || 'ja', lines: normalized };
        } else {
          manualCaptions = { lang: payload.captions.lang || 'ja', lines: normalized };
        }
      }
    }
    if (payload.autoCaptions && Array.isArray(payload.autoCaptions.lines)) {
      const normalized = normalizeYouTubeCaptions(payload.autoCaptions.lines);
      if (normalized.length > 0) {
        autoCaptions = { lang: payload.autoCaptions.lang || 'ja', lines: normalized };
      }
    }

    const posMs = Math.max(0, Math.round(Number(payload.positionMs) || 0));
    const durMs = Math.max(0, Math.round(Number(payload.durationMs) || 0));
    const rate =
      typeof payload.playbackRate === 'number' && payload.playbackRate > 0.2 && payload.playbackRate <= 4
        ? payload.playbackRate
        : 1.0;

    const src = payload.source || 'youtube';
    const appId =
      src === 'apple-music-web'
        ? 'AppleMusicWebBridge'
        : src === 'youtube-music'
          ? 'YouTubeMusicBridge'
          : 'YouTubeBridge';
    const appLabel =
      src === 'apple-music-web'
        ? 'Apple Music 網頁版 (精準同步)'
        : src === 'youtube-music'
          ? 'YouTube Music (精準同步)'
          : 'YouTube (精準同步)';

    const state = {
      source: src,
      tabId: payload.tabId ?? null,
      appId,
      appLabel,
      url: String(payload.url || ''),
      videoId: String(payload.videoId || ''),
      title: String(payload.title || ''),
      artist: String(payload.artist || ''),
      album: String(payload.album || ''),
      status: payload.status === 'Playing' ? 'Playing' : 'Paused',
      isAd: Boolean(payload.isAd),
      positionMs: posMs,
      durationMs: durMs,
      anchorPosMs: posMs,
      anchorTimeMs: nowMs,
      playbackRate: rate,
      timelineMode: 'bridge',
      sampledAtMs: nowMs,
      manualCaptions,
      autoCaptions
    };

    this.tabStates.set(tabKey, { state, receivedAtMs: nowMs });

    // Only notify downstream if unlocked OR this update belongs to the pinned tab!
    const isPinnedMode = this.pinnedTabId !== null;
    if (!isPinnedMode || String(this.pinnedTabId) === tabKey) {
      this.emit('update', this.getFreshState(nowMs));
    }
  }
}

module.exports = {
  BrowserBridgeServer,
  normalizeYouTubeCaptions,
  DEFAULT_BRIDGE_PORT
};
