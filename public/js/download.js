import { appUrl } from './base.js';
import * as db from './db.js';

export const CHUNK_SIZE = 8 * 1024 * 1024;
const PARALLEL = 3;
const MAX_RETRIES = 4;

export async function ensureCached(video, { signal, onProgress } = {}) {
  const size = Number(video.size) || 0;
  if (size <= 0) throw new Error('This file has no readable size.');

  const totalChunks = Math.ceil(size / CHUNK_SIZE);
  let record = await db.getVideo(video.id);

  if (record?.complete) {
    const keys = await db.getChunkKeys(video.id);
    if (keys.length === totalChunks) {
      onProgress?.({ fraction: 1, done: size, total: size, speed: 0, complete: true });
      return { cached: true, totalChunks };
    }
    record.complete = false;
    await db.putVideo(record);
  }

  if (!record || record.size !== size) {
    if (record) await db.deleteVideo(video.id);
    record = {
      id: video.id,
      name: video.name,
      size,
      mime: video.mime,
      chunkSize: CHUNK_SIZE,
      totalChunks,
      received: 0,
      complete: false,
      cachedAt: Date.now(),
    };
    await db.putVideo(record);
  }

  const existing = new Set(await db.getChunkKeys(video.id));
  let done = 0;
  for (const index of existing) {
    done += db.chunkByteLength(size, index, CHUNK_SIZE);
  }

  const missing = [];
  for (let index = 0; index < totalChunks; index += 1) {
    if (!existing.has(index)) missing.push(index);
  }

  let speed = 0;
  let windowStart = performance.now();
  let windowBytes = done;
  let lastReport = 0;

  const report = (force = false) => {
    const now = performance.now();
    if (!force && now - lastReport < 180) return;
    lastReport = now;
    try {
      onProgress?.({
        fraction: done / size,
        done,
        total: size,
        speed,
        complete: false,
      });
    } catch {
      // A broken UI callback must not kill the download.
    }
  };

  report(true);
  let cursor = 0;

  const worker = async () => {
    for (;;) {
      if (signal?.aborted) throw abortError();
      const index = missing[cursor];
      cursor += 1;
      if (index === undefined) return;

      const length = db.chunkByteLength(size, index, CHUNK_SIZE);
      let attempt = 0;

      for (;;) {
        if (signal?.aborted) throw abortError();
        try {
          const blob = await fetchChunk(video.id, index, length, signal);
          await db.putChunk(video.id, index, blob);
          done += length;

          const now = performance.now();
          const elapsed = (now - windowStart) / 1000;
          if (elapsed >= 0.4) {
            speed = (done - windowBytes) / elapsed;
            windowStart = now;
            windowBytes = done;
          }
          report();
          break;
        } catch (error) {
          if (error?.name === 'AbortError') throw error;
          attempt += 1;
          if (attempt > MAX_RETRIES) throw error;
          await delay(350 * 2 ** (attempt - 1), signal);
        }
      }
    }
  };

  const workerCount = Math.min(PARALLEL, missing.length || 1);
  await Promise.all(Array.from({ length: workerCount }, worker));

  record.complete = true;
  record.received = totalChunks;
  record.cachedAt = Date.now();
  await db.putVideo(record);

  try {
    onProgress?.({ fraction: 1, done: size, total: size, speed: 0, complete: true });
  } catch {
    // ignore
  }

  return { cached: false, totalChunks };
}

export async function isFullyCached(video) {
  try {
    const record = await db.getVideo(video.id);
    if (!record?.complete || Number(record.size) !== Number(video.size)) return false;
    const totalChunks = Math.max(1, Math.ceil(Number(video.size) / CHUNK_SIZE));
    const keys = await db.getChunkKeys(video.id);
    return keys.length === totalChunks;
  } catch {
    return false;
  }
}

export async function buildBlob(video) {
  const totalChunks = Math.ceil(Number(video.size) / CHUNK_SIZE);
  const chunks = await db.getChunks(video.id);
  if (chunks.length !== totalChunks) {
    throw new Error('The cached copy is incomplete. Remove it and download again.');
  }
  return new Blob(
    chunks.map((chunk) => chunk.blob),
    { type: video.mime || 'video/mp4' },
  );
}

async function fetchChunk(videoId, index, length, signal) {
  const start = index * CHUNK_SIZE;
  const end = start + length - 1;

  let response;
  try {
    response = await fetch(appUrl(`/api/videos/${encodeURIComponent(videoId)}/file`), {
      method: 'GET',
      headers: { Range: `bytes=${start}-${end}` },
      signal,
      cache: 'no-store',
    });
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    throw new Error('The connection dropped while downloading. Retrying…');
  }

  if (response.status !== 206) {
    throw new Error(`The server returned ${response.status} instead of a partial file.`);
  }

  const blob = await response.blob();
  if (blob.size !== length) {
    throw new Error(`Chunk ${index} arrived with ${blob.size} bytes instead of ${length}.`);
  }
  return blob;
}

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function abortError() {
  return new DOMException('Download cancelled', 'AbortError');
}
