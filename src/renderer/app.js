'use strict';

(function () {
  const { parseFuriganaTokens, findActiveLineIndex, cleanTrackMetadata } = window.LyricUtils;
  const api = window.lyricApi;

  // DOM References
  const el = {
    unlockPill: document.getElementById('unlockPill'),
    toast: document.getElementById('toast'),
    eqBars: document.getElementById('eqBars'),
    trackTitle: document.getElementById('trackTitle'),
    trackArtist: document.getElementById('trackArtist'),
    sourceBadge: document.getElementById('sourceBadge'),
    statusBadge: document.getElementById('statusBadge'),

    btnPinTab: document.getElementById('btnPinTab'),
    btnFurigana: document.getElementById('btnFurigana'),
    btnTranslation: document.getElementById('btnTranslation'),
    btnSearch: document.getElementById('btnSearch'),
    btnToggleMode: document.getElementById('btnToggleMode'),
    iconModeExpand: document.getElementById('iconModeExpand'),
    iconModeCollapse: document.getElementById('iconModeCollapse'),
    btnLock: document.getElementById('btnLock'),
    btnSettings: document.getElementById('btnSettings'),
    btnHide: document.getElementById('btnHide'),

    compactCurrentJp: document.getElementById('compactCurrentJp'),
    compactCurrentZh: document.getElementById('compactCurrentZh'),
    compactNextLine: document.getElementById('compactNextLine'),

    errorBanner: document.getElementById('errorBanner'),
    errorBannerText: document.getElementById('errorBannerText'),
    btnBannerRetry: document.getElementById('btnBannerRetry'),
    lyricsScroller: document.getElementById('lyricsScroller'),
    lyricsEmpty: document.getElementById('lyricsEmpty'),
    emptyTitle: document.getElementById('emptyTitle'),
    emptyDesc: document.getElementById('emptyDesc'),
    emptyActions: document.getElementById('emptyActions'),
    btnEmptySearch: document.getElementById('btnEmptySearch'),
    btnEmptyRetry: document.getElementById('btnEmptyRetry'),
    lyricsList: document.getElementById('lyricsList'),
    btnBackToActive: document.getElementById('btnBackToActive'),

    timeCurrent: document.getElementById('timeCurrent'),
    timeDuration: document.getElementById('timeDuration'),
    progressFill: document.getElementById('progressFill'),
    btnOffsetReset: document.getElementById('btnOffsetReset'),
    btnRetranslate: document.getElementById('btnRetranslate'),

    searchModal: document.getElementById('searchModal'),
    btnCloseSearch: document.getElementById('btnCloseSearch'),
    tabSearch: document.getElementById('tabSearch'),
    tabPaste: document.getElementById('tabPaste'),
    paneSearch: document.getElementById('paneSearch'),
    panePaste: document.getElementById('panePaste'),
    searchInput: document.getElementById('searchInput'),
    btnRunSearch: document.getElementById('btnRunSearch'),
    btnUseYtCaptions: document.getElementById('btnUseYtCaptions'),
    searchResults: document.getElementById('searchResults'),
    pasteTextarea: document.getElementById('pasteTextarea'),
    btnApplyPaste: document.getElementById('btnApplyPaste'),

    settingsModal: document.getElementById('settingsModal'),
    btnCloseSettings: document.getElementById('btnCloseSettings'),
    selectSource: document.getElementById('selectSource'),
    selectModel: document.getElementById('selectModel'),
    rangeOpacity: document.getElementById('rangeOpacity'),
    opacityVal: document.getElementById('opacityVal'),
    rangeFontScale: document.getElementById('rangeFontScale'),
    fontScaleVal: document.getElementById('fontScaleVal'),
    chkFurigana: document.getElementById('chkFurigana'),
    chkTranslation: document.getElementById('chkTranslation'),
    chkAlwaysOnTop: document.getElementById('chkAlwaysOnTop'),
    cacheStatsText: document.getElementById('cacheStatsText'),
    btnClearCache: document.getElementById('btnClearCache'),
    btnQuitApp: document.getElementById('btnQuitApp')
  };

  // App State
  let settings = null;
  let locked = false;
  let pinnedTarget = null; // null | { type: 'tab', tabId, label } | { type: 'app', appId, label }
  let media = { active: null, sessions: [] };
  let lyrics = {
    trackHash: '',
    status: 'idle',
    progressText: '',
    errorText: '',
    fromCache: false,
    synced: false,
    userOffsetMs: 0,
    trackName: '',
    artistName: '',
    lines: []
  };

  let activeLineIdx = -1;
  let plainLineIdx = 0;
  let renderedCompactIdx = -999;
  let renderedCompactSig = '';
  let manualScrollUntil = 0;
  let toastTimer = null;
  let isModalOpen = false;

  /**
   * Safely render text with Kanji[kana] furigana into DOM nodes (zero innerHTML / XSS-safe).
   */
  function renderFuriganaInto(container, furiganaText, fallbackPlain) {
    container.textContent = '';
    const src = furiganaText || fallbackPlain || '';
    if (!src) return;

    const tokens = parseFuriganaTokens(src);
    const frag = document.createDocumentFragment();
    for (const tok of tokens) {
      if (tok.type === 'ruby') {
        const ruby = document.createElement('ruby');
        ruby.appendChild(document.createTextNode(tok.base));
        const rt = document.createElement('rt');
        rt.textContent = tok.reading;
        ruby.appendChild(rt);
        frag.appendChild(ruby);
      } else {
        frag.appendChild(document.createTextNode(tok.text));
      }
    }
    container.appendChild(frag);
  }

  function showToast(msg, durationMs = 2200) {
    el.toast.textContent = msg;
    el.toast.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.toast.classList.remove('show');
    }, durationMs);
  }

  function formatTime(ms) {
    if (!ms || ms < 0) return '0:00';
    const totalSec = Math.floor(ms / 1000);
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    return `${mins}:${secs.toString().padStart(2, '0')}`;
  }

  function formatOffset(ms) {
    const sec = (ms || 0) / 1000;
    return `${sec >= 0 ? '+' : ''}${sec.toFixed(1)}s`;
  }

  /**
   * Compute live interpolated playback position in ms at 60fps (respecting playbackRate).
   */
  function getCurrentPositionMs() {
    const active = media.active;
    if (!active) return 0;
    let pos = active.positionMs || 0;
    if (active.status === 'Playing' && active.anchorTimeMs) {
      const rate = typeof active.playbackRate === 'number' && active.playbackRate > 0 ? active.playbackRate : 1.0;
      pos = (active.anchorPosMs || 0) + Math.max(0, Date.now() - active.anchorTimeMs) * rate;
    }
    if (active.durationMs > 0) {
      pos = Math.min(pos, active.durationMs);
    }
    return Math.max(0, pos);
  }

  function applySettingsToUi(nextSettings, cacheStats) {
    const prevMode = settings ? settings.mode : null;
    settings = nextSettings;

    document.body.classList.toggle('mode-compact', settings.mode !== 'full');
    document.body.classList.toggle('mode-full', settings.mode === 'full');
    document.body.classList.toggle('hide-furigana', !settings.showFurigana);
    document.body.classList.toggle('hide-translation', !settings.showTranslation);
    document.body.classList.toggle('pure-transparent', settings.opacity <= 0.02);

    document.documentElement.style.setProperty('--bg-opacity', String(settings.opacity));
    document.documentElement.style.setProperty('--font-scale', String(settings.fontScale));

    el.btnFurigana.classList.toggle('active', Boolean(settings.showFurigana));
    el.btnTranslation.classList.toggle('active', Boolean(settings.showTranslation));
    el.iconModeExpand.classList.toggle('hidden', settings.mode === 'full');
    el.iconModeCollapse.classList.toggle('hidden', settings.mode !== 'full');

    // Immediately scroll to active line when switching from compact to full mode
    if (prevMode !== 'full' && settings.mode === 'full' && lyrics.synced && activeLineIdx >= 0) {
      requestAnimationFrame(() => {
        const node = el.lyricsList.children[activeLineIdx];
        if (node) scrollToLine(node);
      });
    }

    // Sync settings modal inputs
    el.rangeOpacity.value = String(Math.round(settings.opacity * 100));
    el.opacityVal.textContent = `${Math.round(settings.opacity * 100)}%`;
    el.rangeFontScale.value = String(Math.round(settings.fontScale * 100));
    el.fontScaleVal.textContent = `${Math.round(settings.fontScale * 100)}%`;
    el.chkFurigana.checked = Boolean(settings.showFurigana);
    el.chkTranslation.checked = Boolean(settings.showTranslation);
    el.chkAlwaysOnTop.checked = Boolean(settings.alwaysOnTop);

    // Ensure selected model exists in dropdown
    if (settings.model) {
      const hasOpt = Array.from(el.selectModel.options).some((o) => o.value === settings.model);
      if (!hasOpt) {
        const opt = document.createElement('option');
        opt.value = settings.model;
        opt.textContent = settings.model;
        el.selectModel.appendChild(opt);
      }
      el.selectModel.value = settings.model;
    }

    if (cacheStats && typeof cacheStats.count === 'number') {
      el.cacheStatsText.textContent = `已快取 ${cacheStats.count} 首歌曲（重聽免重譯）`;
    }

    refreshSourceDropdown();
  }

  function applyLockToUi(nextLocked) {
    const changed = locked !== nextLocked;
    locked = Boolean(nextLocked);
    document.body.classList.toggle('is-locked', locked);
    if (changed) {
      showToast(
        locked
          ? '已鎖定滑鼠穿透 — 按 Alt+Shift+L 或滑至右上角解鎖'
          : '已解除穿透鎖定'
      );
    }
  }

  function refreshSourceDropdown() {
    if (!settings) return;
    const currentPref = settings.preferredSource || 'auto';
    const seen = new Map();
    for (const s of media.sessions || []) {
      if (s.appId && !seen.has(s.appId)) {
        seen.set(s.appId, s.appLabel || s.appId);
      }
    }

    const prevSelected = currentPref;
    el.selectSource.textContent = '';

    const autoOpt = document.createElement('option');
    autoOpt.value = 'auto';
    autoOpt.textContent = '自動偵測（優先正在播放 / 音樂軟體）';
    el.selectSource.appendChild(autoOpt);

    const applePresetOpt = document.createElement('option');
    applePresetOpt.value = 'Apple Music';
    applePresetOpt.textContent = '只監聽 Apple Music';
    el.selectSource.appendChild(applePresetOpt);

    for (const [appId, label] of seen.entries()) {
      if (label === 'Apple Music') continue;
      const opt = document.createElement('option');
      opt.value = appId;
      opt.textContent = `只監聽 ${label}`;
      el.selectSource.appendChild(opt);
    }

    if (
      prevSelected !== 'auto' &&
      prevSelected !== 'Apple Music' &&
      !seen.has(prevSelected)
    ) {
      const customOpt = document.createElement('option');
      customOpt.value = prevSelected;
      customOpt.textContent = `只監聽 ${prevSelected}`;
      el.selectSource.appendChild(customOpt);
    }

    el.selectSource.value = prevSelected;
  }

  function updatePinButtonUi() {
    const active = media.active;
    const canPin = Boolean(active && (active.tabId !== null && active.tabId !== undefined || active.appId));
    const isPinned = Boolean(pinnedTarget);

    el.btnPinTab.classList.toggle('hidden', !canPin && !isPinned);
    el.btnPinTab.classList.toggle('active', isPinned);
    el.btnPinTab.title = isPinned
      ? `已鎖定：${pinnedTarget.label || '目前來源'}（點擊解除鎖定，恢復自動切換）`
      : active && active.timelineMode === 'bridge'
        ? '鎖定目前這頁分頁（切換其他分頁或播其他影片不換翻譯）'
        : `鎖定目前播放器（${active?.appLabel || '目前程式'}），避免被瀏覽器分頁搶走歌詞`;
  }

  function updateHeaderMetadata() {
    const active = media.active;
    if (active && (active.title || active.artist)) {
      el.trackTitle.textContent = active.title || '未知曲目';
      el.trackArtist.textContent = active.artist || active.album || active.appLabel || '';
      el.sourceBadge.textContent = pinnedTarget
        ? `📌 已鎖定：${pinnedTarget.label || active.appLabel || '來源'}`
        : active.appLabel || '';
      el.sourceBadge.classList.toggle('hidden', !el.sourceBadge.textContent);
      el.eqBars.classList.toggle('paused', active.status !== 'Playing');
    } else {
      el.trackTitle.textContent = pinnedTarget
        ? `等待鎖定來源：${pinnedTarget.label || ''}`
        : '等待播放音樂...';
      el.trackArtist.textContent = pinnedTarget
        ? '目前處於來源鎖定狀態，點右上角 📌 可解除鎖定'
        : '支援 Apple Music、YouTube、Spotify 等 Windows 媒體播放器';
      el.sourceBadge.textContent = pinnedTarget ? `📌 已鎖定：${pinnedTarget.label}` : '';
      el.sourceBadge.classList.toggle('hidden', !pinnedTarget);
      el.eqBars.classList.add('paused');
    }
    updatePinButtonUi();

    // Status badge
    el.statusBadge.className = 'badge badge-status';
    if (active && active.isAd) {
      el.statusBadge.textContent = 'YouTube 廣告中已暫停';
      el.statusBadge.classList.add('working');
    } else if (lyrics.status === 'loading_lyrics') {
      el.statusBadge.textContent = '搜尋歌詞中...';
      el.statusBadge.classList.add('working');
    } else if (lyrics.status === 'translating') {
      el.statusBadge.textContent = `✦ ${lyrics.progressText || 'agy 翻譯中...'}`;
      el.statusBadge.classList.add('working');
    } else if (lyrics.status === 'ready') {
      if (!lyrics.synced) {
        el.statusBadge.textContent = '純文字無時間軸（點 🔍 換同步詞）';
        el.statusBadge.classList.add('error');
      } else if (lyrics.lyricSource === 'youtube-cc') {
        el.statusBadge.textContent = lyrics.fromCache ? '✦ YT內建字幕 · 快取' : '✦ YT內建字幕';
        el.statusBadge.classList.add('cached');
      } else if (lyrics.lyricSource === 'youtube-cc-auto') {
        el.statusBadge.textContent = '✦ YT自動字幕';
        el.statusBadge.classList.add('cached');
      } else if (active && active.timelineMode === 'estimated') {
        el.statusBadge.textContent = '估算時間軸（可點對齊這句）';
      } else {
        el.statusBadge.textContent = lyrics.fromCache ? '✦ 已快取' : '✦ agy 已翻譯';
        el.statusBadge.classList.add('cached');
      }
    } else if (lyrics.status === 'not_found') {
      el.statusBadge.textContent = '未找到歌詞';
      el.statusBadge.classList.add('error');
    } else if (lyrics.status === 'error') {
      el.statusBadge.textContent = '發生錯誤';
      el.statusBadge.classList.add('error');
    } else {
      el.statusBadge.classList.add('hidden');
    }

    // Keep compact header visible while status needs attention
    const shouldForceHeader =
      lyrics.status === 'loading_lyrics' ||
      lyrics.status === 'not_found' ||
      lyrics.status === 'error' ||
      lyrics.status === 'idle';
    document.body.classList.toggle('force-header', shouldForceHeader);
  }

  /**
   * Rebuild the Full Panel lyrics list DOM whenever lyrics or translations update.
   */
  function renderLyricsList() {
    el.btnOffsetReset.textContent = formatOffset(lyrics.userOffsetMs);

    const hasLines = Array.isArray(lyrics.lines) && lyrics.lines.length > 0;
    const showInlineError = hasLines && lyrics.status === 'error';
    el.errorBanner.classList.toggle('hidden', !showInlineError);
    if (showInlineError) {
      el.errorBannerText.textContent = `⚠ 翻譯中斷：${lyrics.errorText || 'agy 執行失敗'}`;
    }

    if (!hasLines) {
      el.lyricsList.textContent = '';
      el.lyricsEmpty.classList.remove('hidden');

      if (lyrics.status === 'loading_lyrics') {
        el.emptyTitle.textContent = '正在搜尋同步歌詞...';
        el.emptyDesc.textContent = `${lyrics.trackName || ''} ${lyrics.artistName ? '— ' + lyrics.artistName : ''}`;
        el.emptyActions.classList.add('hidden');
      } else if (lyrics.status === 'not_found') {
        el.emptyTitle.textContent = '歌詞庫暫無此曲';
        el.emptyDesc.textContent = '可以點下方按鈕改用其他關鍵字搜尋，或直接貼上日文歌詞讓 agy 即時翻譯與標注假名。';
        el.emptyActions.classList.remove('hidden');
      } else if (lyrics.status === 'error') {
        el.emptyTitle.textContent = '翻譯或載入失敗';
        el.emptyDesc.textContent = lyrics.errorText || '請確認本機 agy CLI 已登入並可正常執行。';
        el.emptyActions.classList.remove('hidden');
      } else {
        el.emptyTitle.textContent = '等待播放音樂';
        el.emptyDesc.textContent =
          '開啟 Apple Music、YouTube 或 Spotify 播放日文歌，這裡會自動抓取同步歌詞並呼叫本機 agy 加上假名注音與繁體中文翻譯。';
        el.emptyActions.classList.add('hidden');
      }
      renderCompactView(-1, true);
      return;
    }

    el.lyricsEmpty.classList.add('hidden');
    const frag = document.createDocumentFragment();

    lyrics.lines.forEach((line, idx) => {
      const row = document.createElement('div');
      row.className = 'lyric-item';
      row.dataset.index = String(idx);

      if (!lyrics.synced) {
        row.classList.add('unsynced');
      }

      if (!line.text) {
        row.classList.add('interlude');
        row.textContent = '• • •';
      } else {
        const jpEl = document.createElement('div');
        jpEl.className = 'line-jp';
        renderFuriganaInto(jpEl, line.furigana, line.text);
        row.appendChild(jpEl);

        if (line.zh) {
          const zhEl = document.createElement('div');
          zhEl.className = 'line-zh';
          zhEl.textContent = line.zh;
          row.appendChild(zhEl);
        } else if (lyrics.status === 'translating') {
          const zhEl = document.createElement('div');
          zhEl.className = 'line-zh pending';
          zhEl.textContent = '翻譯中...';
          row.appendChild(zhEl);
        }

        if (lyrics.synced && typeof line.timeMs === 'number') {
          const syncBtn = document.createElement('button');
          syncBtn.className = 'lyric-sync-btn';
          syncBtn.textContent = '對齊這句';
          syncBtn.title = '將歌詞時間軸對齊到目前正在唱的這一句（適合翻唱／鋼琴版）';
          syncBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const nowPos = getCurrentPositionMs();
            const newOffset = Math.round(line.timeMs - nowPos);
            api.setOffset(newOffset);
            showToast(`已對齊到這句（偏移 ${formatOffset(newOffset)}）`);
          });
          row.appendChild(syncBtn);
        }

        row.addEventListener('click', () => {
          const copyStr = line.zh ? `${line.text}\n${line.zh}` : line.text;
          navigator.clipboard?.writeText(copyStr).then(() => {
            showToast('已複製這句歌詞');
          });
        });
      }

      frag.appendChild(row);
    });

    el.lyricsList.textContent = '';
    el.lyricsList.appendChild(frag);
    if (lyrics.synced && lyrics.lines.length > 0) {
      const effectivePosMs = getCurrentPositionMs() + (lyrics.userOffsetMs || 0);
      activeLineIdx = findActiveLineIndex(lyrics.lines, effectivePosMs);
    }
    applyActiveLineHighlight(activeLineIdx, true);
    renderCompactView(activeLineIdx, true);
  }

  function applyActiveLineHighlight(nextIdx, allowScroll = true) {
    const items = el.lyricsList.children;
    if (!items || items.length === 0) return;

    for (let i = 0; i < items.length; i++) {
      const node = items[i];
      if (!lyrics.synced) {
        node.classList.remove('active', 'past');
        continue;
      }
      node.classList.toggle('active', i === nextIdx);
      node.classList.toggle('past', nextIdx >= 0 && i < nextIdx);
    }

    if (
      allowScroll &&
      lyrics.synced &&
      nextIdx >= 0 &&
      nextIdx < items.length &&
      Date.now() > manualScrollUntil &&
      settings &&
      settings.mode === 'full'
    ) {
      scrollToLine(items[nextIdx]);
    }
  }

  function scrollToLine(lineNode) {
    if (!lineNode) return;
    const scroller = el.lyricsScroller;
    const targetTop = lineNode.offsetTop - scroller.clientHeight * 0.36 + lineNode.clientHeight * 0.5;
    scroller.scrollTo({
      top: Math.max(0, targetTop),
      behavior: 'smooth'
    });
  }

  function renderCompactView(idx, force = false) {
    const hasLines = Array.isArray(lyrics.lines) && lyrics.lines.length > 0;
    const line = hasLines && idx >= 0 && idx < lyrics.lines.length ? lyrics.lines[idx] : null;
    const nextNonEmpty = hasLines
      ? lyrics.lines.slice(Math.max(0, idx + 1)).find((l) => l && l.text)
      : null;

    const sig = `${lyrics.status}|${idx}|${line?.furigana || ''}|${line?.zh || ''}|${nextNonEmpty?.text || ''}|${lyrics.errorText}`;
    if (!force && idx === renderedCompactIdx && sig === renderedCompactSig) {
      return;
    }
    renderedCompactIdx = idx;
    renderedCompactSig = sig;

    if (!hasLines) {
      el.compactNextLine.classList.add('hidden');
      if (lyrics.status === 'loading_lyrics') {
        el.compactCurrentJp.textContent = lyrics.trackName || '正在搜尋同步歌詞...';
        el.compactCurrentZh.textContent = '正在連線 LRCLIB 搜尋時間軸歌詞...';
      } else if (lyrics.status === 'not_found') {
        el.compactCurrentJp.textContent = `${lyrics.trackName || '目前曲目'}（未找到歌詞）`;
        el.compactCurrentZh.textContent = '滑鼠移到上方點 🔍 可手動搜尋或貼上日文歌詞';
      } else if (lyrics.status === 'error') {
        el.compactCurrentJp.textContent = 'agy 翻譯或載入發生錯誤';
        el.compactCurrentZh.textContent = lyrics.errorText || '請檢查本機 agy CLI 狀態';
      } else {
        el.compactCurrentJp.textContent = '播放日文歌曲即可自動同步雙語歌詞';
        el.compactCurrentZh.textContent = '支援 Apple Music、YouTube、Spotify · 本機 agy 翻譯';
      }
      return;
    }

    if (!lyrics.synced) {
      const nonEmpty = lyrics.lines.filter((l) => l && l.text);
      const safeIdx = Math.max(0, Math.min(plainLineIdx, Math.max(0, nonEmpty.length - 1)));
      plainLineIdx = safeIdx;
      const curPlain = nonEmpty[safeIdx];
      const nextPlain = nonEmpty[safeIdx + 1];
      renderFuriganaInto(el.compactCurrentJp, curPlain?.furigana, curPlain?.text || '');
      el.compactCurrentZh.textContent =
        curPlain?.zh || (lyrics.status === 'translating' ? '✦ agy 翻譯中...' : '');
      el.compactNextLine.textContent = nextPlain
        ? `(${safeIdx + 1}/${nonEmpty.length}) 滾輪翻句 · 下一句：${nextPlain.text}`
        : `(${safeIdx + 1}/${nonEmpty.length}) 純文字無時間軸 — 點 🔍 改搜同步歌詞`;
      el.compactNextLine.classList.remove('hidden');
      return;
    }

    if (!line) {
      // Intro before first lyric timestamp
      el.compactCurrentJp.textContent = `♪ ${lyrics.trackName || media.active?.title || ''}`;
      el.compactCurrentZh.textContent =
        lyrics.status === 'translating'
          ? `✦ ${lyrics.progressText || 'agy 正在翻譯與標注假名...'}`
          : lyrics.artistName || media.active?.artist || '前奏中...';
      if (nextNonEmpty) {
        el.compactNextLine.textContent = `下一句：${nextNonEmpty.text}`;
        el.compactNextLine.classList.remove('hidden');
      } else {
        el.compactNextLine.classList.add('hidden');
      }
      return;
    }

    if (!line.text) {
      el.compactCurrentJp.textContent = '♪  •  •  •  ♪';
      el.compactCurrentZh.textContent = nextNonEmpty ? `下一句：${nextNonEmpty.text}` : '間奏中...';
      el.compactNextLine.classList.add('hidden');
      return;
    }

    renderFuriganaInto(el.compactCurrentJp, line.furigana, line.text);
    el.compactCurrentZh.textContent =
      line.zh || (lyrics.status === 'translating' ? '✦ agy 翻譯中...' : '');

    if (nextNonEmpty) {
      el.compactNextLine.textContent = nextNonEmpty.text;
      el.compactNextLine.classList.remove('hidden');
    } else {
      el.compactNextLine.classList.add('hidden');
    }
  }

  // 60fps Sync Loop
  function tick() {
    const posMs = getCurrentPositionMs();
    const durMs = media.active?.durationMs || 0;

    if (settings && settings.mode === 'full') {
      el.timeCurrent.textContent = formatTime(posMs);
      el.timeDuration.textContent = formatTime(durMs);
      const pct = durMs > 0 ? Math.min(100, Math.max(0, (posMs / durMs) * 100)) : 0;
      el.progressFill.style.width = `${pct.toFixed(2)}%`;
    }

    if (lyrics.synced && lyrics.lines.length > 0) {
      const effectivePosMs = posMs + (lyrics.userOffsetMs || 0);
      const nextIdx = findActiveLineIndex(lyrics.lines, effectivePosMs);
      if (nextIdx !== activeLineIdx) {
        activeLineIdx = nextIdx;
        applyActiveLineHighlight(activeLineIdx, true);
        renderCompactView(activeLineIdx);
      }
    }

    if (manualScrollUntil > 0 && Date.now() > manualScrollUntil) {
      manualScrollUntil = 0;
      el.btnBackToActive.classList.add('hidden');
    }

    requestAnimationFrame(tick);
  }

  // Modal helpers (auto-expand compact window when a modal opens!)
  async function openModal(modalEl) {
    el.searchModal.classList.add('hidden');
    el.settingsModal.classList.add('hidden');
    modalEl.classList.remove('hidden');
    if (!isModalOpen) {
      isModalOpen = true;
      await api.setOverlayOpen(true);
    }
  }

  async function closeModals() {
    el.searchModal.classList.add('hidden');
    el.settingsModal.classList.add('hidden');
    if (isModalOpen) {
      isModalOpen = false;
      await api.setOverlayOpen(false);
    }
  }

  // Manual dual-engine (LRCLIB + NetEase) search UI
  async function executeSearch() {
    const q = el.searchInput.value.trim();
    if (!q) return;
    el.searchResults.textContent = '';
    const loading = document.createElement('div');
    loading.className = 'muted-hint';
    loading.textContent = '正在同時搜尋 LRCLIB 與網易雲歌詞庫...';
    el.searchResults.appendChild(loading);

    try {
      const results = await api.searchLyrics(q);
      el.searchResults.textContent = '';
      if (!results || results.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'muted-hint';
        empty.textContent = '找不到相符歌詞。建議只保留核心歌名（例如「金魚花火」），或切換到「手動貼上歌詞」分頁。';
        el.searchResults.appendChild(empty);
        return;
      }

      for (const item of results) {
        const card = document.createElement('div');
        card.className = 'result-item';

        const top = document.createElement('div');
        top.className = 'result-top';
        const titleEl = document.createElement('span');
        titleEl.className = 'result-title';
        titleEl.textContent = item.trackName || '(無標題)';

        const badgesWrap = document.createElement('div');
        badgesWrap.className = 'result-badges';
        if (item.sourceLabel) {
          const srcEl = document.createElement('span');
          srcEl.className = 'badge badge-source';
          srcEl.textContent = item.sourceLabel;
          badgesWrap.appendChild(srcEl);
        }
        const badgeEl = document.createElement('span');
        badgeEl.className = `badge ${item.synced ? 'badge-status cached' : 'badge-source'}`;
        badgeEl.textContent = item.synced ? `同步 · ${formatTime(item.duration * 1000)}` : '純文字';
        badgesWrap.appendChild(badgeEl);

        top.appendChild(titleEl);
        top.appendChild(badgesWrap);

        const metaEl = document.createElement('div');
        metaEl.className = 'result-meta';
        metaEl.textContent = [item.artistName, item.albumName].filter(Boolean).join(' · ');

        card.appendChild(top);
        card.appendChild(metaEl);

        if (item.preview) {
          const prevEl = document.createElement('div');
          prevEl.className = 'result-preview';
          prevEl.textContent = item.preview;
          card.appendChild(prevEl);
        }

        card.addEventListener('click', async () => {
          await closeModals();
          showToast('已切換歌詞，agy 翻譯中...');
          try {
            await api.selectLyricById(item.id, {
              trackName: item.trackName,
              artistName: item.artistName,
              albumName: item.albumName,
              duration: item.duration
            });
          } catch (err) {
            showToast(`切換失敗：${err.message}`, 3200);
          }
        });

        el.searchResults.appendChild(card);
      }
    } catch (err) {
      el.searchResults.textContent = '';
      const errEl = document.createElement('div');
      errEl.className = 'muted-hint';
      errEl.textContent = `搜尋失敗：${err.message}`;
      el.searchResults.appendChild(errEl);
    }
  }

  // Event Wiring
  el.unlockPill.addEventListener('mouseenter', () => {
    if (locked) api.setMouseIgnore(false);
  });
  el.unlockPill.addEventListener('mouseleave', () => {
    if (locked) api.setMouseIgnore(true);
  });
  el.unlockPill.addEventListener('click', () => {
    api.setLocked(false);
  });

  el.btnPinTab.addEventListener('click', async () => {
    if (pinnedTarget) {
      await api.setPinnedTarget(null);
      showToast('已解除鎖定，恢復自動切換');
      return;
    }
    const active = media.active;
    if (!active) return;

    if (active.timelineMode === 'bridge' && active.tabId !== null && active.tabId !== undefined) {
      const label = active.source === 'apple-music-web' ? 'Apple Music 網頁分頁' : 'YouTube 分頁';
      await api.setPinnedTarget({ type: 'tab', tabId: active.tabId, label });
      showToast(`已鎖定目前${label}，切換其他頁不換翻譯`);
    } else if (active.isDedicatedMusicApp && active.appId) {
      const label = active.appLabel || active.appId;
      await api.setPinnedTarget({ type: 'app', appId: active.appId, label });
      showToast(`已鎖定 ${label}，其他分頁與播放器不搶歌詞`);
    } else if (active.trackHash) {
      // Browser playing via Windows SMTC (extension not yet connected on this tab):
      // Pin this exact song so switching to other browser tabs will NOT overwrite the lyrics!
      const shortTitle = (active.title || '目前曲目').slice(0, 18);
      await api.setPinnedTarget({
        type: 'track',
        trackHash: active.trackHash,
        title: active.title || '',
        artist: active.artist || '',
        appId: active.appId || '',
        label: `單曲：${shortTitle}`
      });
      showToast('已鎖定這首歌，切換其他瀏覽器分頁不會換翻譯');
    }
  });

  el.btnFurigana.addEventListener('click', () => {
    if (!settings) return;
    api.updateSettings({ showFurigana: !settings.showFurigana });
  });

  el.btnTranslation.addEventListener('click', () => {
    if (!settings) return;
    api.updateSettings({ showTranslation: !settings.showTranslation });
  });

  el.btnToggleMode.addEventListener('click', () => {
    if (!settings) return;
    api.setMode(settings.mode === 'full' ? 'compact' : 'full');
  });

  el.btnLock.addEventListener('click', () => {
    api.setLocked(!locked);
  });

  el.btnHide.addEventListener('click', () => {
    api.hideWindow();
  });

  // Search Modal
  const openSearchModal = async () => {
    await openModal(el.searchModal);
    const hasYtCap = Boolean(
      media.active && (media.active.hasYtManualCaptions || media.active.hasYtAutoCaptions)
    );
    el.btnUseYtCaptions.classList.toggle('hidden', !hasYtCap);
    if (hasYtCap) {
      el.btnUseYtCaptions.textContent = media.active.hasYtManualCaptions
        ? '📺 改用這支 YouTube 影片內建日文字幕（時間軸 100% 同步）'
        : '📺 改用這支 YouTube 自動產生日文字幕（時間軸 100% 同步）';
    }

    let defaultQuery = '';
    if (media.active) {
      const cleaned = cleanTrackMetadata(media.active.title, media.active.artist);
      defaultQuery = cleaned.isCover
        ? cleaned.title
        : `${cleaned.title} ${cleaned.artist}`.trim();
    }
    if (defaultQuery) {
      el.searchInput.value = defaultQuery;
    }
    el.searchInput.focus();
    el.searchInput.select();
    if (defaultQuery) executeSearch();
  };

  el.btnUseYtCaptions.addEventListener('click', async () => {
    await closeModals();
    showToast('已切換為 YouTube 影片內建字幕，agy 翻譯中...');
    try {
      await api.useYouTubeCaptions();
    } catch (err) {
      showToast(`切換失敗：${err.message}`, 3200);
    }
  });

  el.btnSearch.addEventListener('click', openSearchModal);
  el.btnEmptySearch.addEventListener('click', openSearchModal);
  el.btnEmptyRetry.addEventListener('click', () => api.refreshSmtc());
  el.btnCloseSearch.addEventListener('click', closeModals);

  el.tabSearch.addEventListener('click', () => {
    el.tabSearch.classList.add('active');
    el.tabPaste.classList.remove('active');
    el.paneSearch.classList.remove('hidden');
    el.panePaste.classList.add('hidden');
  });

  el.tabPaste.addEventListener('click', () => {
    el.tabPaste.classList.add('active');
    el.tabSearch.classList.remove('active');
    el.panePaste.classList.remove('hidden');
    el.paneSearch.classList.add('hidden');
    el.pasteTextarea.focus();
  });

  el.btnRunSearch.addEventListener('click', executeSearch);
  el.searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') executeSearch();
    if (e.key === 'Escape') closeModals();
  });

  el.btnApplyPaste.addEventListener('click', async () => {
    const raw = el.pasteTextarea.value.trim();
    if (!raw) {
      showToast('請先貼上日文歌詞');
      return;
    }
    await closeModals();
    showToast('已套用歌詞，agy 翻譯中...');
    try {
      await api.applyCustomLyrics(raw);
    } catch (err) {
      showToast(`套用失敗：${err.message}`, 3000);
    }
  });

  // Settings Modal
  el.btnSettings.addEventListener('click', () => openModal(el.settingsModal));
  el.btnCloseSettings.addEventListener('click', closeModals);

  el.selectSource.addEventListener('change', () => {
    api.updateSettings({ preferredSource: el.selectSource.value });
  });

  el.selectModel.addEventListener('change', () => {
    api.updateSettings({ model: el.selectModel.value });
    showToast(`已切換 agy 模型：${el.selectModel.value}`);
  });

  el.rangeOpacity.addEventListener('input', () => {
    const pct = parseInt(el.rangeOpacity.value, 10);
    el.opacityVal.textContent = `${pct}%`;
    const op = pct / 100;
    document.documentElement.style.setProperty('--bg-opacity', String(op));
    document.body.classList.toggle('pure-transparent', op <= 0.02);
  });
  el.rangeOpacity.addEventListener('change', () => {
    api.updateSettings({ opacity: parseInt(el.rangeOpacity.value, 10) / 100 });
  });

  el.rangeFontScale.addEventListener('input', () => {
    const pct = parseInt(el.rangeFontScale.value, 10);
    el.fontScaleVal.textContent = `${pct}%`;
    document.documentElement.style.setProperty('--font-scale', String(pct / 100));
  });
  el.rangeFontScale.addEventListener('change', () => {
    api.updateSettings({ fontScale: parseInt(el.rangeFontScale.value, 10) / 100 });
  });

  el.chkFurigana.addEventListener('change', () => {
    api.updateSettings({ showFurigana: el.chkFurigana.checked });
  });
  el.chkTranslation.addEventListener('change', () => {
    api.updateSettings({ showTranslation: el.chkTranslation.checked });
  });
  el.chkAlwaysOnTop.addEventListener('change', () => {
    api.updateSettings({ alwaysOnTop: el.chkAlwaysOnTop.checked });
  });

  el.btnClearCache.addEventListener('click', async () => {
    const res = await api.clearCache();
    showToast(`已清除 ${res.removed || 0} 首歌曲快取`);
  });

  el.btnQuitApp.addEventListener('click', () => {
    api.quitApp();
  });

  // Offset & Retranslate controls
  document.querySelectorAll('[data-offset-delta]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const delta = parseInt(btn.dataset.offsetDelta, 10) || 0;
      api.setOffset((lyrics.userOffsetMs || 0) + delta);
    });
  });

  el.btnOffsetReset.addEventListener('click', () => {
    api.setOffset(0);
    showToast('時間偏移已歸零');
  });

  el.btnRetranslate.addEventListener('click', () => {
    showToast('正在重新呼叫 agy 翻譯...');
    api.retranslate();
  });

  el.btnBannerRetry.addEventListener('click', () => {
    showToast('正在重新呼叫 agy 翻譯...');
    api.retranslate();
  });

  // Allow mouse wheel stepping in compact mode when viewing plain (unsynced) lyrics
  document.getElementById('compactStage').addEventListener(
    'wheel',
    (e) => {
      if (!lyrics.synced && lyrics.lines.length > 0) {
        const nonEmptyCount = lyrics.lines.filter((l) => l && l.text).length;
        if (nonEmptyCount > 1) {
          plainLineIdx = Math.max(0, Math.min(nonEmptyCount - 1, plainLineIdx + (e.deltaY > 0 ? 1 : -1)));
          renderCompactView(-1, true);
        }
      }
    },
    { passive: true }
  );

  // Manual scroll pause handling
  el.lyricsScroller.addEventListener(
    'wheel',
    () => {
      if (lyrics.synced && lyrics.lines.length > 0) {
        manualScrollUntil = Date.now() + 4500;
        el.btnBackToActive.classList.remove('hidden');
      }
    },
    { passive: true }
  );

  el.btnBackToActive.addEventListener('click', () => {
    manualScrollUntil = 0;
    el.btnBackToActive.classList.add('hidden');
    if (activeLineIdx >= 0 && el.lyricsList.children[activeLineIdx]) {
      scrollToLine(el.lyricsList.children[activeLineIdx]);
    }
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isModalOpen) {
      closeModals();
    }
  });

  // IPC Event Listeners
  api.onMediaTick((payload) => {
    const prevSessionCount = (media.sessions || []).length;
    media = payload || { active: null, sessions: [] };
    updateHeaderMetadata();
    if ((media.sessions || []).length !== prevSessionCount) {
      refreshSourceDropdown();
    }
  });

  api.onLyricsUpdate((nextLyrics) => {
    const trackChanged = nextLyrics.trackHash !== lyrics.trackHash;
    lyrics = nextLyrics;
    if (trackChanged) {
      activeLineIdx = -1;
      plainLineIdx = 0;
      manualScrollUntil = 0;
      el.btnBackToActive.classList.add('hidden');
      el.lyricsScroller.scrollTop = 0;
    }
    updateHeaderMetadata();
    renderLyricsList();
  });

  api.onSettingsUpdate(({ settings: nextSettings, cacheStats }) => {
    applySettingsToUi(nextSettings, cacheStats);
  });

  api.onLockUpdate((nextLocked) => {
    applyLockToUi(nextLocked);
  });

  api.onPinUpdate(({ pinnedTarget: nextTarget, reason }) => {
    pinnedTarget = nextTarget || null;
    updateHeaderMetadata();
    if (reason === 'tab-closed') {
      showToast('已鎖定的分頁已關閉，自動解除鎖定', 2800);
    }
  });

  // Bootstrap
  (async function init() {
    const initial = await api.getInitialState();
    media = initial.media || { active: null, sessions: [] };
    lyrics = initial.lyrics || lyrics;
    pinnedTarget = initial.pinnedTarget || null;
    applySettingsToUi(initial.settings, initial.cacheStats);
    applyLockToUi(initial.locked);
    updateHeaderMetadata();
    renderLyricsList();
    requestAnimationFrame(tick);
  })();
})();
