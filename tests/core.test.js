'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  parseFuriganaTokens,
  stripFurigana,
  parseLrc,
  parsePlainLyrics,
  findActiveLineIndex,
  cleanTrackMetadata,
  buildSearchQueries,
  looksJapanese
} = require('../src/shared/furigana');

const { scoreCandidate } = require('../src/main/lyrics');
const { formatAppLabel, selectActiveSession, PlaybackClock } = require('../src/main/smtc');
const { BrowserBridgeServer, normalizeYouTubeCaptions } = require('../src/main/bridge-server');
const { AgyTranslator, buildTranslationWaves, extractItemsFromResult } = require('../src/main/translator');
const { LocalStore } = require('../src/main/store');
const { generateTrayIconPng } = require('../src/main/tray-icon');

test('parseFuriganaTokens parses kanji[kana] cleanly and keeps non-kana brackets intact', () => {
  const tokens = parseFuriganaTokens('沈[しず]むように 二人[ふたり]の夜[よる] [Chorus] <b>safe</b>');
  assert.deepEqual(tokens, [
    { type: 'ruby', base: '沈', reading: 'しず' },
    { type: 'text', text: 'むように ' },
    { type: 'ruby', base: '二人', reading: 'ふたり' },
    { type: 'text', text: 'の' },
    { type: 'ruby', base: '夜', reading: 'よる' },
    { type: 'text', text: ' [Chorus] <b>safe</b>' }
  ]);
  assert.equal(stripFurigana('日々[ひび]の記憶[きおく]'), '日々の記憶');
});

test('parseLrc handles standard timestamps, multi-timestamps, offset, and enhanced tags', () => {
  const lrc = [
    '[ti:夜に駆ける]',
    '[ar:YOASOBI]',
    '[offset:100]',
    '[00:01.50] 沈むように<00:02.00>溶けてゆくように',
    '[00:05.00] ',
    '[00:06.00] ',
    '[00:09.10][01:10.20] 二人だけの空が広がる夜に'
  ].join('\n');

  const parsed = parseLrc(lrc);
  assert.equal(parsed.synced, true);
  assert.equal(parsed.offsetMs, 100);
  assert.equal(parsed.lines.length, 4);
  assert.equal(parsed.lines[0].timeMs, 1400);
  assert.equal(parsed.lines[0].text, '沈むように溶けてゆくように');
  assert.equal(parsed.lines[1].text, '');
  assert.equal(parsed.lines[2].timeMs, 9000);
  assert.equal(parsed.lines[3].timeMs, 70100);
});

test('findActiveLineIndex performs binary search across synced timestamps', () => {
  const lines = [
    { id: 0, timeMs: 2000, text: 'A' },
    { id: 1, timeMs: 6500, text: 'B' },
    { id: 2, timeMs: 12000, text: 'C' }
  ];
  assert.equal(findActiveLineIndex(lines, 1000), -1);
  assert.equal(findActiveLineIndex(lines, 2000), 0);
  assert.equal(findActiveLineIndex(lines, 6499), 0);
  assert.equal(findActiveLineIndex(lines, 6500), 1);
  assert.equal(findActiveLineIndex(lines, 99999), 2);

  const plain = parsePlainLyrics('Line 1\nLine 2');
  assert.equal(plain.synced, false);
  assert.equal(findActiveLineIndex(plain.lines, 5000), 0);
});

