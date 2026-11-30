'use strict';

const {
  parseLrc,
  parsePlainLyrics,
  cleanTrackMetadata,
  buildSearchQueries,
  looksJapanese
} = require('../shared/furigana');

const LRCLIB_BASE = 'https://lrclib.net/api';
const NETEASE_BASE = 'https://music.163.com/api';
const USER_AGENT = 'AgyBilingualLyrics/1.1.0 (Windows Desktop Overlay)';

const INSTRUMENTAL_NOISE_RE = /\b(inst\.?|instrumental|off\s*vocal|karaoke|backing\s*track)\b|カラオケ|オフボーカル|伴奏|純音樂|纯音乐/i;
const TV_SIZE_RE = /\b(tv\s*size|tv\s*ver\.?|short\s*ver\.?|anime\s*size)\b/i;

function normalizeForCompare(str) {
  return (str || '')
    .toLowerCase()
    .replace(/[\s\u3000\-_~～()（）\[\]【】「」『』.,!?'’"＂/\\]+/g, '');
}

async function fetchJson(url, { timeoutMs = 8000, headers = {} } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'application/json',
        ...headers
      },
      signal: controller.signal
    });
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Score a unified lyric candidate (from LRCLIB or NetEase) against the playing track.
 */
function scoreCandidate(candidate, { title, artist, album, durationSec, isCover = false }) {
  if (!candidate) return -10000;
  let score = 0;

  const hasSynced = Boolean(candidate.syncedLyrics && candidate.syncedLyrics.trim());
  const hasPlain = Boolean(candidate.plainLyrics && candidate.plainLyrics.trim());

  if (hasSynced) score += 120;
  else if (hasPlain) score += 35;
  else if (candidate.source === 'netease' && candidate.lazyLyric) score += 105; // synced until fetched
  else return -10000;

  if (candidate.instrumental) score -= 500;

  const candTitle = candidate.trackName || '';
  const candArtist = candidate.artistName || '';
  const queryHasInst = INSTRUMENTAL_NOISE_RE.test(title || '');
  const queryHasTv = TV_SIZE_RE.test(title || '');

  if (!queryHasInst && INSTRUMENTAL_NOISE_RE.test(candTitle)) score -= 240;
  if (!queryHasTv && TV_SIZE_RE.test(candTitle)) score -= 80;

  // Duration match (slightly more forgiving for covers/piano arrangements)
  if (durationSec > 0 && typeof candidate.duration === 'number' && candidate.duration > 0) {
    const diff = Math.abs(candidate.duration - durationSec);
    if (diff <= 2) score += 90;
    else if (diff <= 5) score += 65;
    else if (diff <= 12) score += 40;
    else if (diff <= 25) score += isCover ? 25 : 8;
    else score -= Math.min(isCover ? 45 : 110, diff * (isCover ? 0.6 : 1.4));
  }

  const normQueryTitle = normalizeForCompare(title);
  const normCandTitle = normalizeForCompare(candTitle);
  if (normQueryTitle && normCandTitle) {
    if (normQueryTitle === normCandTitle) score += 85;
    else if (normCandTitle.includes(normQueryTitle) || normQueryTitle.includes(normCandTitle)) {
      score += 45;
    } else {
      score -= 40;
    }
  }

  const normQueryArtist = normalizeForCompare(artist);
  const normCandArtist = normalizeForCompare(candArtist);
  if (normQueryArtist && normCandArtist) {
    if (normQueryArtist === normCandArtist) score += 60;
    else if (normCandArtist.includes(normQueryArtist) || normQueryArtist.includes(normCandArtist)) {
      score += 32;
    }
  }

  if (album && candidate.albumName) {
    const normQueryAlbum = normalizeForCompare(album);
    const normCandAlbum = normalizeForCompare(candidate.albumName);
    if (normQueryAlbum && normQueryAlbum === normCandAlbum) {
      score += 20;
    }
  }

  const sampleLyrics = candidate.syncedLyrics || candidate.plainLyrics || '';
  if (sampleLyrics) {
    if (looksJapanese(title) && looksJapanese(sampleLyrics)) {
      score += 20;
    }
    const lineCount = sampleLyrics.split(/\r?\n/).filter((l) => l.trim()).length;
    if (lineCount >= 12) score += 15;
    else if (lineCount < 5) score -= 50;
  }

  // Slight preference for LRCLIB when scores tie (already includes full LRC without extra lyric request)
  if (candidate.source === 'lrclib') score += 5;

  return score;
}

