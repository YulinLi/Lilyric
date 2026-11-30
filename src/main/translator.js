'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const TRANSLATION_SCHEMA = {
  type: 'object',
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          f: { type: 'string' },
          zh: { type: 'string' }
        },
        required: ['id', 'f', 'zh']
      }
    }
  },
  required: ['items']
};

/**
 * Parse structured output from an agy result event, with resilient JSON extraction fallback.
 */
function extractItemsFromResult(resultObj) {
  if (!resultObj) return null;

  if (resultObj.structured_output && Array.isArray(resultObj.structured_output.items)) {
    return resultObj.structured_output.items;
  }

  const rawText = (resultObj.response || '').trim();
  if (!rawText) return null;

  const cleaned = rawText
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  try {
    const parsed = JSON.parse(cleaned);
    if (Array.isArray(parsed)) return parsed;
    if (parsed && Array.isArray(parsed.items)) return parsed.items;
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        const parsed = JSON.parse(cleaned.slice(start, end + 1));
        if (parsed && Array.isArray(parsed.items)) return parsed.items;
      } catch {
        return null;
      }
    }
  }
  return null;
}

/**
 * Resolve agy executable path on Windows (handles %LOCALAPPDATA%\agy\bin\agy.exe even if GUI PATH lags).
 */
function resolveAgyBinary() {
  const candidates = [
    path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'agy', 'bin', 'agy.exe'),
    'agy.exe',
    'agy'
  ];
  for (const candidate of candidates) {
    if (candidate.includes(path.sep)) {
      if (fs.existsSync(candidate)) return candidate;
    } else {
      return candidate;
    }
  }
  return 'agy';
}

/**
 * Deduplicate non-empty lyric lines and order them into progressive waves starting near startIndex.
 */
function buildTranslationWaves(lines, startIndex = 0, firstWaveSize = 14, nextWaveSize = 24) {
  if (!Array.isArray(lines) || lines.length === 0) return [];

  const uniqueOrder = [];
  const textToKey = new Map();

  // Traverse starting near current line first so user sees immediate translations where they are listening,
  // then wrap around to earlier lines if playback started mid-song.
  const safeStart = Math.max(0, Math.min(startIndex, lines.length - 1));
  const indices = [];
  for (let i = safeStart; i < lines.length; i++) indices.push(i);
  for (let i = 0; i < safeStart; i++) indices.push(i);

  for (const idx of indices) {
    const line = lines[idx];
    const text = (line && line.text ? line.text : '').trim();
    if (!text) continue;
    // Skip pure instrumental symbols like "♪", "・・・", "---"
    if (/^[\s♪♫♩♬・…\-_=~～*＊()（）\[\]]+$/.test(text)) continue;

    if (!textToKey.has(text)) {
      const uid = uniqueOrder.length;
      textToKey.set(text, uid);
      uniqueOrder.push({ id: uid, text });
    }
  }

  if (uniqueOrder.length === 0) return [];

  const waves = [];
  let cursor = 0;
  while (cursor < uniqueOrder.length) {
    const size = waves.length === 0 ? firstWaveSize : nextWaveSize;
    waves.push(uniqueOrder.slice(cursor, cursor + size));
    cursor += size;
  }
  return waves;
}

function buildPrompt({ title, artist, items, waveIndex, totalWaves }) {
  const payload = items.map((x) => ({ id: x.id, text: x.text }));
  const contextNote =
    waveIndex === 0
      ? `Song: "${title || 'Unknown'}" by "${artist || 'Unknown'}" (part 1/${totalWaves}).`
      : `Continue translating the same song "${title || 'Unknown'}" by "${artist || 'Unknown'}" (part ${waveIndex + 1}/${totalWaves}). Keep tone & terminology consistent.`;

  return [
    'Do not call any tools or read any files. Reply ONLY with valid JSON matching the schema.',
    'You are an expert Japanese-to-Traditional Chinese (Taiwan) song lyric translator.',
    contextNote,
    'Rules for each line in "items":',
    '1. "id": exact same integer id as input.',
    '2. "f": original text with hiragana furigana immediately after every kanji word in square brackets like 漢字[かんじ] (e.g. 沈[しず]むように溶[と]けてゆくように, 二人[ふたり]だけの空[そら]が広[ひろ]がる夜[よる]に, 一言[ひとこと]). Annotate ONLY Japanese kanji (use contextually accurate song readings); NEVER annotate hiragana, katakana, English, or non-Japanese lines. If the line has no Japanese kanji, copy the original text unchanged.',
    '3. "zh": natural, poetic Traditional Chinese (Taiwan phrasing) translation capturing the nuance and rhythm of the song. Translate English/Korean/Japanese lines into Traditional Chinese. If the line is already Traditional Chinese, return "".',
    'Input lines:',
    JSON.stringify(payload)
  ].join('\n');
}

