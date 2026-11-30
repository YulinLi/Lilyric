'use strict';

const zlib = require('zlib');

/**
 * Pure-JS minimal 32x32 RGBA PNG encoder for a crisp custom tray & taskbar icon
 * (a glowing indigo-rose gradient rounded tile with a minimalist musical note / lyric bar motif).
 */
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function generateTrayIconPng(size = 32) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const rCorner = size * 0.24;

  const setPx = (x, y, r, g, b, a) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    const off = y * (size * 4 + 1) + 1 + x * 4;
    const srcA = a / 255;
    const dstA = raw[off + 3] / 255;
    const outA = srcA + dstA * (1 - srcA);
    if (outA <= 0) return;
    raw[off] = Math.round((r * srcA + raw[off] * dstA * (1 - srcA)) / outA);
    raw[off + 1] = Math.round((g * srcA + raw[off + 1] * dstA * (1 - srcA)) / outA);
    raw[off + 2] = Math.round((b * srcA + raw[off + 2] * dstA * (1 - srcA)) / outA);
    raw[off + 3] = Math.round(outA * 255);
  };

  // Rounded gradient squircle background (rose-pink to deep indigo, Apple Music + night vibe)
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0; // filter byte
    for (let x = 0; x < size; x++) {
      const cx = Math.max(rCorner, Math.min(size - 1 - rCorner, x));
      const cy = Math.max(rCorner, Math.min(size - 1 - rCorner, y));
      const dist = Math.hypot(x - cx, y - cy);
      const alpha = Math.max(0, Math.min(1, rCorner + 0.6 - dist));
      if (alpha > 0) {
        const t = (x + y) / (2 * size);
        const r = Math.round(250 * (1 - t) + 99 * t);
        const g = Math.round(62 * (1 - t) + 102 * t);
        const b = Math.round(115 * (1 - t) + 241 * t);
        setPx(x, y, r, g, b, Math.round(alpha * 255));
      }
    }
  }

  // Draw crisp white bilingual lyric bars + note accent
  const drawRect = (x0, y0, w, h, alpha = 255) => {
    for (let y = Math.floor(y0); y < Math.ceil(y0 + h); y++) {
      for (let x = Math.floor(x0); x < Math.ceil(x0 + w); x++) {
        setPx(x, y, 255, 255, 255, alpha);
      }
    }
  };

  // Upper ruby dots
  drawRect(size * 0.22, size * 0.24, size * 0.14, size * 0.06, 200);
  drawRect(size * 0.44, size * 0.24, size * 0.18, size * 0.06, 200);
  // Main JP lyric bar
  drawRect(size * 0.18, size * 0.36, size * 0.64, size * 0.12, 255);
  // Secondary ZH translation bar
  drawRect(size * 0.24, size * 0.57, size * 0.52, size * 0.10, 225);
  // Subtle third line
  drawRect(size * 0.32, size * 0.75, size * 0.36, size * 0.07, 150);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', idat),
    makeChunk('IEND', Buffer.alloc(0))
  ]);
}

module.exports = { generateTrayIconPng };
