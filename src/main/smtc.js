'use strict';

const { EventEmitter } = require('events');
const { spawn } = require('child_process');
const path = require('path');

function isAppleMusicAppId(appId) {
  const lower = (appId || '').toLowerCase();
  return (
    lower.includes('applemusic') ||
    lower.includes('music.apple.com') ||
    lower.includes('apple.music')
  );
}

/**
 * Friendly display names for common Windows AUMIDs.
 */
function formatAppLabel(appId) {
  if (!appId) return '未知播放器';
  const lower = appId.toLowerCase();
  if (isAppleMusicAppId(lower)) return 'Apple Music';
  if (lower.includes('itunes')) return 'iTunes';
  if (lower.includes('cider')) return 'Cider';
  if (lower.includes('spotify')) return 'Spotify';
  if (lower.includes('msedge')) return 'Microsoft Edge';
  if (lower.includes('chrome')) return 'Google Chrome';
  if (lower.includes('firefox')) return 'Firefox';
  if (lower.includes('brave')) return 'Brave';
  if (lower.includes('opera')) return 'Opera';
  if (lower.includes('vlc')) return 'VLC';
  if (lower.includes('foobar')) return 'foobar2000';
  if (lower.includes('musicbee')) return 'MusicBee';
  if (lower.includes('potplayer')) return 'PotPlayer';
  return appId.split('!')[0].split('.').pop() || appId;
}

function isDedicatedMusicApp(appId) {
  const lower = (appId || '').toLowerCase();
  return (
    isAppleMusicAppId(lower) ||
    lower.includes('spotify') ||
    lower.includes('itunes') ||
    lower.includes('cider') ||
    lower.includes('foobar') ||
    lower.includes('musicbee')
  );
}

/**
 * Picks the best active media session from the SMTC list according to user preference.
 */
function selectActiveSession(sessions, preferredSource = 'auto', previousAppId = '') {
  if (!Array.isArray(sessions) || sessions.length === 0) return null;

  const valid = sessions.filter((s) => s && (s.title || s.artist));
  if (valid.length === 0) return null;

  if (preferredSource && preferredSource !== 'auto') {
    const pinned = valid.find((s) => s.appId === preferredSource);
    if (pinned) return pinned;
    const pinnedByLabel = valid.find(
      (s) => formatAppLabel(s.appId).toLowerCase() === preferredSource.toLowerCase()
    );
    if (pinnedByLabel) return pinnedByLabel;
    return null;
  }

  const playing = valid.filter((s) => s.status === 'Playing');
  if (playing.length === 1) return playing[0];
  if (playing.length > 1) {
    const dedicated = playing.find((s) => isDedicatedMusicApp(s.appId));
    if (dedicated) return dedicated;
    const current = playing.find((s) => s.isCurrent);
    if (current) return current;
    const prev = playing.find((s) => s.appId === previousAppId);
    if (prev) return prev;
    return playing[0];
  }

  const prev = valid.find((s) => s.appId === previousAppId);
  if (prev) return prev;
  const dedicated = valid.find((s) => isDedicatedMusicApp(s.appId));
  if (dedicated) return dedicated;
  const current = valid.find((s) => s.isCurrent);
  return current || valid[0];
}

/**
 * Stateful, pause-aware playback clock that works reliably BOTH when SMTC reports
 * live TimelineProperties (Edge/Chrome/Spotify/UIA) AND when an app omits them
 * (e.g. Apple Music Windows App when minimized, where Position stays 0).
 */
class PlaybackClock {
  constructor() {
    this.trackKey = '';
    this.elapsedMs = 0;
    this.lastTickMs = 0;
    this.lastStatus = 'Stopped';
  }