/**
 * Persistent warm agy CLI worker using `--input-format stream-json --output-format stream-json --json-schema`.
 */
class AgyTranslator {
  constructor({ model = 'gemini-3.8-flash-low', dataDir } = {}) {
    this.model = model;
    this.dataDir = dataDir || path.join(__dirname, '../../data');
    this.schemaPath = path.join(this.dataDir, 'translation-schema.json');
    this.agyBin = resolveAgyBinary();

    this.proc = null;
    this.stdoutBuffer = '';
    this.stderrTail = '';
    this.turnCount = 0;
    this.maxTurnsPerWorker = 6;
    this.idleTimer = null;
    this.idleTimeoutMs = 5 * 60 * 1000;

    this.pendingTurn = null;
    this.activeJobId = 0;

    this._ensureSchemaFile();
  }

  _ensureSchemaFile() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.writeFileSync(this.schemaPath, JSON.stringify(TRANSLATION_SCHEMA, null, 2), 'utf8');
  }

  setModel(model) {
    if (model && model !== this.model) {
      this.model = model;
      this.disposeWorker();
    }
  }

  cancelCurrent() {
    this.activeJobId++;
    if (this.pendingTurn) {
      const { reject, timer } = this.pendingTurn;
      clearTimeout(timer);
      this.pendingTurn = null;
      this.disposeWorker();
      reject(new Error('CANCELLED'));
    }
  }

  disposeWorker() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.proc) {
      const p = this.proc;
      this.proc = null;
      this.stdoutBuffer = '';
      this.turnCount = 0;
      try {
        p.stdin.end();
      } catch {
        // ignore
      }
      try {
        p.kill();
      } catch {
        // ignore
      }
    }
  }

  _resetIdleTimer() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (!this.pendingTurn) {
        this.disposeWorker();
      }
    }, this.idleTimeoutMs);
  }

  _ensureWorker() {
    if (this.proc && !this.proc.killed && this.turnCount < this.maxTurnsPerWorker) {
      return this.proc;
    }
    this.disposeWorker();
    this._ensureSchemaFile();

    const args = [
      '--model',
      this.model,
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--json-schema',
      this.schemaPath,
      '--disable-slash-commands',
      '--print-timeout',
      '90s'
    ];

    // Spawn in an empty cache/temp cwd so agy doesn't waste tokens scanning project files
    const workDir = path.join(this.dataDir, 'agy-cwd');
    fs.mkdirSync(workDir, { recursive: true });

    const proc = spawn(this.agyBin, args, {
      cwd: workDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });

    this.proc = proc;
    this.stdoutBuffer = '';
    this.stderrTail = '';
    this.turnCount = 0;

    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      this.stdoutBuffer += chunk;
      let idx;
      while ((idx = this.stdoutBuffer.indexOf('\n')) !== -1) {
        const line = this.stdoutBuffer.slice(0, idx).trim();
        this.stdoutBuffer = this.stdoutBuffer.slice(idx + 1);
        if (!line) continue;
        this._handleEventLine(line);
      }
    });

    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-1200);
    });

    proc.on('error', (err) => {
      if (this.pendingTurn) {
        const { reject, timer } = this.pendingTurn;
        clearTimeout(timer);
        this.pendingTurn = null;
        reject(new Error(`無法啟動 agy CLI (${this.agyBin})：${err.message}`));
      }
      this.proc = null;
    });

    proc.on('close', (code) => {
      if (this.proc === proc) {
        this.proc = null;
      }
      if (this.pendingTurn) {
        const { reject, timer } = this.pendingTurn;
        clearTimeout(timer);
        this.pendingTurn = null;
        const hint = this.stderrTail.trim()
          ? `：${this.stderrTail.trim().slice(0, 200)}`
          : ` (exit ${code})`;
        reject(new Error(`agy 程序提前結束${hint}`));
      }
    });

    return proc;
  }

  _handleEventLine(line) {
    let evt;
    try {
      evt = JSON.parse(line);
    } catch {
      return;
    }

    if (evt.event === 'result' && this.pendingTurn) {
      const { resolve, reject, timer } = this.pendingTurn;
      clearTimeout(timer);
      this.pendingTurn = null;
      this.turnCount++;
      this._resetIdleTimer();

      const res = evt.result || {};
      if (res.status !== 'SUCCESS') {
        const msg = res.error || `agy 回傳狀態 ${res.status || 'UNKNOWN'}`;
        this.disposeWorker();
        reject(new Error(msg));
        return;
      }

      const items = extractItemsFromResult(res);
      if (!items) {
        this.disposeWorker();
        reject(new Error('agy 回傳格式無法解析為翻譯 JSON'));
        return;
      }

      resolve(items);
    }
  }

  _sendTurn(prompt, timeoutMs = 75000) {
    return new Promise((resolve, reject) => {
      let proc;
      try {
        proc = this._ensureWorker();
      } catch (err) {
        reject(err);
        return;
      }

      const timer = setTimeout(() => {
        if (this.pendingTurn) {
          this.pendingTurn = null;
          this.disposeWorker();
          reject(new Error('agy 翻譯逾時，請稍後重試'));
        }
      }, timeoutMs);

      this.pendingTurn = { resolve, reject, timer };

      const message = JSON.stringify({
        event: 'user',
        message: { content: prompt }
      });

      try {
        proc.stdin.write(message + '\n');
      } catch (err) {
        clearTimeout(timer);
        this.pendingTurn = null;
        this.disposeWorker();
        reject(new Error(`寫入 agy 失敗：${err.message}`));
      }
    });
  }

  /**
   * Translate an entire song's lyric lines progressively in waves.
   * Calls onPartial(translatedMapByText, { wave, totalWaves }) after each wave.
   * Returns complete Map<originalText, { furigana, zh }>, or null if cancelled.
   */
  async translateSong({ title, artist, lines, startIndex = 0, onPartial }) {
    this.cancelCurrent();
    const myJobId = ++this.activeJobId;

    const waves = buildTranslationWaves(lines, startIndex);
    const resultMap = new Map();

    if (waves.length === 0) {
      return resultMap;
    }

    for (let w = 0; w < waves.length; w++) {
      if (myJobId !== this.activeJobId) {
        return null;
      }

      const waveItems = waves[w];
      const prompt = buildPrompt({
        title,
        artist,
        items: waveItems,
        waveIndex: w,
        totalWaves: waves.length
      });

      let translatedItems;
      try {
        translatedItems = await this._sendTurn(prompt);
      } catch (err) {
        if (err && err.message === 'CANCELLED') {
          return null;
        }
        // Retry once on cold worker if the warm worker died mid-session
        if (myJobId !== this.activeJobId) return null;
        this.disposeWorker();
        translatedItems = await this._sendTurn(prompt);
      }

      if (myJobId !== this.activeJobId) {
        return null;
      }

      const idToOriginal = new Map(waveItems.map((item) => [item.id, item.text]));
      for (const item of translatedItems) {
        const orig = idToOriginal.get(item.id);
        if (!orig) continue;
        resultMap.set(orig, {
          furigana: typeof item.f === 'string' && item.f.trim() ? item.f.trim() : orig,
          zh: typeof item.zh === 'string' ? item.zh.trim() : ''
        });
      }

      if (typeof onPartial === 'function') {
        onPartial(resultMap, { wave: w + 1, totalWaves: waves.length });
      }
    }

    return resultMap;
  }
}

module.exports = {
  AgyTranslator,
  buildTranslationWaves,
  extractItemsFromResult,
  resolveAgyBinary
};
