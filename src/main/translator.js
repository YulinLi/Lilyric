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

  const safeStart = Math.max(0, Math.min(startIndex, lines.length - 1));
  const indices = [];
  for (let i = safeStart; i < lines.length; i++) indices.push(i);
  for (let i = 0; i < safeStart; i++) indices.push(i);

  for (const idx of indices) {
    const line = lines[idx];
    const text = (line && line.text ? line.text : '').trim();
    if (!text) continue;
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

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Persistent warm agy CLI worker using `--input-format stream-json --output-format stream-json --json-schema`.
 * Every worker instance is isolated by a unique workerId so delayed close/stdout/error events from a
 * disposed worker can NEVER corrupt or reject a newly spawned worker's active turn.
 */
class AgyTranslator {
  constructor({ model = 'gemini-3.8-flash-low', dataDir, spawnFn } = {}) {
    this.model = model;
    this.dataDir = dataDir || path.join(__dirname, '../../data');
    this.schemaPath = path.join(this.dataDir, 'translation-schema.json');
    this.logPath = path.join(this.dataDir, 'app.log');
    this.agyBin = resolveAgyBinary();
    this.spawnFn = spawnFn || spawn;

    this.proc = null;
    this.workerId = 0;
    this.turnCount = 0;
    this.maxTurnsPerWorker = 6;
    this.idleTimer = null;
    this.idleTimeoutMs = 5 * 60 * 1000;

    this.pendingTurn = null; // { workerId, resolve, reject, timer }
    this.activeJobId = 0;

    this._ensureSchemaFile();
  }

  _log(message) {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const line = `[${new Date().toISOString()}] [translator] ${message}\n`;
      if (fs.existsSync(this.logPath) && fs.statSync(this.logPath).size > 180 * 1024) {
        const tail = fs.readFileSync(this.logPath, 'utf8').slice(-80 * 1024);
        fs.writeFileSync(this.logPath, tail + line, 'utf8');
      } else {
        fs.appendFileSync(this.logPath, line, 'utf8');
      }
    } catch {
      // never fail on logging
    }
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
      const oldProc = this.proc;
      // Detach immediately BEFORE killing so delayed close/error events from oldProc are ignored!
      this.proc = null;
      this.turnCount = 0;
      try {
        if (oldProc.stdin && !oldProc.stdin.destroyed) {
          oldProc.stdin.end();
        }
      } catch {
        // ignore
      }
      try {
        oldProc.kill();
      } catch {
        // ignore
      }
      // Safety net: force-kill if Windows process ignores graceful close
      const forceTimer = setTimeout(() => {
        try {
          if (oldProc.exitCode === null && !oldProc.killed) {
            oldProc.kill('SIGKILL');
          }
        } catch {
          // ignore
        }
      }, 1500);
      if (typeof forceTimer.unref === 'function') forceTimer.unref();
    }
  }

  _resetIdleTimer() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (!this.pendingTurn) {
        this.disposeWorker();
      }
    }, this.idleTimeoutMs);
    if (typeof this.idleTimer.unref === 'function') this.idleTimer.unref();
  }

  _ensureWorker() {
    if (
      this.proc &&
      !this.proc.killed &&
      this.proc.exitCode === null &&
      this.turnCount < this.maxTurnsPerWorker
    ) {
      return { proc: this.proc, workerId: this.workerId };
    }

    this.disposeWorker();
    this._ensureSchemaFile();

    // Note: Do NOT pass --print-timeout to a persistent stream-json worker; we enforce
    // a clean per-turn timeout in JS so the warm worker is never killed by a session-lifetime timer.
    const args = [
      '--model',
      this.model,
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--json-schema',
      this.schemaPath,
      '--disable-slash-commands'
    ];

    const workDir = path.join(this.dataDir, 'agy-cwd');
    fs.mkdirSync(workDir, { recursive: true });

    const myWorkerId = ++this.workerId;
    const proc = this.spawnFn(this.agyBin, args, {
      cwd: workDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });

    this.proc = proc;
    this.turnCount = 0;

    // Worker-local buffers (never shared across worker generations!)
    let stdoutBuffer = '';
    let stderrTail = '';

    if (proc.stdin) {
      proc.stdin.on('error', (err) => {
        if (this.proc !== proc) return;
        this._log(`worker#${myWorkerId} stdin error: ${err.message}`);
      });
    }

    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      if (this.proc !== proc) return;
      stdoutBuffer += chunk;
      let idx;
      while ((idx = stdoutBuffer.indexOf('\n')) !== -1) {
        const line = stdoutBuffer.slice(0, idx).trim();
        stdoutBuffer = stdoutBuffer.slice(idx + 1);
        if (!line) continue;
        this._handleEventLine(myWorkerId, proc, line);
      }
    });

    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-1200);
    });

    proc.on('error', (err) => {
      if (this.proc === proc) {
        this.proc = null;
      }
      if (this.pendingTurn && this.pendingTurn.workerId === myWorkerId) {
        const { reject, timer } = this.pendingTurn;
        clearTimeout(timer);
        this.pendingTurn = null;
        this._log(`worker#${myWorkerId} spawn error: ${err.message}`);
        reject(new Error(`無法啟動 agy CLI (${this.agyBin})：${err.message}`));
      }
    });

    proc.on('close', (code, signal) => {
      const wasCurrent = this.proc === proc;
      if (wasCurrent) {
        this.proc = null;
      }
      // CRITICAL GUARD: only reject if this exact worker owns the currently pending turn!
      if (this.pendingTurn && this.pendingTurn.workerId === myWorkerId) {
        const { reject, timer } = this.pendingTurn;
        clearTimeout(timer);
        this.pendingTurn = null;
        const hint = stderrTail.trim()
          ? `：${stderrTail.trim().slice(0, 200)}`
          : ` (exit ${code ?? signal ?? 'unknown'})`;
        this._log(`worker#${myWorkerId} closed unexpectedly${hint}`);
        reject(new Error(`agy 程序提前結束${hint}`));
      }
    });

    return { proc, workerId: myWorkerId };
  }

  _handleEventLine(workerId, proc, line) {
    if (this.proc !== proc) return;
    let evt;
    try {
      evt = JSON.parse(line);
    } catch {
      return;
    }

    if (evt.event === 'result' && this.pendingTurn && this.pendingTurn.workerId === workerId) {
      const { resolve, reject, timer } = this.pendingTurn;
      clearTimeout(timer);
      this.pendingTurn = null;
      this.turnCount++;
      this._resetIdleTimer();

      const res = evt.result || {};
      if (res.status !== 'SUCCESS') {
        const msg = res.error || `agy 回傳狀態 ${res.status || 'UNKNOWN'}`;
        this._log(`worker#${workerId} result status=${res.status}: ${msg}`);
        this.disposeWorker();
        reject(new Error(msg));
        return;
      }

      const items = extractItemsFromResult(res);
      if (!items) {
        this._log(`worker#${workerId} invalid JSON response: ${(res.response || '').slice(0, 200)}`);
        this.disposeWorker();
        reject(new Error('agy 回傳格式無法解析為翻譯 JSON'));
        return;
      }

      resolve(items);
    }
  }

  _sendTurn(prompt, timeoutMs = 90000) {
    return new Promise((resolve, reject) => {
      let worker;
      try {
        worker = this._ensureWorker();
      } catch (err) {
        reject(err);
        return;
      }

      const { proc, workerId } = worker;
      const timer = setTimeout(() => {
        if (this.pendingTurn && this.pendingTurn.workerId === workerId) {
          this.pendingTurn = null;
          this._log(`worker#${workerId} turn timed out after ${timeoutMs}ms`);
          this.disposeWorker();
          reject(new Error('agy 翻譯逾時，請稍後重試'));
        }
      }, timeoutMs);

      this.pendingTurn = { workerId, resolve, reject, timer };

      const message = JSON.stringify({
        event: 'user',
        message: { content: prompt }
      });

      try {
        proc.stdin.write(message + '\n');
      } catch (err) {
        clearTimeout(timer);
        if (this.pendingTurn && this.pendingTurn.workerId === workerId) {
          this.pendingTurn = null;
        }
        this.disposeWorker();
        reject(new Error(`寫入 agy 失敗：${err.message}`));
      }
    });
  }

  /**
   * Translate an entire song's lyric lines progressively in waves.
   * Retries up to 2 times on transient CLI/network failures with fresh worker & short backoff.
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

      let translatedItems = null;
      let lastErr = null;

      for (let attempt = 0; attempt < 3; attempt++) {
        if (myJobId !== this.activeJobId) return null;
        try {
          translatedItems = await this._sendTurn(prompt);
          lastErr = null;
          break;
        } catch (err) {
          if (err && err.message === 'CANCELLED') {
            return null;
          }
          lastErr = err;
          this._log(`song="${title}" wave=${w + 1}/${waves.length} attempt=${attempt + 1} failed: ${err.message}`);
          if (myJobId !== this.activeJobId) return null;
          this.disposeWorker();
          if (attempt < 2) {
            await delay(attempt === 0 ? 450 : 1200);
          }
        }
      }

      if (lastErr) {
        throw lastErr;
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
