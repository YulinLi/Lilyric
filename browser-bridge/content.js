'use strict';

/**
 * Isolated content script on youtube.com and music.youtube.com.
 * Reads exact <video>.currentTime, ad state, URL, and metadata, then relays to background.js.
 */
(function () {
  const isYtMusic = window.location.hostname === 'music.youtube.com';

  let latestMeta = { videoId: '', title: '', author: '' };
  let latestCaptions = { videoId: '', captions: null, autoCaptions: null };
  let sentCaptionVideoId = '';
  let lastObservedVid = '';
  let lastSentVid = '';
  let lastSentTitle = '';
  let vidChangedAtMs = 0;
  let hookedVideo = null;

  function getVideoIdFromUrl() {
    try {
      const u = new URL(window.location.href);
      if (u.pathname === '/watch') return u.searchParams.get('v') || '';
      const shorts = u.pathname.match(/^\/shorts\/([^/?]+)/);
      if (shorts) return shorts[1];
    } catch {
      // ignore
    }
    return '';
  }

  function isAdPlaying() {
    return Boolean(document.querySelector('.ad-showing, .ad-interrupting'));
  }

  function readDomTitleAndArtist() {
    if (isYtMusic) {
      const titleEl = document.querySelector('ytmusic-player-bar .title');
      const bylineEl = document.querySelector('ytmusic-player-bar .byline');
      const title = titleEl ? titleEl.textContent.trim() : '';
      let artist = '';
      if (bylineEl) {
        artist = bylineEl.textContent.split('•')[0].trim();
      }
      return { title, artist };
    }

    const h1 =
      document.querySelector('h1.ytd-watch-metadata yt-formatted-string') ||
      document.querySelector('ytd-watch-metadata h1') ||
      document.querySelector('#title h1');
    const channel =
      document.querySelector('ytd-video-owner-renderer ytd-channel-name a') ||
      document.querySelector('#owner #channel-name a');

    let title = h1 ? h1.textContent.trim() : '';
    if (!title) {
      title = (document.title || '').replace(/\s*-\s*YouTube\s*$/i, '').replace(/^\(\d+\)\s*/, '').trim();
    }
    const artist = channel ? channel.textContent.trim() : '';
    return { title, artist };
  }

  function findMainVideo() {
    return (
      document.querySelector('video.html5-main-video') ||
      document.querySelector('video')
    );
  }

  function sendState(includeCaptionsIfAvailable = false) {
    const video = findMainVideo();
    const urlVid = getVideoIdFromUrl();
    const vid = urlVid || latestMeta.videoId;

    if (!video || (!vid && !isYtMusic)) {
      return;
    }

    // Track SPA videoId transitions so we never emit the previous video's stale DOM <h1> title
    if (vid && vid !== lastObservedVid) {
      lastObservedVid = vid;
      vidChangedAtMs = Date.now();
      window.postMessage({ type: 'AGY_LYRIC_REQUEST_SYNC' }, '*');
    }

    const domMeta = readDomTitleAndArtist();
    const usePageMeta = Boolean(latestMeta.videoId && latestMeta.videoId === vid && latestMeta.title);
    const title = usePageMeta ? latestMeta.title : domMeta.title;
    const artist = usePageMeta ? latestMeta.author : domMeta.artist;

    if (!title && !vid) return;

    // During a YouTube SPA navigation, DOM <h1> often still shows the OLD video's title for ~300-1200ms.
    // Wait briefly for verified movie_player metadata (or a changed DOM title) before sending the new videoId!
    if (
      !isYtMusic &&
      !usePageMeta &&
      lastSentVid &&
      vid !== lastSentVid &&
      title === lastSentTitle &&
      Date.now() - vidChangedAtMs < 2500
    ) {
      window.postMessage({ type: 'AGY_LYRIC_REQUEST_SYNC' }, '*');
      return;
    }

    lastSentVid = vid;
    lastSentTitle = title;

    const ad = isAdPlaying();
    const durationMs =
      Number.isFinite(video.duration) && video.duration > 0
        ? Math.round(video.duration * 1000)
        : 0;
    const positionMs =
      Number.isFinite(video.currentTime) && video.currentTime >= 0
        ? Math.round(video.currentTime * 1000)
        : 0;

    const payload = {
      source: isYtMusic ? 'youtube-music' : 'youtube',
      url: window.location.href,
      videoId: vid || `${title}::${artist}`,
      title,
      artist,
      status: !video.paused && !video.ended && video.readyState >= 2 ? 'Playing' : 'Paused',
      isAd: ad,
      positionMs,
      durationMs,
      playbackRate: Number.isFinite(video.playbackRate) ? video.playbackRate : 1.0
    };

    if (
      latestCaptions.videoId === vid &&
      (latestCaptions.captions || latestCaptions.autoCaptions) &&
      (includeCaptionsIfAvailable || sentCaptionVideoId !== vid)
    ) {
      payload.captions = latestCaptions.captions;
      payload.autoCaptions = latestCaptions.autoCaptions;
      sentCaptionVideoId = vid;
    }

    try {
      chrome.runtime.sendMessage({ type: 'BRIDGE_STATE', payload }, () => {
        void chrome.runtime.lastError;
      });
    } catch {
      // Extension context may have reloaded
    }
  }

  function attachVideoListeners(video) {
    if (!video || video === hookedVideo) return;
    hookedVideo = video;
    const events = ['play', 'pause', 'seeked', 'ratechange', 'loadedmetadata', 'ended'];
    for (const evt of events) {
      video.addEventListener(evt, () => sendState(false));
    }
  }

  // Listen for metadata & Japanese CC captions from page-hook.js (MAIN world)
  window.addEventListener('message', (ev) => {
    if (ev.source !== window || !ev.data) return;
    if (ev.data.type === 'AGY_LYRIC_VIDEO_META') {
      latestMeta = {
        videoId: ev.data.videoId || '',
        title: ev.data.title || '',
        author: ev.data.author || ''
      };
      sendState(false);
    } else if (ev.data.type === 'AGY_LYRIC_CAPTIONS') {
      latestCaptions = {
        videoId: ev.data.videoId || '',
        captions: ev.data.captions || null,
        autoCaptions: ev.data.autoCaptions || null
      };
      sentCaptionVideoId = '';
      sendState(true);
    }
  });

  // Immediate registration + high-precision heartbeat while playing
  setTimeout(() => {
    const video = findMainVideo();
    attachVideoListeners(video);
    sendState(false);
  }, 300);

  setInterval(() => {
    const video = findMainVideo();
    attachVideoListeners(video);
    if (!video) return;
    if (!video.paused && !video.ended) {
      sendState(false);
    }
  }, 250);

  setInterval(() => {
    const video = findMainVideo();
    if (video && (video.paused || video.ended)) {
      sendState(false);
    }
    window.postMessage({ type: 'AGY_LYRIC_REQUEST_SYNC' }, '*');
  }, 1200);

  window.addEventListener('beforeunload', () => {
    try {
      chrome.runtime.sendMessage({ type: 'BRIDGE_DISCONNECT' });
    } catch {
      // ignore
    }
  });
})();
