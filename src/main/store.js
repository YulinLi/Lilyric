'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_SETTINGS = {
  mode: 'compact', // 'compact' | 'full'
  showFurigana: true,
  showTranslation: true,
  model: 'gemini-3.8-flash-low',
  preferredSource: 'auto',
  opacity: 0.78, // 0.0 (transparent text-only) -> 0.95 (dark glass)
  fontScale: 1.0, // 0.75 -> 1.6
  alwaysOnTop: true,
  compactBounds: { width: 760, height: 148, x: null, y: null },
  fullBounds: { width: 460, height: 640, x: null, y: null }
};

class LocalStore {
  constructor(dataDir) {
    this.dataDir = dataDir || path.join(__dirname, '../../data');
    this.cacheDir = path.join(this.dataDir, 'cache');
    this.settingsPath = path.join(this.dataDir, 'settings.json');
    this._ensureDirs();
    this.settings = this._loadSettings();
  }

  _ensureDirs() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(this.cacheDir, { recursive: true });
  }

  _loadSettings() {
    try {
      if (fs.existsSync(this.settingsPath)) {
        const raw = JSON.parse(fs.readFileSync(this.settingsPath, 'utf8'));
        return {
          ...DEFAULT_SETTINGS,
          ...raw,
          compactBounds: { ...DEFAULT_SETTINGS.compactBounds, ...(raw.compactBounds || {}) },
          fullBounds: { ...DEFAULT_SETTINGS.fullBounds, ...(raw.fullBounds || {}) }
        };
      }
    } catch {
      // Fall back to defaults on corrupted file
    }
    return {
      ...DEFAULT_SETTINGS,
      compactBounds: { ...DEFAULT_SETTINGS.compactBounds },
      fullBounds: { ...DEFAULT_SETTINGS.fullBounds }
    };
  }

  getSettings() {
    return this.settings;
  }

  updateSettings(patch) {
    this.settings = {
      ...this.settings,
      ...patch,
      compactBounds: patch.compactBounds
        ? { ...this.settings.compactBounds, ...patch.compactBounds }
        : this.settings.compactBounds,
      fullBounds: patch.fullBounds
        ? { ...this.settings.fullBounds, ...patch.fullBounds }
        : this.settings.fullBounds
    };
    this._writeJsonAtomic(this.settingsPath, this.settings);
    return this.settings;
  }

  makeTrackHash(title, artist) {
    const key = `${(title || '').trim().toLowerCase()}||${(artist || '').trim().toLowerCase()}`;
    return crypto.createHash('sha1').update(key).digest('hex').slice(0, 20);
  }

  _cacheFilePath(trackHash) {
    return path.join(this.cacheDir, `${trackHash}.json`);
  }

  getCachedTrack(trackHash) {
    try {
      const fp = this._cacheFilePath(trackHash);
      if (!fs.existsSync(fp)) return null;
      return JSON.parse(fs.readFileSync(fp, 'utf8'));
    } catch {
      return null;
    }
  }

  saveCachedTrack(trackHash, record) {
    const fp = this._cacheFilePath(trackHash);
    const payload = {
      ...record,
      updatedAt: Date.now()
    };
    this._writeJsonAtomic(fp, payload);
    return payload;
  }

  updateTrackOffset(trackHash, offsetMs) {
    const existing = this.getCachedTrack(trackHash) || {};
    existing.userOffsetMs = offsetMs;
    return this.saveCachedTrack(trackHash, existing);
  }

  clearCache() {
    let removed = 0;
    try {
      const files = fs.readdirSync(this.cacheDir);
      for (const f of files) {
        if (f.endsWith('.json')) {
          fs.unlinkSync(path.join(this.cacheDir, f));
          removed++;
        }
      }
    } catch {
      // ignore
    }
    return removed;
  }

  getCacheStats() {
    try {
      const files = fs.readdirSync(this.cacheDir).filter((f) => f.endsWith('.json'));
      return { count: files.length };
    } catch {
      return { count: 0 };
    }
  }

  _writeJsonAtomic(filePath, obj) {
    this._ensureDirs();
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
    fs.renameSync(tmp, filePath);
  }
}

module.exports = {
  LocalStore,
  DEFAULT_SETTINGS
};
