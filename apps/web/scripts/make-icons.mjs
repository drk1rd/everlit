// Draws the Everlit app icons (a warm light on a dark tile) as PNGs, no image tools needed.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const out = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'public');

function crc32(buf) {
  let c,
    crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

function png(size, { maskable = false } = {}) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const cx = size / 2,
    cy = size / 2;
  const tileR = maskable ? size : size * 0.5; // maskable fills the whole square
  const corner = size * 0.22;
  const light = size * 0.16;
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      const i = y * (size * 4 + 1) + 1 + x * 4;
      // Rounded tile (or full square for maskable).
      const dx = Math.max(Math.abs(x + 0.5 - cx) - (tileR - corner), 0);
      const dy = Math.max(Math.abs(y + 0.5 - cy) - (tileR - corner), 0);
      const inTile = maskable || Math.hypot(dx, dy) <= corner;
      if (!inTile) {
        raw[i + 3] = 0;
        continue;
      }
      const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
      // Base tile colour, with an amber glow fading out from the centre light.
      let r = 14,
        g = 14,
        b = 16;
      const glow = Math.max(0, 1 - d / (size * 0.42)) ** 2;
      r += (251 - r) * glow * 0.55;
      g += (191 - g) * glow * 0.45;
      b += (36 - b) * glow * 0.2;
      if (d <= light) {
        const t = d / light;
        r = 255;
        g = 214 - 40 * t;
        b = 90 - 50 * t;
      }
      raw[i] = Math.round(r);
      raw[i + 1] = Math.round(g);
      raw[i + 2] = Math.round(b);
      raw[i + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, 'icon-192.png'), png(192));
fs.writeFileSync(path.join(out, 'icon-512.png'), png(512));
fs.writeFileSync(path.join(out, 'icon-maskable-512.png'), png(512, { maskable: true }));
fs.writeFileSync(path.join(out, 'apple-touch-icon.png'), png(180, { maskable: true }));
console.log('icons written');
