/**
 * Raw snapshot storage. Large HTML is kept out of frequently queried rows: the database stores only
 * the key and hash. The filesystem implementation suits a single node or a mounted volume; an
 * S3-compatible implementation can replace it behind the same interface.
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

export interface BlobStore {
  put(key: string, data: Buffer): Promise<void>;
  get(key: string): Promise<Buffer | null>;
  deletePrefix(prefix: string): Promise<void>;
}

export const BLOB_STORE = Symbol('BLOB_STORE');

export class FsBlobStore implements BlobStore {
  private readonly root: string;
  constructor(root: string) {
    this.root = resolve(root);
  }

  private path(key: string): string {
    if (!/^[a-z0-9/_.-]+$/i.test(key) || key.includes('..')) throw new Error('Invalid blob key');
    const p = resolve(join(this.root, key));
    if (!p.startsWith(this.root + sep)) throw new Error('Invalid blob key');
    return p;
  }

  async put(key: string, data: Buffer): Promise<void> {
    const p = this.path(key);
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, gzipSync(data));
  }

  async get(key: string): Promise<Buffer | null> {
    try {
      return gunzipSync(await readFile(this.path(key)));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  async deletePrefix(prefix: string): Promise<void> {
    await rm(this.path(prefix.replace(/\/$/, '')), { recursive: true, force: true });
  }
}

export class MemoryBlobStore implements BlobStore {
  readonly data = new Map<string, Buffer>();
  async put(key: string, data: Buffer) {
    this.data.set(key, Buffer.from(data));
  }
  async get(key: string) {
    return this.data.get(key) ?? null;
  }
  async deletePrefix(prefix: string) {
    for (const k of [...this.data.keys()]) if (k.startsWith(prefix)) this.data.delete(k);
  }
}