  update(active, nowMs) {
    const trackKey = `${active.appId}::${active.title}::${active.artist}`;
    const rate = typeof active.playbackRate === 'number' && active.playbackRate > 0 ? active.playbackRate : 1.0;

    if (trackKey !== this.trackKey) {
      this.trackKey = trackKey;
      this.elapsedMs = 0;
      this.lastTickMs = nowMs;
      this.lastStatus = active.status;
    }

    const hasValidSmtcTimestamp =
      active.timelineSource !== 'none' &&
      active.lastUpdatedMs > 0 &&
      nowMs - active.lastUpdatedMs >= -2000 &&
      nowMs - active.lastUpdatedMs < 3600000 &&
      (active.positionMs > 0 || active.durationMs > 0);

    let timelineMode = active.timelineSource === 'uia' ? 'uia' : 'smtc';
    let anchorPosMs = 0;
    let anchorTimeMs = nowMs;
    let computedPosMs = 0;

    if (hasValidSmtcTimestamp) {
      if (active.status === 'Playing') {
        anchorPosMs = active.positionMs;
        anchorTimeMs = active.lastUpdatedMs;
        computedPosMs = anchorPosMs + Math.max(0, nowMs - anchorTimeMs) * rate;
      } else {
        // Paused/Stopped: if SMTC still holds a valid non-zero position use it; otherwise hold our last known elapsedMs
        computedPosMs = active.positionMs > 0 ? active.positionMs : this.elapsedMs;
        anchorPosMs = computedPosMs;
        anchorTimeMs = nowMs;
      }
      this.elapsedMs = computedPosMs;
      this.lastTickMs = nowMs;
      this.lastStatus = active.status;
    } else {
      // Fallback pause-aware stopwatch (never resets to 0 on pause or jumps on resume!)
      timelineMode = 'estimated';
      if (active.status === 'Playing') {
        if (this.lastStatus === 'Playing') {
          this.elapsedMs += Math.max(0, nowMs - this.lastTickMs) * rate;
        }
        anchorPosMs = this.elapsedMs;
        anchorTimeMs = nowMs;
        computedPosMs = this.elapsedMs;
      } else {
        // Freeze smoothly at current elapsedMs when paused
        anchorPosMs = this.elapsedMs;
        anchorTimeMs = nowMs;
        computedPosMs = this.elapsedMs;
      }
      this.lastTickMs = nowMs;
      this.lastStatus = active.status;
    }

    if (active.durationMs > 0) {
      computedPosMs = Math.min(computedPosMs, active.durationMs);
      this.elapsedMs = Math.min(this.elapsedMs, active.durationMs);
    }
    computedPosMs = Math.max(0, Math.round(computedPosMs));

    return {
      positionMs: computedPosMs,
      anchorPosMs: Math.max(0, Math.round(anchorPosMs)),
      anchorTimeMs,
      playbackRate: rate,
      timelineMode
    };
  }
}

class SmtcWatcher extends EventEmitter {
  constructor({ intervalMs = 350 } = {}) {
    super();
    this.intervalMs = intervalMs;
    this.proc = null;
    this.stopped = false;
    this.restartTimer = null;
    this.preferredSource = 'auto';
    this.lastAppId = '';
    this.clock = new PlaybackClock();
  }

  setPreferredSource(source) {
    this.preferredSource = source || 'auto';
  }

  start() {
    this.stopped = false;
    this._spawn();
  }

  stop() {
    this.stopped = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.proc) {
      try {
        this.proc.kill();
      } catch {
        // ignore
      }
      this.proc = null;
    }
  }

  _spawn() {
    if (this.stopped) return;
    const scriptPath = path.join(__dirname, 'smtc-bridge.ps1');

    this.proc = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        scriptPath,
        '-IntervalMs',
        String(this.intervalMs)
      ],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      }
    );

    let buffer = '';
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        this._handleLine(line);
      }
    });

    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (chunk) => {
      const msg = chunk.trim();
      if (msg) {
        this.emit('debug', `[SMTC stderr] ${msg}`);
      }
    });

    this.proc.on('close', (code) => {
      this.proc = null;
      if (!this.stopped) {
        this.emit('debug', `[SMTC] Bridge exited with code ${code}; restarting in 2s`);
        this.restartTimer = setTimeout(() => this._spawn(), 2000);
      }
    });
  }

  _handleLine(line) {
    let data;
    try {
      data = JSON.parse(line);
    } catch {
      return;
    }

    if (data.error && !Array.isArray(data.sessions)) {
      this.emit('error', new Error(data.error));
      return;
    }

    const sessions = (data.sessions || []).map((s) => ({
      ...s,
      appLabel: formatAppLabel(s.appId)
    }));

    const active = selectActiveSession(sessions, this.preferredSource, this.lastAppId);
    const nowMs = Date.now();

    let state = null;
    if (active) {
      this.lastAppId = active.appId;
      const timing = this.clock.update(active, nowMs);

      state = {
        appId: active.appId,
        appLabel: active.appLabel,
        title: active.title,
        artist: active.artist,
        album: active.album,
        status: active.status,
        positionMs: timing.positionMs,
        durationMs: active.durationMs,
        anchorPosMs: timing.anchorPosMs,
        anchorTimeMs: timing.anchorTimeMs,
        playbackRate: timing.playbackRate,
        timelineMode: timing.timelineMode,
        sampledAtMs: nowMs
      };
    }

    this.emit('update', {
      active: state,
      sessions: sessions.map((s) => ({
        appId: s.appId,
        appLabel: s.appLabel,
        title: s.title,
        artist: s.artist,
        status: s.status
      }))
    });
  }
}

module.exports = {
  SmtcWatcher,
  PlaybackClock,
  formatAppLabel,
  selectActiveSession
};
