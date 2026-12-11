// manifest 用の静的アイコン PNG を生成する（依存なし）
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

const OUT = path.join(__dirname, "..", "com.sandats.claude-code.sdPlugin", "imgs");

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(size, pixel) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      const [r, g, b, a] = pixel((x + 0.5) / size, (y + 0.5) / size);
      raw.set([r, g, b, a], y * (size * 4 + 1) + 1 + x * 4);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0)),
  ]);
}

// 塗りつぶし円 + 記号（✓ / ✕ / i / 星）
const distSeg = (px, py, ax, ay, bx, by) => {
  const dx = bx - ax, dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
};
const shapes = {
  yes: { color: [31, 157, 85], segs: [[0.3, 0.52, 0.45, 0.67], [0.45, 0.67, 0.72, 0.36]] },
  no: { color: [214, 69, 69], segs: [[0.33, 0.33, 0.67, 0.67], [0.67, 0.33, 0.33, 0.67]] },
  info: { color: [217, 119, 87], segs: [[0.5, 0.45, 0.5, 0.72], [0.5, 0.3, 0.5, 0.3]] },
  // M の字
  model: { color: [217, 119, 87], segs: [[0.3, 0.7, 0.3, 0.3], [0.3, 0.3, 0.5, 0.55], [0.5, 0.55, 0.7, 0.3], [0.7, 0.3, 0.7, 0.7]] },
  // 棒グラフ
  cost: { color: [224, 179, 65], segs: [[0.32, 0.7, 0.32, 0.55], [0.5, 0.7, 0.5, 0.42], [0.68, 0.7, 0.68, 0.3]] },
  // 稲妻
  cache: { color: [95, 179, 217], segs: [[0.58, 0.26, 0.4, 0.52], [0.4, 0.52, 0.6, 0.48], [0.6, 0.48, 0.42, 0.74]] },
  // ゲージ（横棒 3 本）
  context: { color: [165, 139, 217], segs: [[0.3, 0.36, 0.7, 0.36], [0.3, 0.5, 0.6, 0.5], [0.3, 0.64, 0.45, 0.64]] },
  plugin: { color: [217, 119, 87], segs: [[0.5, 0.25, 0.5, 0.75], [0.25, 0.5, 0.75, 0.5], [0.32, 0.32, 0.68, 0.68], [0.68, 0.32, 0.32, 0.68]] },
};

fs.mkdirSync(OUT, { recursive: true });
for (const [name, { color, segs }] of Object.entries(shapes)) {
  const draw = (x, y) => {
    if (Math.hypot(x - 0.5, y - 0.5) > 0.46) return [0, 0, 0, 0];
    const onMark = segs.some((s) => distSeg(x, y, ...s) < 0.065);
    return onMark ? [255, 255, 255, 255] : [...color, 255];
  };
  for (const [suffix, size] of [["", 72], ["@2x", 144]]) {
    fs.writeFileSync(path.join(OUT, `${name}${suffix}.png`), png(size, draw));
  }
}
console.log("icons written to", OUT);
