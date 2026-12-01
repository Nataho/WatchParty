import { appUrl } from './base.js';

const STORAGE_PREFIX = 'wp-upload:';
const FALLBACK_CHUNK = 2 * 1024 * 1024;
const VIDEO_EXTENSIONS = new Set(['.mp4', '.m4v', '.webm']);

export function validateUploadFile(file) {
  const name = String(file?.name || '');
  const extension = name.slice(name.lastIndexOf('.')).toLowerCase();
  if (!name || !VIDEO_EXTENSIONS.has(extension)) {
    throw new Error('Only MP4, M4V, and WebM files can be uploaded.');
  }
  if (!file.size) throw new Error('That file is empty.');
}

export async function uploadFile(file, { folder = '', onProgress, onUploadId, signal } = {}) {
  validateUploadFile(file);

  const storageKey = uploadStorageKey(file, folder);
  let session = readSession(storageKey);
  let id = session?.id || null;
  let offset = 0;
  let chunkSize = FALLBACK_CHUNK;

  if (id) {
    try {
      const status = await jsonRequest(`/api/uploads/${encodeURIComponent(id)}`);
      if (
        status.size === file.size &&
        status.name === file.name &&
        String(status.folder || '') === String(folder || '')
      ) {
        offset = Number(status.received) || 0;
        chunkSize = Number(status.chunkSize) || FALLBACK_CHUNK;
      } else {
        clearSession(storageKey);
        id = null;
      }
    } catch {
      clearSession(storageKey);
      id = null;
    }
  }

  if (!id) {
    const created = await jsonRequest('/api/uploads', {
      method: 'POST',
      body: JSON.stringify({ folder, name: file.name, size: file.size }),
    });
    id = created.id;
    offset = Number(created.received) || 0;
    chunkSize = Number(created.chunkSize) || FALLBACK_CHUNK;
    writeSession(storageKey, {
      id,
      folder,
      name: file.name,
      size: file.size,
      lastModified: file.lastModified,
      createdAt: Date.now(),
    });
  }

  onUploadId?.(id);

  let speed = 0;
  let lastTime = performance.now();
  let lastBytes = offset;
  const started = performance.now();

  report(offset, file.size, speed);

  while (offset < file.size) {
    if (signal?.aborted) throw abortError();

    const end = Math.min(offset + chunkSize, file.size);
    const chunk = file.slice(offset, end);
    let attempt = 0;

    for (;;) {
      if (signal?.aborted) throw abortError();
      try {
        const response = await fetch(
          appUrl(`/api/uploads/${encodeURIComponent(id)}?offset=${offset}`),
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: chunk,
            signal,
            cache: 'no-store',
          },
        );

        if (response.status === 409) {
          const data = await response.json().catch(() => ({}));
          if (Number.isFinite(Number(data.received))) {
            offset = Number(data.received);
            break;
          }
          throw new Error(data.error || 'The upload is out of sync.');
        }

        if (!response.ok) {
          const data = await response.json().catch(() => ({}));
          throw new Error(data.error || `Upload failed (${response.status}).`);
        }

        const data = await response.json();
        offset = Number(data.received) || offset;

        const now = performance.now();
        const elapsed = (now - lastTime) / 1000;
        if (elapsed >= 0.4) {
          speed = (offset - lastBytes) / elapsed;
          lastTime = now;
          lastBytes = offset;
        }
        report(offset, file.size, speed);
        break;
      } catch (error) {
        if (error?.name === 'AbortError') throw error;
        attempt += 1;
        if (attempt > 3) throw error;
        await delay(400 * 2 ** (attempt - 1), signal);
      }
    }
  }

  const complete = await jsonRequest(`/api/uploads/${encodeURIComponent(id)}/complete`, {
    method: 'POST',
  });
  clearSession(storageKey);

  const totalSeconds = (performance.now() - started) / 1000;
  onProgress?.({
    uploaded: file.size,
    total: file.size,
    fraction: 1,
    speed: totalSeconds > 0 ? file.size / totalSeconds : 0,
    complete: true,
  });

  return complete;

  function report(uploaded, total, bytesPerSecond) {
    try {
      onProgress?.({
        uploaded,
        total,
        fraction: total > 0 ? uploaded / total : 0,
        speed: bytesPerSecond,
        complete: false,
      });
    } catch {
      // A broken UI callback must not stop the upload.
    }
  }
}

export async function cancelUpload(id) {
  if (!id) return;
  await jsonRequest(`/api/uploads/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {});
  clearSessionsFor(id);
}

function uploadStorageKey(file, folder) {
  return `${STORAGE_PREFIX}${encodeURIComponent(folder)}|${encodeURIComponent(file.name)}|${file.size}|${file.lastModified || 0}`;
}

function readSession(key) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeSession(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Upload still works without resumability.
  }
}

function clearSession(key) {
  try {
    localStorage.removeItem(key);
  } catch {
    // ignore
  }
}

function clearSessionsFor(id) {
  try {
    for (let index = localStorage.length - 1; index >= 0; index -= 1) {
      const key = localStorage.key(index);
      if (!key?.startsWith(STORAGE_PREFIX)) continue;
      const value = readSession(key);
      if (value?.id === id) localStorage.removeItem(key);
    }
  } catch {
    // ignore
  }
}

async function jsonRequest(path, options = {}) {
  let response;
  try {
    response = await fetch(appUrl(path), {
      ...options,
      headers: {
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...(options.headers || {}),
      },
      cache: 'no-store',
    });
  } catch {
    throw new Error('Could not reach the server.');
  }

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || `Request failed (${response.status}).`);
    error.status = response.status;
    error.received = data.received;
    throw error;
  }
  return data;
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
  return new DOMException('Upload cancelled', 'AbortError');
}
