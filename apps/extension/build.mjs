/**
 * Bundles the extension into dist/ and draws its PNG icons.
 *
 * With --store it builds into build/store/ instead and packs that as the ZIP file the Chrome Web Store takes.
 * PULSE_SERVER_URL=https://… then ties the extension to that one server: users are not asked for an address, and the
 * extension may contact nothing else. Without it, users enter the address of their own server.
 */
import { build } from 'esbuild';
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { crc32, deflateRawSync, deflateSync } from 'node:zlib';

const store = process.argv.includes('--store');
const dir = process.env.STORE_BUILD_DIR ?? 'build';
const out = store ? join(dir, 'store') : 'dist';
let server = '';
if (store && process.env.PULSE_SERVER_URL) {
  const url = new URL(process.env.PULSE_SERVER_URL);
  if (url.protocol !== 'https:') throw new Error('PULSE_SERVER_URL must start with https://');
  server = url.origin;
}

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, 'icons'), { recursive: true });
cpSync('static', out, { recursive: true });
if (store) {
  const manifest = JSON.parse(readFileSync('static/manifest.json', 'utf8'));
  if (server) {
    manifest.host_permissions = [`https://${new URL(server).hostname}/*`];
    delete manifest.optional_host_permissions;
  } else {
    // Nothing is granted at install; Chrome asks when the user connects to a server.
    manifest.optional_host_permissions = [...manifest.optional_host_permissions, ...manifest.host_permissions];
    delete manifest.host_permissions;
  }
  writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2));
}
const define = { __FIXED_SERVER__: JSON.stringify(server), __DEFAULT_SERVER__: JSON.stringify(store ? '' : 'http://localhost:4000') };
const common = { bundle: true, target: 'chrome120', legalComments: 'none', outdir: out, define };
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
for (const s of [16, 32, 48, 128]) writeFileSync(join(out, 'icons', `${s}.png`), icon(s));
console.log(`extension built in ${resolve(out)}`);

/** A plain ZIP with fixed dates, so the same source always gives the same file. */
function zip(dir) {
  const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
  const names = files.map((f) => join(f.parentPath ?? f.path, f.name).slice(dir.length + 1).replaceAll('\\', '/')).sort();
  const parts = [], central = [];
  let offset = 0;
  for (const name of names) {
    const data = readFileSync(join(dir, name)), packed = deflateRawSync(data, { level: 9 }), path = Buffer.from(name);
    // version, flags, method, time, date (1 January 2020), checksum, sizes, name length, extra length
    const head = Buffer.alloc(26);
    head.writeUInt16LE(20, 0); head.writeUInt16LE(8, 4); head.writeUInt16LE(0x5021, 8); head.writeUInt32LE(crc32(data), 10);
    head.writeUInt32LE(packed.length, 14); head.writeUInt32LE(data.length, 18); head.writeUInt16LE(path.length, 22);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    parts.push(Buffer.from('PK\x03\x04', 'latin1'), head, path, packed);
    central.push(Buffer.from('PK\x01\x02\x14\x00', 'latin1'), head, tail, path);
    offset += 30 + path.length + packed.length;
  }
  const index = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(names.length, 8); end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(index.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, index, end]);
}
if (store) {
  const { version } = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
  const file = join(dir, `pulse-extension-${version}.zip`);
  writeFileSync(file, zip(out));
  console.log(`packed as ${resolve(file)}, ${server ? `connects to ${server}` : 'users enter their own server address'}`);
}