test('cleanTrackMetadata strips YouTube/Apple Music/VTuber cover noise accurately', () => {
  const c1 = cleanTrackMetadata('YOASOBI「夜に駆ける」 Official Music Video', 'Ayase / YOASOBI');
  assert.equal(c1.title, '夜に駆ける');
  assert.equal(c1.artist, 'Ayase / YOASOBI');

  const c2 = cleanTrackMetadata('【Ado】唱 (Official Video)', 'Ado - Topic');
  assert.equal(c2.title, '唱');
  assert.equal(c2.artist, 'Ado');

  const c3 = cleanTrackMetadata('Lemon', '米津玄師 — STRAY SHEEP');
  assert.equal(c3.title, 'Lemon');
  assert.equal(c3.artist, '米津玄師');

  const c4 = cleanTrackMetadata('金魚花火 piano ver. / HACHI.cover 【歌ってみた】', 'HACHI');
  assert.equal(c4.title, '金魚花火');
  assert.equal(c4.artist, 'HACHI');
  assert.equal(c4.isCover, true);

  const c5 = cleanTrackMetadata('ヨルシカ - 左右盲（OFFICIAL VIDEO）', 'ヨルシカ / n-buna Official');
  assert.equal(c5.title, '左右盲');
  assert.equal(c5.artist, 'ヨルシカ / n-buna');

  const { queries } = buildSearchQueries('金魚花火 piano ver. / HACHI.cover 【歌ってみた】', 'HACHI');
  assert.ok(queries.some((q) => q.title === '金魚花火' && q.artist === ''));

  const stripped = parseLrc('[00:00.00] 作词 : 大塚 愛\n[00:25.20] 心に 泳ぐ 金魚は', { stripCredits: true });
  assert.equal(stripped.lines.length, 1);
  assert.equal(stripped.lines[0].text, '心に 泳ぐ 金魚は');

  assert.equal(looksJapanese('夜に駆ける'), true);
  assert.equal(looksJapanese('Shape of You'), false);
});

test('scoreCandidate favors synced non-instrumental tracks matching duration', () => {
  const inst = {
    trackName: '夜に駆ける (inst)',
    artistName: 'YOASOBI',
    duration: 259,
    syncedLyrics: '[00:01.00] a\n[00:02.00] b\n[00:03.00] c\n[00:04.00] d\n[00:05.00] e'
  };
  const real = {
    trackName: '夜に駆ける',
    artistName: 'YOASOBI',
    duration: 259,
    syncedLyrics: Array.from({ length: 20 }, (_, i) => `[00:${String(i).padStart(2, '0')}.00] 沈むように`).join('\n')
  };
  const query = { title: '夜に駆ける', artist: 'YOASOBI', album: '', durationSec: 259 };
  assert.ok(scoreCandidate(real, query) > scoreCandidate(inst, query));
});

test('selectActiveSession prioritizes playing dedicated music players and respects pinned source', () => {
  const sessions = [
    { appId: 'MSEdge', title: 'Video', artist: 'Chan', status: 'Playing', isCurrent: true },
    { appId: 'AppleInc.AppleMusicWin_xxx!App', title: 'アイドル', artist: 'YOASOBI', status: 'Playing', isCurrent: false }
  ];

  assert.equal(formatAppLabel('AppleInc.AppleMusicWin_xxx!App'), 'Apple Music');
  assert.equal(formatAppLabel('music.apple.com-A5F611C_7vh1tm7h3g5s0!App'), 'Apple Music');
  const pwaPick = selectActiveSession(
    [{ appId: 'music.apple.com-A5F611C_7vh1tm7h3g5s0!App', title: 'ドップラー', artist: 'Trooper Salute', status: 'Playing' }],
    'Apple Music',
    ''
  );
  assert.equal(pwaPick.title, 'ドップラー');
  const autoPick = selectActiveSession(sessions, 'auto', '');
  assert.equal(autoPick.title, 'アイドル');

  const edgePin = selectActiveSession(sessions, 'MSEdge', '');
  assert.equal(edgePin.title, 'Video');

  const missingPin = selectActiveSession(sessions, 'Spotify', '');
  assert.equal(missingPin, null);
});

test('buildTranslationWaves deduplicates repeated chorus lines and starts at playback index', () => {
  const lines = [
    { id: 0, text: 'A' },
    { id: 1, text: 'B' },
    { id: 2, text: '♪' },
    { id: 3, text: 'C' },
    { id: 4, text: 'A' }, // duplicate
    { id: 5, text: 'D' }
  ];
  const waves = buildTranslationWaves(lines, 3, 2, 10);
  assert.equal(waves.length, 2);
  assert.deepEqual(waves[0].map((x) => x.text), ['C', 'A']);
  assert.deepEqual(waves[1].map((x) => x.text), ['D', 'B']);
});

test('extractItemsFromResult supports structured_output and fenced JSON fallback', () => {
  const direct = extractItemsFromResult({
    structured_output: { items: [{ id: 0, f: '夜[よる]', zh: '夜晚' }] }
  });
  assert.equal(direct.length, 1);

  const fallback = extractItemsFromResult({
    response: '```json\n{"items":[{"id":1,"f":"空[そら]","zh":"天空"}]}\n```'
  });
  assert.equal(fallback.length, 1);
  assert.equal(fallback[0].zh, '天空');
});