function toTrackResult(candidate) {
  const isNetease = candidate.source === 'netease';
  const parsed = candidate.syncedLyrics
    ? parseLrc(candidate.syncedLyrics, { stripCredits: isNetease })
    : parsePlainLyrics(candidate.plainLyrics || '');

  return {
    lrclibId: candidate.uid || (candidate.id ? `lrclib:${candidate.id}` : null),
    source: candidate.source || 'lrclib',
    trackName: candidate.trackName || '',
    artistName: candidate.artistName || '',
    albumName: candidate.albumName || '',
    duration: candidate.duration || 0,
    synced: parsed.synced,
    lines: parsed.lines.map((line) => ({
      id: line.id,
      timeMs: line.timeMs,
      text: line.text,
      furigana: '',
      zh: ''
    }))
  };
}

// ==========================================
// Engine 1: LRCLIB
// ==========================================
async function searchLrclib(queryObj) {
  const results = [];
  const seen = new Set();
  const push = (item) => {
    if (!item || (!item.syncedLyrics && !item.plainLyrics)) return;
    const uid = `lrclib:${item.id}`;
    if (seen.has(uid)) return;
    seen.add(uid);
    results.push({
      uid,
      id: item.id,
      source: 'lrclib',
      sourceLabel: 'LRCLIB',
      trackName: item.trackName || '',
      artistName: item.artistName || '',
      albumName: item.albumName || '',
      duration: item.duration || 0,
      instrumental: Boolean(item.instrumental),
      syncedLyrics: item.syncedLyrics || '',
      plainLyrics: item.plainLyrics || ''
    });
  };

  if (queryObj.title && queryObj.artist) {
    try {
      const params = new URLSearchParams({
        track_name: queryObj.title,
        artist_name: queryObj.artist
      });
      const list = await fetchJson(`${LRCLIB_BASE}/search?${params.toString()}`);
      if (Array.isArray(list)) list.forEach(push);
    } catch {
      // ignore
    }
  }

  if (results.length === 0 && queryObj.title) {
    try {
      const q = queryObj.artist ? `${queryObj.title} ${queryObj.artist}` : queryObj.title;
      const list = await fetchJson(`${LRCLIB_BASE}/search?q=${encodeURIComponent(q)}`);
      if (Array.isArray(list)) list.forEach(push);
    } catch {
      // ignore
    }
  }

  return results;
}

async function fetchLrclibExact({ title, artist, album, durationSec }) {
  if (!title || !artist) return null;
  try {
    const params = new URLSearchParams({ track_name: title, artist_name: artist });
    if (album) params.set('album_name', album);
    if (durationSec > 0) params.set('duration', String(durationSec));
    const exact = await fetchJson(`${LRCLIB_BASE}/get?${params.toString()}`);
    if (!exact || (!exact.syncedLyrics && !exact.plainLyrics)) return null;
    return {
      uid: `lrclib:${exact.id}`,
      id: exact.id,
      source: 'lrclib',
      sourceLabel: 'LRCLIB',
      trackName: exact.trackName || '',
      artistName: exact.artistName || '',
      albumName: exact.albumName || '',
      duration: exact.duration || 0,
      instrumental: Boolean(exact.instrumental),
      syncedLyrics: exact.syncedLyrics || '',
      plainLyrics: exact.plainLyrics || ''
    };
  } catch {
    return null;
  }
}

// ==========================================
// Engine 2: NetEase Cloud Music (網易雲音樂 — huge JP / Anime / VTuber / Cover catalog)
// ==========================================
const NETEASE_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
  Referer: 'https://music.163.com/'
};

async function searchNetease(queryText, limit = 10) {
  const q = (queryText || '').trim();
  if (!q) return [];
  try {
    const url = `${NETEASE_BASE}/search/get/web?type=1&limit=${limit}&s=${encodeURIComponent(q)}`;
    const data = await fetchJson(url, { headers: NETEASE_HEADERS, timeoutMs: 7000 });
    const songs = data && data.result && Array.isArray(data.result.songs) ? data.result.songs : [];
    return songs.map((s) => ({
      uid: `netease:${s.id}`,
      id: s.id,
      source: 'netease',
      sourceLabel: '網易雲',
      trackName: s.name || '',
      artistName: Array.isArray(s.artists) ? s.artists.map((a) => a.name).join(' / ') : '',
      albumName: s.album && s.album.name ? s.album.name : '',
      duration: s.duration ? Math.round(s.duration / 1000) : 0,
      instrumental: false,
      lazyLyric: true,
      syncedLyrics: '',
      plainLyrics: ''
    }));
  } catch {
    return [];
  }
}

