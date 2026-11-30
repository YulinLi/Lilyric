'use strict';

/**
 * Shared lyric parsing, Japanese/YouTube/Apple Music title normalization,
 * and safe Kanji[kana] furigana utilities.
 * Works in both Node.js (CommonJS) and Browser/Electron renderer contexts.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.LyricUtils = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  // Match kanji/iteration-mark sequence immediately followed by [hiragana/katakana/prolonged-sound]
  const RUBY_TOKEN_RE = /([\u4E00-\u9FFF\u3400-\u4DBF\uF900-\uFAFF々ヶヵ〆]+)\[([\u3040-\u309F\u30A0-\u30FFー・]+)\]/g;

  // Match one or more LRC timestamps like [01:23.45], [1:23.456], [01:23]
  const LRC_TIMESTAMP_RE = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;

  // Detect Japanese scripts (Hiragana, Katakana, or CJK Unified Ideographs)
  const HAS_JAPANESE_KANA_RE = /[\u3040-\u309F\u30A0-\u30FF]/;
  const HAS_CJK_RE = /[\u4E00-\u9FFF\u3400-\u4DBF]/;

  // NetEase / LRC credit lines (e.g. "作词 : 大塚 愛", "作曲：...", "編曲：...")
  const CREDIT_LINE_RE = /^(?:作[词詞]|作曲|[编編]曲|制作人|製作人|混音|錄音|录音|吉他|貝斯|贝斯|鼓|和聲|和声|演唱|原唱|翻唱|詞曲|词曲|Lyrics|Music|Composed|Arranged|Vocal)\s*[:：]/i;

  /**
   * Parse "沈[しず]むように" into structured tokens:
   * [{ type: 'ruby', base: '沈', reading: 'しず' }, { type: 'text', text: 'むように' }]
   * Never interprets raw HTML, guaranteeing XSS safety.
   */
  function parseFuriganaTokens(input) {
    if (!input || typeof input !== 'string') return [];
    const tokens = [];
    let lastIndex = 0;
    RUBY_TOKEN_RE.lastIndex = 0;

    let match;
    while ((match = RUBY_TOKEN_RE.exec(input)) !== null) {
      if (match.index > lastIndex) {
        tokens.push({ type: 'text', text: input.slice(lastIndex, match.index) });
      }
      tokens.push({ type: 'ruby', base: match[1], reading: match[2] });
      lastIndex = match.index + match[0].length;
    }

    if (lastIndex < input.length) {
      tokens.push({ type: 'text', text: input.slice(lastIndex) });
    }
    return tokens;
  }

  /**
   * Strip [reading] annotations back to plain text.
   */
  function stripFurigana(input) {
    if (!input || typeof input !== 'string') return '';
    return input.replace(RUBY_TOKEN_RE, '$1');
  }

  /**
   * Parse synced LRC text into sorted lines: [{ id, timeMs, text }]
   * Supports multi-timestamp lines (e.g. [00:12.00][01:45.00] Chorus) and [offset:ms].
   */
  function parseLrc(lrcText, { stripCredits = false } = {}) {
    if (!lrcText || typeof lrcText !== 'string') {
      return { lines: [], offsetMs: 0, synced: false };
    }

    let offsetMs = 0;
    const rawLines = lrcText.split(/\r?\n/);
    const entries = [];

    for (const rawLine of rawLines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;

      const offsetMatch = trimmed.match(/^\[offset:\s*([+-]?\d+)\s*\]$/i);
      if (offsetMatch) {
        offsetMs = parseInt(offsetMatch[1], 10) || 0;
        continue;
      }

      if (/^\[(ar|ti|al|by|length|re|ve|tool):/i.test(trimmed)) {
        continue;
      }

      const timestamps = [];
      LRC_TIMESTAMP_RE.lastIndex = 0;
      let match;
      let lastEnd = 0;
      while ((match = LRC_TIMESTAMP_RE.exec(trimmed)) !== null) {
        const mins = parseInt(match[1], 10);
        const secs = parseInt(match[2], 10);
        const fracRaw = match[3] || '0';
        const fracMs =
          fracRaw.length === 1
            ? parseInt(fracRaw, 10) * 100
            : fracRaw.length === 2
              ? parseInt(fracRaw, 10) * 10
              : parseInt(fracRaw.slice(0, 3), 10);
        timestamps.push(mins * 60000 + secs * 1000 + fracMs);
        lastEnd = match.index + match[0].length;
      }

      if (timestamps.length === 0) continue;

      const text = trimmed
        .slice(lastEnd)
        .replace(/<\d{1,3}:\d{2}(?:[.:]\d{1,3})?>/g, '')
        .trim();

      // Optionally drop early composer/lyricist credit lines (first 15 seconds)
      if (stripCredits && text && timestamps[0] <= 15000 && CREDIT_LINE_RE.test(text)) {
        continue;
      }

      for (const ts of timestamps) {
        entries.push({
          timeMs: Math.max(0, ts - offsetMs),
          text
        });
      }
    }

    entries.sort((a, b) => a.timeMs - b.timeMs);

    // Collapse consecutive empty instrumental break lines & trim leading empty lines
    const cleaned = [];
    for (const item of entries) {
      if (!item.text && cleaned.length === 0) continue;
      const prev = cleaned[cleaned.length - 1];
      if (!item.text && prev && !prev.text) continue;
      cleaned.push({
        id: cleaned.length,
        timeMs: item.timeMs,
        text: item.text
      });
    }

    return {
      lines: cleaned,
      offsetMs,
      synced: cleaned.length > 0
    };
  }

  /**
   * Parse unsynced plain lyrics into line entries (timeMs = null).
   */
  function parsePlainLyrics(plainText) {
    if (!plainText || typeof plainText !== 'string') {
      return { lines: [], offsetMs: 0, synced: false };
    }
    const lines = plainText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line, idx, arr) => line.length > 0 || (idx > 0 && arr[idx - 1].length > 0))
      .map((text, id) => ({ id, timeMs: null, text }));
    return { lines, offsetMs: 0, synced: false };
  }

  /**
   * Find the active lyric line index for a given playback position in milliseconds.
   */
  function findActiveLineIndex(lines, positionMs) {
    if (!Array.isArray(lines) || lines.length === 0) return -1;
    if (typeof positionMs !== 'number' || Number.isNaN(positionMs)) return -1;
    if (lines[0].timeMs === null) return 0;

    let lo = 0;
    let hi = lines.length - 1;
    let best = -1;

    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lines[mid].timeMs <= positionMs) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return best;
  }

  function stripTitleNoise(str) {
    let s = (str || '').trim();

    // Remove bracketed tags like 【歌ってみた】, 【Cover】, (Official Music Video), [MV], （弾き語り）
    const bracketNoisePatterns = [
      /【[^】]*】/g,
      /\[\s*(?:official|mv|pv|hd|4k|hq|audio|video|lyric|cover|full|short|tv|live|sub|中日|雙語|歌詞|歌ってみた|翻唱|彈唱|弾き語り|orig)[^\]]*\]/gi,
      /[\(（]\s*(?:official[^\)）]*|music\s*video|lyric\s*video|mv|pv|hd|4k|hq|audio|live[^\)）]*|feat\.?[^\)）]*|ft\.?[^\)）]*|cover(?:ed)?[^\)）]*|piano[^\)）]*|acoustic[^\)）]*|band[^\)）]*|arrange[^\)）]*|remaster[^\)）]*|full\s*ver\.?|short\s*ver\.?|tv\s*size|歌ってみた|弾き語り|翻唱|彈唱)\s*[\)）]/gi
    ];
    for (const re of bracketNoisePatterns) {
      s = s.replace(re, ' ');
    }

    // Remove unbracketed trailing/inline cover & arrangement tags
    const inlineNoisePatterns = [
      /\b(?:official\s*(?:music\s*)?video|official\s*audio|official\s*lyric\s*video|music\s*video|lyric\s*video)\b/gi,
      /\b(?:piano|acoustic|band|guitar|orchestra|ballad|arrange|remix|inst|instrumental|full|short|live|self)\s*(?:arrange\s*)?ver(?:sion|\.)?(?=\s|$|[^\w])/gi,
      /\bver\.?\s*[\w.\-]+/gi,
      /\bcovered\s+by\b.*$/gi,
      /\.?\bcover\b/gi,
      /(?:歌ってみた|歌いました|弾き語り|翻唱|彈唱|フル|歌詞付き)/g,
      /\b(?:feat\.?|ft\.?|featuring)\s+.+$/gi
    ];
    for (const re of inlineNoisePatterns) {
      s = s.replace(re, ' ');
    }

    return s.replace(/\s+/g, ' ').replace(/^[\s\-/|｜・:：.]+|[\s\-/|｜・:：.]+$/g, '').trim();
  }

  function isLikelyArtistOrCoverTag(segment, cleanedArtist) {
    if (!segment) return true;
    const stripped = stripTitleNoise(segment);
    if (!stripped) return true;
    // Pure cover/channel tags (not video tags like OFFICIAL VIDEO which were just stripped)
    if (/(?:^|\.)cover\b|covered\s+by|歌ってみた|歌いました|翻唱|弾き語り|彈唱|ch\.?$|channel|topic/i.test(segment)) {
      return true;
    }
    if (cleanedArtist) {
      const sLow = stripped.toLowerCase();
      const aLow = cleanedArtist.toLowerCase();
      if (sLow === aLow || aLow.includes(sLow) || sLow.includes(aLow)) {
        return true;
      }
      // Also match individual tokens in compound channel names like "ヨルシカ / n-buna"
      const artistParts = cleanedArtist
        .split(/\s*(?:\/|&|,|、|feat\.?|×|x)\s*/i)
        .map((p) => p.trim().toLowerCase())
        .filter((p) => p.length >= 2);
      if (artistParts.some((ap) => sLow === ap || sLow.includes(ap))) {
        return true;
      }
    }
    return false;
  }

  /**
   * Clean noisy media titles (YouTube covers, VTuber utattemita, Apple Music remasters)
   * into normalized { title, artist, isCover, altTitles }.
   */
  function cleanTrackMetadata(rawTitle, rawArtist) {
    const origTitle = (rawTitle || '').trim();
    let artist = (rawArtist || '').trim();

    // Clean artist "- Topic", "VEVO", "feat.", Apple Music "Artist — Album"
    if (artist.includes(' — ')) {
      artist = artist.split(' — ')[0].trim();
    }
    artist = artist
      .replace(/\s*-\s*Topic$/i, '')
      .replace(/\s*(?:feat\.?|ft\.?|featuring)\s+.*$/i, '')
      .replace(/\s*VEVO$/i, '')
      .replace(/\s*Official\s*(?:Channel|YouTube)?$/i, '')
      .trim();

    const isCover = /cover|歌ってみた|歌いました|翻唱|弾き語り|彈唱|piano\s*ver|acoustic\s*ver/i.test(origTitle);
    const altTitles = [];
    const pushAlt = (t) => {
      const clean = stripTitleNoise(t);
      if (clean && !altTitles.includes(clean)) {
        altTitles.push(clean);
      }
    };

    // Priority 1: Japanese quoted song titles like YOASOBI「夜に駆ける」 or 【歌ってみた】『金魚花火』/ HACHI
    const quoteMatch = origTitle.match(/[「『]([^」』]+)[」』]/);
    if (quoteMatch && quoteMatch[1].trim()) {
      const quotedSong = stripTitleNoise(quoteMatch[1]);
      if (quotedSong) {
        pushAlt(quotedSong);
        const before = origTitle.slice(0, quoteMatch.index).replace(/【[^】]*】/g, '').trim();
        if (before && (!artist || /youtube|topic|official|ch\.?$/i.test(artist))) {
          artist = stripTitleNoise(before) || artist;
        }
      }
    }

    // Priority 2: Split on YouTube / cover delimiters (" / ", "｜", " | ", " - ")
    const splitRe = /\s+(?:\/|\||｜|-|–|—)\s+/;
    if (splitRe.test(origTitle)) {
      const parts = origTitle.split(splitRe).map((p) => p.trim()).filter(Boolean);
      const nonArtistParts = [];
      const otherParts = [];
      for (const part of parts) {
        if (isLikelyArtistOrCoverTag(part, artist)) {
          otherParts.push(part);
        } else {
          nonArtistParts.push(part);
        }
      }
      // For "Artist - Song" (hyphen delimiter) with 2 unmatched parts, song is usually on the right
      if (
        nonArtistParts.length === 2 &&
        otherParts.length === 0 &&
        /\s+(?:-|–|—)\s+/.test(origTitle) &&
        !/\s+\/\s+/.test(origTitle)
      ) {
        pushAlt(nonArtistParts[1]);
        pushAlt(nonArtistParts[0]);
      } else {
        for (const p of nonArtistParts) pushAlt(p);
      }
      for (const p of otherParts) pushAlt(p);
    }

    // Priority 3: Whole title after stripping brackets & version/cover suffixes
    pushAlt(origTitle);

    const bestTitle = altTitles[0] || origTitle;

    return {
      title: bestTitle,
      artist: artist || (rawArtist || '').trim(),
      isCover,
      altTitles
    };
  }

  /**
   * Build an ordered list of search queries from most-specific to broadest.
   */
  function buildSearchQueries(rawTitle, rawArtist) {
    const cleaned = cleanTrackMetadata(rawTitle, rawArtist);
    const queries = [];
    const seen = new Set();

    const add = (title, artist) => {
      const t = (title || '').trim();
      const a = (artist || '').trim();
      if (!t && !a) return;
      const key = `${t.toLowerCase()}||${a.toLowerCase()}`;
      if (seen.has(key)) return;
      seen.add(key);
      queries.push({ title: t, artist: a });
    };

    // For covers (e.g. "金魚花火 piano ver. / HACHI.cover"), search title alone right after title+artist
    // because the lyrics are usually under the original artist (e.g. 大塚愛), not the cover singer!
    if (cleaned.title && cleaned.artist) {
      add(cleaned.title, cleaned.artist);
    }
    if (cleaned.title) {
      add(cleaned.title, '');
    }
    for (const alt of cleaned.altTitles.slice(1, 3)) {
      if (alt && alt !== cleaned.title) {
        add(alt, '');
      }
    }

    return { cleaned, queries };
  }

  function looksJapanese(text) {
    if (!text) return false;
    return HAS_JAPANESE_KANA_RE.test(text);
  }

  function hasCjk(text) {
    if (!text) return false;
    return HAS_CJK_RE.test(text);
  }

  return {
    parseFuriganaTokens,
    stripFurigana,
    parseLrc,
    parsePlainLyrics,
    findActiveLineIndex,
    cleanTrackMetadata,
    buildSearchQueries,
    stripTitleNoise,
    looksJapanese,
    hasCjk
  };
});
