'use strict';

/**
 * Runs in Apple Music Web / Edge PWA MAIN world to read exact live playback state
 * from Apple's MusicKit JS instance (currentPlaybackTime, duration, nowPlayingItem).
 */
(function () {
  if (window.__agyAppleMusicHookInstalled) return;
  window.__agyAppleMusicHookInstalled = true;

  function readMusicKitState() {
    try {
      const mk = window.MusicKit && typeof window.MusicKit.getInstance === 'function'
        ? window.MusicKit.getInstance()
        : null;
      if (!mk) return null;

      const item = mk.nowPlayingItem || (mk.player && mk.player.nowPlayingItem) || null;
      const attrs = (item && item.attributes) || {};
      const title = attrs.name || (item && item.title) || '';
      const artist = attrs.artistName || (item && item.artistName) || '';
      const album = attrs.albumName || (item && item.albumName) || '';

      const curSec = Number(mk.currentPlaybackTime ?? (mk.player && mk.player.currentPlaybackTime));
      const durSec = Number(
        mk.currentPlaybackDuration ??
          (mk.player && mk.player.currentPlaybackDuration) ??
          (attrs.durationInMillis ? attrs.durationInMillis / 1000 : 0)
      );
      const pbState = mk.playbackState ?? (mk.player && mk.player.playbackState);
      const isPlaying = Boolean(
        mk.isPlaying ??
          (mk.player && mk.player.isPlaying) ??
          pbState === 2
      );

      if (!title) return null;
      return {
        title: String(title).trim(),
        artist: String(artist || '').trim(),
        album: String(album || '').trim(),
        positionMs: Number.isFinite(curSec) && curSec >= 0 ? Math.round(curSec * 1000) : 0,
        durationMs: Number.isFinite(durSec) && durSec > 0 ? Math.round(durSec * 1000) : 0,
        status: isPlaying ? 'Playing' : 'Paused'
      };
    } catch {
      return null;
    }
  }

  setInterval(() => {
    const state = readMusicKitState();
    if (state) {
      window.postMessage({ type: 'AGY_APPLE_MUSIC_STATE', state }, '*');
    }
  }, 300);
})();