async function fetchNeteaseLyric(songId) {
  try {
    const url = `${NETEASE_BASE}/song/lyric?id=${encodeURIComponent(String(songId))}&lv=1&tv=0`;
    const data = await fetchJson(url, { headers: NETEASE_HEADERS, timeoutMs: 7000 });
    if (!data || data.nolyric || data.uncollected) return null;
    const raw = data.lrc && typeof data.lrc.lyric === 'string' ? data.lrc.lyric.trim() : '';
    if (!raw) return null;
    const isSynced = /\[\d{1,3}:\d{2}/.test(raw);
    return {
      syncedLyrics: isSynced ? raw : '',
      plainLyrics: isSynced ? '' : raw
    };
  } catch {
    return null;
  }
}

/**
 * Fetch best matching lyrics across LRCLIB + NetEase with progressive query relaxation.
 */
async function fetchBestLyrics({ title, artist, album = '', durationMs = 0 }) {
  const { cleaned, queries } = buildSearchQueries(title, artist);
  const durationSec = durationMs > 0 ? Math.round(durationMs / 1000) : 0;

  // Fast path: exact LRCLIB hit for studio Apple Music tracks
  if (!cleaned.isCover && cleaned.title && cleaned.artist) {
    const exact = await fetchLrclibExact({
      title: cleaned.title,
      artist: cleaned.artist,
      album,
      durationSec
    });
    if (exact && exact.syncedLyrics && !exact.instrumental) {
      return {
        best: toTrackResult(exact),
        candidates: [exact],
        cleaned
      };
    }
  }

  const candidatesMap = new Map();
  const addCandidates = (list) => {
    for (const item of list || []) {
      if (!item || !item.uid) continue;
      if (!candidatesMap.has(item.uid)) {
        candidatesMap.set(item.uid, item);
      }
    }
  };

  // Query LRCLIB and NetEase in parallel across progressive queries until we have strong matches
  for (const q of queries.slice(0, 3)) {
    const neteaseQ = q.artist ? `${q.title} ${q.artist}` : q.title;
    const [lrcList, neList] = await Promise.all([
      searchLrclib(q),
      searchNetease(neteaseQ, 8)
    ]);
    addCandidates(lrcList);
    addCandidates(neList);

    // If we already found a synced LRCLIB match or decent candidates on a non-cover, stop early
    const hasStrongLrc = lrcList.some((c) => c.syncedLyrics && !c.instrumental);
    if (hasStrongLrc && (!cleaned.isCover || q.artist === '')) {
      break;
    }
  }

  const all = Array.from(candidatesMap.values());
  if (all.length === 0) {
    return { best: null, candidates: [], cleaned };
  }

  const ranked = all
    .map((c) => ({
      candidate: c,
      score: scoreCandidate(c, {
        title: cleaned.title,
        artist: cleaned.artist,
        album,
        durationSec,
        isCover: cleaned.isCover
      })
    }))
    .sort((a, b) => b.score - a.score);

  // Resolve top candidate (if top candidate is from NetEase, fetch its actual LRC text; fall through if nolyric)
  let bestResult = null;
  for (const entry of ranked.slice(0, 6)) {
    if (entry.score <= -500) break;
    const cand = entry.candidate;
    if (cand.source === 'netease' && cand.lazyLyric) {
      const lyricData = await fetchNeteaseLyric(cand.id);
      if (!lyricData) continue;
      cand.syncedLyrics = lyricData.syncedLyrics;
      cand.plainLyrics = lyricData.plainLyrics;
      cand.lazyLyric = false;
    }
    const parsed = toTrackResult(cand);
    if (parsed.lines.length > 0) {
      bestResult = parsed;
      break;
    }
  }

  return {
    best: bestResult,
    cleaned,
    candidates: ranked.slice(0, 12).map((r) => ({
      id: r.candidate.uid,
      sourceLabel: r.candidate.sourceLabel,
      trackName: r.candidate.trackName,
      artistName: r.candidate.artistName,
      albumName: r.candidate.albumName,
      duration: r.candidate.duration,
      synced: Boolean(r.candidate.syncedLyrics || r.candidate.lazyLyric),
      score: Math.round(r.score)
    }))
  };
}

/**
 * Manual search for user-triggered lyric picker modal — queries BOTH LRCLIB & NetEase in parallel,
 * with automatic fallback cleaning if the raw query yields nothing!
 */
async function searchLyricsManual(query) {
  const raw = (query || '').trim();
  if (!raw) return [];

  const cleanedMeta = cleanTrackMetadata(raw, '');
  const coreTitle = cleanedMeta.title;
  const queriesToTry = [];
  const pushQuery = (q) => {
    const t = (q || '').trim();
    if (t && !queriesToTry.includes(t)) queriesToTry.push(t);
  };

  // If the user pasted a noisy YouTube/cover title, search the extracted core title FIRST
  if (coreTitle && coreTitle !== raw && (cleanedMeta.isCover || /[【「『/]/.test(raw))) {
    pushQuery(coreTitle);
  }
  pushQuery(raw);
  pushQuery(coreTitle);

  const merged = new Map();
  const addItems = (items) => {
    for (const c of items || []) {
      if (!c || !c.uid || merged.has(c.uid)) continue;
      merged.set(c.uid, c);
    }
  };

  for (const q of queriesToTry) {
    const [lrcList, neList] = await Promise.all([
      searchLrclib({ title: q, artist: '' }),
      searchNetease(q, 10)
    ]);
    addItems(lrcList);
    addItems(neList);
    if (merged.size >= 10) break;
  }

  const targetTitle = coreTitle || raw;
  const ranked = Array.from(merged.values())
    .map((c) => ({
      item: c,
      score: scoreCandidate(c, { title: targetTitle, artist: '', album: '', durationSec: 0, isCover: true })
    }))
    .sort((a, b) => b.score - a.score)
    .map((x) => x.item);

  return ranked
    .slice(0, 24)
    .map((c) => {
      const sample = c.syncedLyrics || c.plainLyrics || '';
      const preview = sample
        ? sample
            .split(/\r?\n/)
            .map((l) => l.replace(/\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\]/g, '').trim())
            .filter(Boolean)
            .slice(0, 2)
            .join(' / ')
        : '';
      return {
        id: c.uid,
        source: c.source,
        sourceLabel: c.sourceLabel,
        trackName: c.trackName || '',
        artistName: c.artistName || '',
        albumName: c.albumName || '',
        duration: c.duration || 0,
        synced: Boolean(c.syncedLyrics || c.source === 'netease'),
        preview
      };
    });
}