test('LocalStore persists settings, track caches, offsets, and cache clearing', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lyric-test-'));
  try {
    const store = new LocalStore(tmpDir);
    store.updateSettings({ opacity: 0.42, showFurigana: false });
    const reloaded = new LocalStore(tmpDir);
    assert.equal(reloaded.getSettings().opacity, 0.42);
    assert.equal(reloaded.getSettings().showFurigana, false);

    const hash = reloaded.makeTrackHash('夜に駆ける', 'YOASOBI');
    reloaded.saveCachedTrack(hash, { translated: true, lines: [{ id: 0, text: 'test' }] });
    reloaded.updateTrackOffset(hash, -500);

    const cached = reloaded.getCachedTrack(hash);
    assert.equal(cached.userOffsetMs, -500);
    assert.equal(reloaded.getCacheStats().count, 1);

    const removed = reloaded.clearCache();
    assert.equal(removed, 1);
    assert.equal(reloaded.getCacheStats().count, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PlaybackClock handles Apple Music MSE cumulative position across track switches', () => {
  const clock = new PlaybackClock();
  const appId = 'music.apple.com-A5F611C_7vh1tm7h3g5s0!App';

  // Song #1 starts at Pos=10ms, End=0 (non-cumulative first song -> 10 + 25000 = 25010ms)
  const s1 = clock.update(
    { appId, title: 'ドップラー', artist: 'Trooper Salute', status: 'Playing', positionMs: 10, durationMs: 0, lastUpdatedMs: 100000, timelineSource: 'smtc', playbackRate: 1 },
    125000
  );
  assert.equal(s1.positionMs, 25010);

  // Song #2 starts at cumulative MSE Pos=499877ms (End=0) at T=200000 -> sampled 42s later at T=242000
  const s2 = clock.update(
    { appId, title: '絶縁', artist: 'Trooper Salute', status: 'Playing', positionMs: 499877, durationMs: 0, lastUpdatedMs: 200000, timelineSource: 'smtc', playbackRate: 1 },
    242000
  );
  assert.equal(s2.positionMs, 42000);

  // Pause Song #2 at +42s (Apple Music updates Pos=541877ms, Status=Paused)
  const s2Paused = clock.update(
    { appId, title: '絶縁', artist: 'Trooper Salute', status: 'Paused', positionMs: 541877, durationMs: 0, lastUpdatedMs: 242000, timelineSource: 'smtc', playbackRate: 1 },
    255000
  );
  assert.equal(s2Paused.positionMs, 42000);

  // Song #3 starts at cumulative MSE Pos=720273ms AND cumulative End=1004500ms (284.2s song!)
  const s3 = clock.update(
    { appId, title: 'つつぬけ', artist: 'Trooper Salute', status: 'Playing', positionMs: 720273, durationMs: 1004500, lastUpdatedMs: 300000, timelineSource: 'smtc', playbackRate: 1 },
    305600
  );
  assert.equal(s3.positionMs, 5600);
  assert.equal(s3.durationMs, 284227);

  // Mid-song calibration: even if started mid-song at Pos=800s / End=1004.5s, realDuration=284s recovers exact 79.5s!
  const midClock = new PlaybackClock();
  midClock.update(
    { appId, title: 'つつぬけ', artist: 'Trooper Salute', status: 'Playing', positionMs: 800000, durationMs: 1004500, lastUpdatedMs: 400000, timelineSource: 'smtc', playbackRate: 1 },
    400000
  );
  midClock.calibrateTrackDuration(284000);
  const calibrated = midClock.update(
    { appId, title: 'つつぬけ', artist: 'Trooper Salute', status: 'Playing', positionMs: 800000, durationMs: 1004500, lastUpdatedMs: 400000, timelineSource: 'smtc', playbackRate: 1 },
    401000
  );
  assert.equal(calibrated.positionMs, 80500);
  assert.equal(calibrated.durationMs, 284000);
});

test('PlaybackClock handles pause/resume without resetting or jumping when SMTC omits timeline', () => {
  const clock = new PlaybackClock();
  const base = {
    appId: 'AppleInc.AppleMusicWin!App',
    title: '左右盲',
    artist: 'ヨルシカ',
    durationMs: 0,
    positionMs: 0,
    lastUpdatedMs: 0,
    timelineSource: 'none',
    playbackRate: 1.0
  };

  const t1 = clock.update({ ...base, status: 'Playing' }, 10000);
  assert.equal(t1.timelineMode, 'estimated');
  assert.equal(t1.positionMs, 0);

  const t2 = clock.update({ ...base, status: 'Playing' }, 15000);
  assert.equal(t2.positionMs, 5000);

  // Pause for 10 seconds: must freeze at 5000ms (never snap back to 0!)
  const t3 = clock.update({ ...base, status: 'Paused' }, 16000);
  assert.equal(t3.positionMs, 5000);
  const t4 = clock.update({ ...base, status: 'Paused' }, 25000);
  assert.equal(t4.positionMs, 5000);

  // Resume: must continue from 5000ms (never jump +10s!)
  const t5 = clock.update({ ...base, status: 'Playing' }, 26000);
  assert.equal(t5.positionMs, 5000);
  const t6 = clock.update({ ...base, status: 'Playing' }, 28500);
  assert.equal(t6.positionMs, 7500);
});

test('normalizeYouTubeCaptions cleans sound tags, newlines, and duplicates', () => {
  const normalized = normalizeYouTubeCaptions([
    { timeMs: 1200, text: '[音楽]' },
    { timeMs: 5400, text: '君の右手は\n頬を突いている' },
    { timeMs: 5500, text: '君の右手は 頬を突いている' },
    { timeMs: 12100, text: '僕は左手に温いマグカップ' }
  ]);
  assert.equal(normalized.length, 2);
  assert.equal(normalized[0].timeMs, 5400);
  assert.equal(normalized[0].text, '君の右手は 頬を突いている');
  assert.equal(normalized[1].timeMs, 12100);
});

test('BrowserBridgeServer accepts YouTube state and preserves captions across heartbeats', async () => {
  const port = 18791;
  const server = new BrowserBridgeServer({ port });
  await new Promise((resolve) => {
    server.once('listening', resolve);
    server.start();
  });

  try {
    const hRes = await fetch(`http://127.0.0.1:${port}/health`);
    const health = await hRes.json();
    assert.equal(health.ok, true);

    // Send first tick with manual Japanese captions
    await fetch(`http://127.0.0.1:${port}/bridge/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: 'youtube',
        videoId: 'abc123',
        url: 'https://www.youtube.com/watch?v=abc123',
        title: 'ヨルシカ - 左右盲（OFFICIAL VIDEO）',
        artist: 'ヨルシカ',
        status: 'Playing',
        positionMs: 5400,
        durationMs: 271681,
        captions: {
          lang: 'ja',
          isAuto: false,
          lines: [{ timeMs: 5400, text: '君の右手は頬を突いている' }]
        }
      })
    });

    // Send subsequent heartbeat without re-sending captions
    await fetch(`http://127.0.0.1:${port}/bridge/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: 'youtube',
        videoId: 'abc123',
        url: 'https://www.youtube.com/watch?v=abc123',
        title: 'ヨルシカ - 左右盲（OFFICIAL VIDEO）',
        artist: 'ヨルシカ',
        status: 'Playing',
        positionMs: 6100,
        durationMs: 271681
      })
    });

    const st = server.getFreshState();
    assert.equal(st.videoId, 'abc123');
    assert.equal(st.positionMs, 6100);
    assert.equal(st.timelineMode, 'bridge');
    assert.equal(st.manualCaptions.lines.length, 1);
  } finally {
    server.stop();
  }
});

