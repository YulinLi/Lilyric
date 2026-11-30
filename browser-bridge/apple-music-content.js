'use strict';

/**
 * Isolated content script for Apple Music Web Player & Edge/Chrome PWA (https://music.apple.com/*).
 * Prefers exact MusicKit MAIN-world playback telemetry, with DOM/MediaSession fallback.
 */
(function () {
  let latestMkState = null;
  let latestMkAtMs = 0;
  let lastSliderTrack = '';
  let lastSliderPosMs = -1;
  let lastSliderMovedAtMs = 0;

  window.addEventListener('message', (ev) => {
    if (ev.source === window && ev.data && ev.data.type === 'AGY_APPLE_MUSIC_STATE' && ev.data.state) {
      latestMkState = ev.data.state;
      latestMkAtMs = Date.now();
    }
  });

  function queryDeep(root, selector) {
    if (!root) return null;
    try {
      const direct = root.querySelector(selector);
      if (direct) return direct;
    } catch {
      // ignore
    }
    const all = root.querySelectorAll('*');
    for (const el of all) {
      if (el.shadowRoot) {
        const hit = queryDeep(el.shadowRoot, selector);
        if (hit) return hit;
      }
    }
    return null;
  }

  function findMediaElement() {
    const direct = document.querySelector('audio, video');
    if (direct && (direct.duration > 0 || !direct.paused)) return direct;
    return queryDeep(document, 'audio') || queryDeep(document, 'video');
  }

  function readMetadata() {
    let title = '';
    let artist = '';
    let album = '';

    try {
      const ms = navigator.mediaSession && navigator.mediaSession.metadata;
      if (ms && ms.title) {
        title = ms.title.trim();
        artist = (ms.artist || '').trim();
        album = (ms.album || '').trim();
      }
    } catch {
      // ignore
    }

    if (!title) {
      const lcd = queryDeep(document, 'amp-lcd');
      const scope = (lcd && lcd.shadowRoot) || document;
      const titleNode = queryDeep(
        scope,
        '.lcd-meta__primary, [data-testid="lcd-song-name"], .web-chrome-playback-lcd__song-name-scroll-inner-text-wrapper'
      );
      const subNode = queryDeep(
        scope,
        '.lcd-meta__secondary, [data-testid="lcd-artist-name"], .web-chrome-playback-lcd__sub-copy-scroll-inner-text-wrapper'
      );
      if (titleNode) title = (titleNode.textContent || '').trim();
      if (subNode) {
        const parts = (subNode.textContent || '').split(/\s*[—–-]\s*/);
        artist = (parts[0] || '').trim();
        if (parts[1]) album = parts.slice(1).join(' - ').trim();
      }
    }

    return { title, artist, album };
  }

  function readSliderFallback() {
    const slider = queryDeep(
      document,
      'input[type="range"][aria-label*="progress" i], input[type="range"][aria-label*="time" i], input[type="range"][aria-label*="進度"], input[type="range"][aria-label*="時間"]'
    );
    if (!slider) return null;
    const max = parseFloat(slider.max || slider.getAttribute('aria-valuemax') || '0');
    const val = parseFloat(slider.value || slider.getAttribute('aria-valuenow') || '0');
    if (max > 1) {
      const scale = max > 10000 ? 1 : 1000;
      return {
        positionMs: Math.max(0, Math.round(val * scale)),
        durationMs: Math.max(0, Math.round(max * scale))
      };
    }
    return null;
  }

  function sendState() {
    // Priority 1: Exact MusicKit JS instance telemetry (works even when <audio> is detached)
    if (latestMkState && Date.now() - latestMkAtMs < 2000 && latestMkState.title) {
      const payload = {
        source: 'apple-music-web',
        url: window.location.href,
        videoId: `${latestMkState.title}::${latestMkState.artist}`,
        title: latestMkState.title,
        artist: latestMkState.artist,
        album: latestMkState.album,
        status: latestMkState.status,
        isAd: false,
        positionMs: latestMkState.positionMs,
        durationMs: latestMkState.durationMs,
        playbackRate: 1.0
      };
      try {
        chrome.runtime.sendMessage({ type: 'BRIDGE_STATE', payload }, () => {
          void chrome.runtime.lastError;
        });
      } catch {
        // ignore
      }
      return;
    }

    // Priority 2: Slider DOM telemetry (always per-song 0..duration, unlike MSE <audio>.currentTime!)
    const meta = readMetadata();
    if (!meta.title) return;

    const mediaEl = findMediaElement();
    const slider = readSliderFallback();
    let positionMs = 0;
    let durationMs = 0;
    let status = 'Paused';
    let playbackRate = 1.0;
    let hasTiming = false;

    if (slider && slider.durationMs > 0) {
      positionMs = slider.positionMs;
      durationMs = slider.durationMs;
      hasTiming = true;
      const trackSig = `${meta.title}::${meta.artist}`;
      if (trackSig !== lastSliderTrack) {
        lastSliderTrack = trackSig;
        lastSliderPosMs = positionMs;
        lastSliderMovedAtMs = Date.now();
      } else if (positionMs !== lastSliderPosMs) {
        lastSliderPosMs = positionMs;
        lastSliderMovedAtMs = Date.now();
      }
      // Detect Playing reliably from <audio>.paused, MediaSession, OR advancing slider!
      const audioPlaying = Boolean(mediaEl && !mediaEl.paused && !mediaEl.ended);
      const msPlaying = Boolean(navigator.mediaSession && navigator.mediaSession.playbackState === 'playing');
      const sliderAdvancing = Date.now() - lastSliderMovedAtMs < 2200;
      if (audioPlaying || msPlaying || sliderAdvancing) {
        status = 'Playing';
      }
    } else if (mediaEl && Number.isFinite(mediaEl.duration) && mediaEl.duration > 0) {
      positionMs = Math.max(0, Math.round((mediaEl.currentTime || 0) * 1000));
      durationMs = Math.round(mediaEl.duration * 1000);
      status = !mediaEl.paused && !mediaEl.ended ? 'Playing' : 'Paused';
      playbackRate = Number.isFinite(mediaEl.playbackRate) ? mediaEl.playbackRate : 1.0;
      hasTiming = true;
    }

    // Do not send a zero-timing bridge packet that could override valid Windows SMTC timestamps
    if (!hasTiming) return;

    const payload = {
      source: 'apple-music-web',
      url: window.location.href,
      videoId: `${meta.title}::${meta.artist}`,
      title: meta.title,
      artist: meta.artist,
      album: meta.album,
      status,
      isAd: false,
      positionMs,
      durationMs,
      playbackRate
    };

    try {
      chrome.runtime.sendMessage({ type: 'BRIDGE_STATE', payload }, () => {
        void chrome.runtime.lastError;
      });
    } catch {
      // ignore
    }
  }

  setInterval(sendState, 350);

  window.addEventListener('beforeunload', () => {
    try {
      chrome.runtime.sendMessage({ type: 'BRIDGE_DISCONNECT' });
    } catch {
      // ignore
    }
  });
})();
