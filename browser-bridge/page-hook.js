'use strict';

/**
 * Runs in YouTube's MAIN world to read live movie_player.getPlayerResponse()
 * (exact videoDetails + official Japanese CC caption tracks) across SPA navigations.
 */
(function () {
  if (window.__agyLyricPageHookInstalled) return;
  window.__agyLyricPageHookInstalled = true;

  let lastFetchedVideoId = '';
  let lastMetaVideoId = '';
  let lastMetaTitle = '';
  let fetchInFlight = false;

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

  function getLivePlayerResponse() {
    try {
      const player = document.getElementById('movie_player');
      if (player && typeof player.getPlayerResponse === 'function') {
        const pr = player.getPlayerResponse();
        if (pr && pr.videoDetails) return pr;
      }
    } catch {
      // ignore
    }
    if (window.ytInitialPlayerResponse && window.ytInitialPlayerResponse.videoDetails) {
      return window.ytInitialPlayerResponse;
    }
    return null;
  }

  function parseJson3Captions(data) {
    if (!data || !Array.isArray(data.events)) return [];
    const lines = [];
    for (const ev of data.events) {
      if (!ev || typeof ev.tStartMs !== 'number' || !Array.isArray(ev.segs)) continue;
      const text = ev.segs
        .map((s) => (s && typeof s.utf8 === 'string' ? s.utf8 : ''))
        .join('')
        .replace(/\r?\n+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (!text) continue;
      lines.push({ timeMs: Math.round(ev.tStartMs), text });
    }
    return lines;
  }

  function parseXmlCaptions(xmlText) {
    if (!xmlText || typeof xmlText !== 'string') return [];
    try {
      const doc = new DOMParser().parseFromString(xmlText, 'text/xml');
      const nodes = doc.querySelectorAll('text, p');
      const lines = [];
      for (const node of nodes) {
        let timeMs = 0;
        if (node.hasAttribute('t')) {
          timeMs = parseInt(node.getAttribute('t'), 10) || 0;
        } else if (node.hasAttribute('start')) {
          timeMs = Math.round((parseFloat(node.getAttribute('start')) || 0) * 1000);
        }
        const text = (node.textContent || '')
          .replace(/\r?\n+/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        if (text) {
          lines.push({ timeMs, text });
        }
      }
      return lines;
    } catch {
      return [];
    }
  }

  async function fetchCaptionTrack(track) {
    if (!track || !track.baseUrl) return null;
    try {
      const jsonUrl = track.baseUrl.includes('fmt=')
        ? track.baseUrl
        : `${track.baseUrl}&fmt=json3`;
      const res = await fetch(jsonUrl, { credentials: 'include' });
      if (res.ok) {
        const text = await res.text();
        if (text.trim().startsWith('{')) {
          const lines = parseJson3Captions(JSON.parse(text));
          if (lines.length > 0) {
            return {
              lang: track.languageCode || 'ja',
              isAuto: track.kind === 'asr',
              lines
            };
          }
        } else if (text.includes('<')) {
          const lines = parseXmlCaptions(text);
          if (lines.length > 0) {
            return {
              lang: track.languageCode || 'ja',
              isAuto: track.kind === 'asr',
              lines
            };
          }
        }
      }
    } catch {
      // ignore fetch errors
    }
    return null;
  }

  async function syncVideoDetailsAndCaptions(force = false) {
    const urlVid = getVideoIdFromUrl();
    const pr = getLivePlayerResponse();
    const details = pr && pr.videoDetails ? pr.videoDetails : null;
    const vid = (details && details.videoId) || urlVid;

    if (!vid) return;
    // Wait until movie_player matches the navigated URL's videoId
    if (urlVid && details && details.videoId && details.videoId !== urlVid) {
      return;
    }

    if (details) {
      const nextTitle = details.title || '';
      if (force || vid !== lastMetaVideoId || nextTitle !== lastMetaTitle) {
        lastMetaVideoId = vid;
        lastMetaTitle = nextTitle;
        window.postMessage(
          {
            type: 'AGY_LYRIC_VIDEO_META',
            videoId: vid,
            title: nextTitle,
            author: details.author || '',
            lengthSeconds: Number(details.lengthSeconds) || 0
          },
          '*'
        );
      }
    }

    if (!force && (vid === lastFetchedVideoId || fetchInFlight)) {
      return;
    }

    const tracks =
      pr &&
      pr.captions &&
      pr.captions.playerCaptionsTracklistRenderer &&
      Array.isArray(pr.captions.playerCaptionsTracklistRenderer.captionTracks)
        ? pr.captions.playerCaptionsTracklistRenderer.captionTracks
        : [];

    if (tracks.length === 0) {
      if (details) lastFetchedVideoId = vid;
      return;
    }

    const jaTracks = tracks.filter(
      (t) => t && typeof t.languageCode === 'string' && t.languageCode.toLowerCase().startsWith('ja')
    );
    const manualJa = jaTracks.find((t) => t.kind !== 'asr');
    const autoJa = jaTracks.find((t) => t.kind === 'asr');

    if (!manualJa && !autoJa) {
      lastFetchedVideoId = vid;
      return;
    }

    fetchInFlight = true;
    try {
      const [manualRes, autoRes] = await Promise.all([
        manualJa ? fetchCaptionTrack(manualJa) : Promise.resolve(null),
        !manualJa && autoJa ? fetchCaptionTrack(autoJa) : Promise.resolve(null)
      ]);

      lastFetchedVideoId = vid;
      if (manualRes || autoRes) {
        window.postMessage(
          {
            type: 'AGY_LYRIC_CAPTIONS',
            videoId: vid,
            captions: manualRes || null,
            autoCaptions: autoRes || null
          },
          '*'
        );
      }
    } finally {
      fetchInFlight = false;
    }
  }

  window.addEventListener('yt-navigate-start', () => {
    lastFetchedVideoId = '';
    lastMetaVideoId = '';
    lastMetaTitle = '';
  });

  window.addEventListener('yt-navigate-finish', () => {
    lastFetchedVideoId = '';
    setTimeout(() => syncVideoDetailsAndCaptions(true), 120);
    setTimeout(() => syncVideoDetailsAndCaptions(true), 450);
    setTimeout(() => syncVideoDetailsAndCaptions(false), 1200);
  });

  window.addEventListener('message', (ev) => {
    if (ev.source === window && ev.data && ev.data.type === 'AGY_LYRIC_REQUEST_SYNC') {
      syncVideoDetailsAndCaptions(false);
    }
  });

  // Fast light check so SPA video transitions emit verified playerResponse metadata within ~250ms
  setInterval(() => syncVideoDetailsAndCaptions(false), 300);
})();