test('BrowserBridgeServer enforces strict tab pinning across multiple YouTube & Apple Music Web tabs', async () => {
  const port = 18792;
  const server = new BrowserBridgeServer({ port });
  let closedPinNotified = false;
  server.on('pinned-tab-closed', () => { closedPinNotified = true; });

  await new Promise((resolve) => {
    server.once('listening', resolve);
    server.start();
  });

  try {
    const post = (urlPath, body) =>
      fetch(`http://127.0.0.1:${port}${urlPath}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      }).then((r) => r.json());

    // Tab 101 plays Apple Music Web
    await post('/bridge/state', {
      source: 'apple-music-web',
      tabId: 101,
      title: '夜に駆ける',
      artist: 'YOASOBI',
      status: 'Playing',
      positionMs: 12000,
      durationMs: 259000
    });

    // Pin Tab 101
    const pinRes = await post('/bridge/pin', { tabId: 101 });
    assert.equal(pinRes.pinnedTabId, 101);

    // Tab 101 pauses, meanwhile Tab 202 starts playing a YouTube video
    await post('/bridge/state', {
      source: 'apple-music-web',
      tabId: 101,
      title: '夜に駆ける',
      artist: 'YOASOBI',
      status: 'Paused',
      positionMs: 15000,
      durationMs: 259000
    });
    const tab2Resp = await post('/bridge/state', {
      source: 'youtube',
      tabId: 202,
      videoId: 'yt999',
      title: 'Other Video',
      artist: 'Other Channel',
      status: 'Playing',
      positionMs: 5000,
      durationMs: 120000
    });
    assert.equal(tab2Resp.pinnedTabId, 101);

    // Must stay strictly locked to Tab 101!
    const lockedState = server.getFreshState();
    assert.equal(lockedState.tabId, 101);
    assert.equal(lockedState.appId, 'AppleMusicWebBridge');
    assert.equal(lockedState.title, '夜に駆ける');

    // Unpinning switches cleanly to actively Playing Tab 202
    await post('/bridge/pin', { tabId: null });
    const unlockedState = server.getFreshState();
    assert.equal(unlockedState.tabId, 202);
    assert.equal(unlockedState.title, 'Other Video');

    // Pin Tab 202 and simulate closing Tab 202 -> auto-releases pin
    await post('/bridge/pin', { tabId: 202 });
    await post('/bridge/state', { tabId: 202, disconnected: true });
    assert.equal(server.getPinnedTabId(), null);
    assert.equal(closedPinNotified, true);
  } finally {
    server.stop();
  }
});

test('AgyTranslator ignores delayed close events from disposed workers when recycling after maxTurns', async () => {
  const { EventEmitter } = require('node:events');
  const { PassThrough } = require('node:stream');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-race-test-'));

  let spawnedCount = 0;
  const fakeSpawn = () => {
    const id = ++spawnedCount;
    const proc = new EventEmitter();
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.killed = false;
    proc.exitCode = null;
    proc.kill = () => {
      proc.killed = true;
      // Simulate Windows delayed close (fires 80ms AFTER new worker is already running!)
      setTimeout(() => {
        proc.exitCode = 1;
        proc.emit('close', 1, null);
      }, 80);
    };

    proc.stdin.on('data', (chunk) => {
      const msg = JSON.parse(chunk.toString('utf8').trim());
      const match = msg.message.content.match(/Input lines:\n(\[.*\])/s);
      const input = JSON.parse(match[1]);
      // Delay worker #2 response past worker #1's delayed close (80ms) to prove isolation!
      setTimeout(() => {
        if (proc.killed) return;
        const resultEvt = {
          event: 'result',
          result: {
            status: 'SUCCESS',
            structured_output: {
              items: input.map((x) => ({ id: x.id, f: x.text, zh: `譯${id}:${x.text}` }))
            }
          }
        };
        proc.stdout.write(JSON.stringify(resultEvt) + '\n');
      }, id === 2 ? 150 : 20);
    });
    return proc;
  };

  try {
    const translator = new AgyTranslator({ dataDir: tmpDir, spawnFn: fakeSpawn });
    translator.maxTurnsPerWorker = 1; // force recycle on song #2!

    const m1 = await translator.translateSong({
      title: 'Song 1',
      artist: 'A',
      lines: [{ id: 0, text: '夜に駆ける' }]
    });
    assert.equal(m1.get('夜に駆ける').zh, '譯1:夜に駆ける');

    // Song 2 triggers worker #1 dispose + immediate worker #2 spawn; worker #1's delayed close
    // fires at +80ms while worker #2 is mid-turn (resolves at +150ms) and MUST NOT fail Song 2!
    const m2 = await translator.translateSong({
      title: 'Song 2',
      artist: 'B',
      lines: [{ id: 0, text: 'ユートピア' }]
    });
    assert.equal(m2.get('ユートピア').zh, '譯2:ユートピア');
    assert.equal(spawnedCount, 2);
    translator.disposeWorker();
  } finally {
    await new Promise((r) => setTimeout(r, 120));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('generateTrayIconPng outputs a valid PNG header', () => {
  const png = generateTrayIconPng(32);
  assert.ok(Buffer.isBuffer(png));
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
});
