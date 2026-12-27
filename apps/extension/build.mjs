/** Bundles the extension into dist/ and draws its PNG icons (no binary assets in the repository). */
import { build } from 'esbuild';
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { deflateSync, crc32 } from 'node:zlib';

rmSync('dist', { recursive: true, force: true });
mkdirSync('dist/icons', { recursive: true });
cpSync('static', 'dist', { recursive: true });
const common = { bundle: true, target: 'chrome120', legalComments: 'none', outdir: 'dist' };
await build({ ...common, entryPoints: ['src/background.ts', 'src/popup.ts'], format: 'esm' });
await build({ ...common, entryPoints: ['src/picker.ts'], format: 'iife' });

function icon(size) {
  const pts = [[5, 17], [10, 17], [13, 9], [18, 24], [21, 17], [27, 17]].map(([x, y]) => [(x / 32) * size, (y / 32) * size]);
  const half = Math.max(0.8, (1.4 / 32) * size), r = size / 4;
  const seg = (px, py, [ax, ay], [bx, by]) => {
    const t = Math.max(0, Math.min(1, ((px - ax) * (bx - ax) + (py - ay) * (by - ay)) / ((bx - ax) ** 2 + (by - ay) ** 2)));
    return Math.hypot(px - ax - t * (bx - ax), py - ay - t * (by - ay));
  };
  const rows = [];
  for (let y = 0; y < size; y++) {
    const row = Buffer.alloc(1 + size * 4);
    for (let x = 0; x < size; x++) {
      const px = x + 0.5, py = y + 0.5;
      const dx = Math.max(r - px, px - (size - r), 0), dy = Math.max(r - py, py - (size - r), 0);
      const alpha = Math.max(0, Math.min(1, r - Math.hypot(dx, dy) + 0.5));
      const d = Math.min(...pts.slice(1).map((p, i) => seg(px, py, pts[i], p)));
      const line = Math.max(0, Math.min(1, half - d + 0.5));
      [109, 92, 232].forEach((c, i) => (row[1 + x * 4 + i] = Math.round(c + (255 - c) * line)));
      row[4 + x * 4] = Math.round(alpha * 255);
    }
    rows.push(row);
  }
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]), out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13); head.writeUInt32BE(size, 0); head.writeUInt32BE(size, 4); head[8] = 8; head[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
}
for (const s of [16, 32, 48, 128]) writeFileSync(`dist/icons/${s}.png`, icon(s));
console.log('extension built in apps/extension/dist');
