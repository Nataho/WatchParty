import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { MAX_FOLDER_DEPTH, isVideoFileName, videoMime } from './paths.js';

const HEAD_TAIL_BYTES = 1024 * 1024;
const CACHE_VERSION = 1;

export class VideoLibrary {
  constructor(videosDir, dataDir, logger = console) {
    this.videosDir = videosDir;
    this.cacheFile = path.join(dataDir, 'library.json');
    this.logger = logger;
    this.cache = { version: CACHE_VERSION, entries: {} };
    this.videos = [];
    this.folders = [];
    this.byId = new Map();
    this.scanPromise = null;
  }

  async init() {
    await this.loadCache();
    await this.scan();
  }

  async loadCache() {
    try {
      const raw = (await fs.readFile(this.cacheFile, 'utf8')).replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw);
      if (parsed && parsed.version === CACHE_VERSION && parsed.entries && typeof parsed.entries === 'object') {
        this.cache = { version: CACHE_VERSION, entries: parsed.entries };
      }
    } catch (err) {
      if (err.code !== 'ENOENT') {
        this.logger.warn?.('[library] could not read cache:', err.message);
      }
    }
  }

  async scan() {
    if (this.scanPromise) return this.scanPromise;
    this.scanPromise = this.scanNow().finally(() => {
      this.scanPromise = null;
    });
    return this.scanPromise;
  }

  async scanNow() {
    const nextEntries = {};
    const videos = [];
    const folders = [];
    const byId = new Map();
    let dirty = false;

    const walk = async (dir, relativeDir, depth) => {
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch (err) {
        if (err.code === 'ENOENT') {
          if (!relativeDir) await fs.mkdir(dir, { recursive: true });
          return;
        }
        throw err;
      }

      entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        if (entry.isSymbolicLink()) continue;

        const childPath = path.join(dir, entry.name);
        const childRelative = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;

        if (entry.isDirectory()) {
          folders.push(childRelative);
          if (depth < MAX_FOLDER_DEPTH) {
            await walk(childPath, childRelative, depth + 1);
          }
          continue;
        }

        if (!entry.isFile() || !isVideoFileName(entry.name)) continue;

        let stat;
        try {
          stat = await fs.stat(childPath);
        } catch {
          continue;
        }
        if (!stat.isFile() || stat.size === 0) continue;

        const cached = this.cache.entries[childPath];
        let fingerprint;

        if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
          fingerprint = cached.fingerprint;
          nextEntries[childPath] = cached;
        } else {
          try {
            fingerprint = await fingerprintFile(childPath, stat.size);
          } catch (err) {
            this.logger.warn?.(`[library] could not read ${entry.name}:`, err.message);
            continue;
          }
          nextEntries[childPath] = {
            fingerprint,
            size: stat.size,
            mtimeMs: stat.mtimeMs,
          };
          dirty = true;
        }

        const id = fingerprint.slice(0, 24);
        const video = {
          id,
          fingerprint,
          name: entry.name,
          relativePath: childRelative,
          folder: relativeDir,
          path: childPath,
          size: stat.size,
          mime: videoMime(entry.name),
          ext: path.extname(entry.name).toLowerCase(),
          mtimeMs: stat.mtimeMs,
        };

        videos.push(video);
        if (!byId.has(id)) byId.set(id, video);
      }
    };

    await walk(this.videosDir, '', 0);

    const oldKeys = Object.keys(this.cache.entries);
    if (oldKeys.some((key) => !(key in nextEntries))) dirty = true;

    this.cache = { version: CACHE_VERSION, entries: nextEntries };
    this.videos = videos.sort((a, b) =>
      a.relativePath.localeCompare(b.relativePath, undefined, { sensitivity: 'base' }),
    );
    this.folders = folders.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
    this.byId = byId;

    if (dirty) {
      await this.saveCache().catch((err) => {
        this.logger.warn?.('[library] could not save cache:', err.message);
      });
    }

    return this.videos;
  }

  async saveCache() {
    const tmp = `${this.cacheFile}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(this.cache, null, 2), 'utf8');
    await fs.rename(tmp, this.cacheFile);
  }

  get(id) {
    return this.byId.get(String(id || '')) || null;
  }

  getByPath(relativePath) {
    return this.videos.find((video) => video.relativePath === relativePath) || null;
  }

  list() {
    return this.videos;
  }

  listFolders() {
    return this.folders;
  }
}

export async function fingerprintFile(filePath, size) {
  const hash = createHash('sha256');
  hash.update(`watchparty:${size}:`);

  const handle = await fs.open(filePath, 'r');
  try {
    const headLen = Math.min(size, HEAD_TAIL_BYTES);
    const head = Buffer.allocUnsafe(headLen);
    await readExact(handle, head, 0, headLen, 0);
    hash.update(head);

    if (size > HEAD_TAIL_BYTES) {
      const tailLen = Math.min(size - HEAD_TAIL_BYTES, HEAD_TAIL_BYTES);
      const tail = Buffer.allocUnsafe(tailLen);
      await readExact(handle, tail, 0, tailLen, size - tailLen);
      hash.update(tail);
    }
  } finally {
    await handle.close();
  }

  return hash.digest('hex');
}

async function readExact(handle, buffer, offset, length, position) {
  let read = 0;
  while (read < length) {
    const { bytesRead } = await handle.read(buffer, offset + read, length - read, position + read);
    if (bytesRead === 0) break;
    read += bytesRead;
  }
  if (read !== length) throw new Error('Unexpected end of file while hashing');
}