/**
 * Fetch a specific lyric entry by unified uid ("lrclib:123" or "netease:456") or bare numeric id.
 */
async function fetchLyricsById(uid, metaHint = {}) {
  const idStr = String(uid || '');
  if (idStr.startsWith('netease:')) {
    const songId = idStr.slice('netease:'.length);
    const lyricData = await fetchNeteaseLyric(songId);
    if (!lyricData) return null;
    return toTrackResult({
      uid: idStr,
      id: songId,
      source: 'netease',
      trackName: metaHint.trackName || '',
      artistName: metaHint.artistName || '',
      albumName: metaHint.albumName || '',
      duration: metaHint.duration || 0,
      syncedLyrics: lyricData.syncedLyrics,
      plainLyrics: lyricData.plainLyrics
    });
  }

  const numericId = idStr.startsWith('lrclib:') ? idStr.slice('lrclib:'.length) : idStr;
  const item = await fetchJson(`${LRCLIB_BASE}/get/${encodeURIComponent(numericId)}`);
  if (!item) return null;
  return toTrackResult({
    uid: `lrclib:${item.id}`,
    id: item.id,
    source: 'lrclib',
    trackName: item.trackName || '',
    artistName: item.artistName || '',
    albumName: item.albumName || '',
    duration: item.duration || 0,
    syncedLyrics: item.syncedLyrics || '',
    plainLyrics: item.plainLyrics || ''
  });
}

module.exports = {
  scoreCandidate,
  fetchBestLyrics,
  searchLyricsManual,
  fetchLyricsById,
  searchLrclib,
  searchNetease,
  fetchNeteaseLyric,
  toTrackResult
};
