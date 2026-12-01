import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { diskInfo } from './disk.js';
import {
  assertNoSymlinks,
  fail,
  normalizeRelPath,
  relativeVideoPath,
  resolveInside,
  sanitizeFileName,
  uniquePath,
} from './paths.js';

export const UPLOAD_CHUNK_SIZE = 2 * 1024 * 1024;
export const MAX_UPLOAD_BYTES = 8 * 1024 ** 3;
export const MAX_CHUNK_BYTES = 4 * 1024 * 1024;

const META_VERSION = 1;
const STALE_UPLOAD_MS = 7 * 24 * 60 * 60 * 1000;
const ORPHAN_TEMP_MS = 24 * 60 * 60 * 1000;
const FREE_SPACE_MARGIN = 512 * 1024 ** 2;

export class UploadManager {
  constructor({ dataDir, videosDir, library, logger = console }) {
    this.videosDir = videosDir;
    this.library = library;
    this.logger = logger;
    this.uploadsDir = path.join(dataDir, 'uploads');
    this.metaFile = path.join(dataDir, 'uploads.json');
    this.records = new Map();
  }

  async init() {
    await fs.mkdir(this.uploadsDir, { recursive: true });
    await this.load();
    await this.cleanup();
  }

  async load() {
    try {
      const raw = (await fs.readFile(this.metaFile, 'utf8')).replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw);
      if (parsed?.version !== META_VERSION || !parsed.uploads || typeof parsed.uploads !== 'object') return;

      for (const [id, record] of Object.entries(parsed.uploads)) {
        if (!validRecord(record)) continue;
        const tempPath = this.tempPath(id);
        try {
          await fs.stat(tempPath);
        } catch {
          continue;
        }
        this.records.set(id, {
          id,
          folder: record.folder,
          name: record.name,
          size: record.size,
          createdAt: record.createdAt || Date.now(),
          updatedAt: record.updatedAt || Date.now(),
        });
      }
    } catch (err) {
      if (err.code !== 'ENOENT') this.logger.warn?.('[uploads] could not read metadata:', err.message);
    }
  }

  async save() {
    const uploads = {};
    for (const [id, record] of this.records) {
      uploads[id] = {
        folder: record.folder,
        name: record.name,
        size: record.size,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      };
    }
    const payload = JSON.stringify({ version: META_VERSION, uploads }, null, 2);
    const tmp = `${this.metaFile}.tmp`;
    await fs.writeFile(tmp, payload, 'utf8');
    await fs.rename(tmp, this.metaFile);
  }

  tempPath(id) {
    return path.join(this.uploadsDir, `${id}.part`);
  }

  async create({ folder, name, size }) {
    const normalizedFolder = normalizeRelPath(folder ?? '');
    const safeName = sanitizeFileName(name);
    const total = Number(size);

    if (!Number.isSafeInteger(total) || total <= 0) {
      throw fail(400, 'The file size is invalid.');
    }
    if (total > MAX_UPLOAD_BYTES) {
      throw fail(413, `Files over ${Math.round(MAX_UPLOAD_BYTES / 1024 ** 3)} GB are not supported.`);
    }

    const { abs: folderAbs } = resolveInside(this.videosDir, normalizedFolder);
    await assertNoSymlinks(this.videosDir, normalizedFolder);
    const stat = await fs.stat(folderAbs).catch(() => null);
    if (!stat?.isDirectory()) {
      throw fail(400, 'That destination folder does not exist. Create it in /admin first.');
    }

    const disk = await diskInfo(this.videosDir);
    if (disk.free != null && disk.free < total + FREE_SPACE_MARGIN) {
      throw fail(507, 'The server does not have enough free disk space for this upload.');
    }

    const id = randomUUID();
    await fs.writeFile(this.tempPath(id), Buffer.alloc(0));

    this.records.set(id, {
      id,
      folder: normalizedFolder,
      name: safeName,
      size: total,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    await this.save();

    return {
      id,
      received: 0,
      chunkSize: UPLOAD_CHUNK_SIZE,
      maxBytes: MAX_UPLOAD_BYTES,
    };
  }

  async status(id) {
    const record = this.records.get(id);
    if (!record) throw fail(404, 'Upload not found.');

    let stat;
    try {
      stat = await fs.stat(this.tempPath(id));
    } catch {
      this.records.delete(id);
      await this.save();
      throw fail(404, 'Upload not found.');
    }

    return {
      id,
      folder: record.folder,
      name: record.name,
      size: record.size,
      received: stat.size,
      chunkSize: UPLOAD_CHUNK_SIZE,
    };
  }

  async appendChunk(id, offset, buffer) {
    const record = this.records.get(id);
    if (!record) throw fail(404, 'Upload not found.');

    const temp = this.tempPath(id);
    const stat = await fs.stat(temp).catch(() => null);
    if (!stat) throw fail(404, 'Upload not found.');

    const received = stat.size;
    if (Number(offset) !== received) {
      const error = fail(409, 'The upload is out of sync. Resuming from the server offset.');
      error.received = received;
      throw error;
    }

    const chunk = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? []);
    if (!chunk.length) throw fail(400, 'Empty upload chunk.');
    if (chunk.length > MAX_CHUNK_BYTES) throw fail(413, 'Upload chunk is too large.');
    if (received + chunk.length > record.size) {
      throw fail(400, 'The upload is larger than the declared file size.');
    }

    await fs.appendFile(temp, chunk);
    record.updatedAt = Date.now();
    return { received: received + chunk.length };
  }

  async complete(id) {
    const record = this.records.get(id);
    if (!record) throw fail(404, 'Upload not found.');

    const temp = this.tempPath(id);
    const stat = await fs.stat(temp).catch(() => null);
    if (!stat) throw fail(404, 'Upload not found.');

    if (stat.size !== record.size) {
      const error = fail(400, 'The upload is not complete yet.');
      error.received = stat.size;
      throw error;
    }

    const { abs: folderAbs } = resolveInside(this.videosDir, record.folder);
    await assertNoSymlinks(this.videosDir, record.folder);
    const folderStat = await fs.stat(folderAbs).catch(() => null);
    if (!folderStat?.isDirectory()) {
      throw fail(400, 'The destination folder was removed. Create it again and retry.');
    }

    const unique = await uniquePath(folderAbs, record.name);

    try {
      await fs.rename(temp, unique.abs);
    } catch (err) {
      if (err.code !== 'EXDEV') throw err;
      await fs.copyFile(temp, unique.abs);
      await fs.unlink(temp);
    }

    this.records.delete(id);
    await this.save();

    await this.library.scan();
    const relativePath = relativeVideoPath(record.folder, unique.name);
    const video = this.library.getByPath(relativePath);

    return {
      video,
      relativePath,
      name: unique.name,
      folder: record.folder,
      size: record.size,
    };
  }

  async cancel(id) {
    const record = this.records.get(id);
    if (!record) return { cancelled: false };

    await fs.rm(this.tempPath(id), { force: true });
    this.records.delete(id);
    await this.save();
    return { cancelled: true };
  }

  async cleanup() {
    let dirty = false;
    const now = Date.now();

    for (const [id, record] of this.records) {
      const temp = this.tempPath(id);
      let stat;
      try {
        stat = await fs.stat(temp);
      } catch {
        this.records.delete(id);
        dirty = true;
        continue;
      }

      if (now - record.createdAt > STALE_UPLOAD_MS) {
        await fs.rm(temp, { force: true });
        this.records.delete(id);
        dirty = true;
      }
    }

    let files = [];
    try {
      files = await fs.readdir(this.uploadsDir);
    } catch {
      files = [];
    }

    for (const file of files) {
      if (!file.endsWith('.part')) continue;
      const id = file.slice(0, -5);
      if (this.records.has(id)) continue;
      const absolute = path.join(this.uploadsDir, file);
      try {
        const stat = await fs.stat(absolute);
        if (now - stat.mtimeMs > ORPHAN_TEMP_MS) await fs.rm(absolute, { force: true });
      } catch {
        // Already gone.
      }
    }

    if (dirty) await this.save();
  }
}

function validRecord(record) {
  return Boolean(
    record &&
      typeof record.folder === 'string' &&
      typeof record.name === 'string' &&
      Number.isSafeInteger(record.size) &&
      record.size > 0,
  );
}
