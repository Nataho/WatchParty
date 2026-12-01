const DB_NAME = 'watchparty';
const DB_VERSION = 1;
const VIDEO_STORE = 'videos';
const CHUNK_STORE = 'chunks';

let dbPromise = null;

export function openDB() {
  if (dbPromise) return dbPromise;
  if (!('indexedDB' in window)) {
    return Promise.reject(new Error('This browser does not expose IndexedDB.'));
  }

  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(VIDEO_STORE)) {
        db.createObjectStore(VIDEO_STORE, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(CHUNK_STORE)) {
        db.createObjectStore(CHUNK_STORE, { keyPath: ['videoId', 'index'] });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Could not open the local cache.'));
  });

  return dbPromise;
}

function transactionDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new DOMException('Transaction aborted', 'AbortError'));
  });
}

export async function getVideo(id) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const request = db.transaction(VIDEO_STORE, 'readonly').objectStore(VIDEO_STORE).get(id);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function putVideo(video) {
  const db = await openDB();
  const tx = db.transaction(VIDEO_STORE, 'readwrite');
  tx.objectStore(VIDEO_STORE).put(video);
  await transactionDone(tx);
}

export async function listVideos() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const request = db.transaction(VIDEO_STORE, 'readonly').objectStore(VIDEO_STORE).getAll();
    request.onsuccess = () => resolve(request.result || []);
    request.onerror = () => reject(request.error);
  });
}

export async function listCachedVideos() {
  const videos = await listVideos();
  return videos
    .filter((video) => video.complete)
    .sort((a, b) => (b.cachedAt || 0) - (a.cachedAt || 0));
}

export async function deleteVideo(id) {
  const db = await openDB();
  const tx = db.transaction([VIDEO_STORE, CHUNK_STORE], 'readwrite');
  tx.objectStore(VIDEO_STORE).delete(id);
  const range = IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]);
  tx.objectStore(CHUNK_STORE).delete(range);
  await transactionDone(tx);
}

export async function putChunk(videoId, index, blob) {
  const db = await openDB();
  const tx = db.transaction(CHUNK_STORE, 'readwrite');
  tx.objectStore(CHUNK_STORE).put({ videoId, index, blob });
  await transactionDone(tx);
}

export async function getChunkKeys(videoId) {
  const db = await openDB();
  const range = IDBKeyRange.bound([videoId, 0], [videoId, Number.MAX_SAFE_INTEGER]);
  return new Promise((resolve, reject) => {
    const request = db
      .transaction(CHUNK_STORE, 'readonly')
      .objectStore(CHUNK_STORE)
      .getAllKeys(range);
    request.onsuccess = () => resolve((request.result || []).map((key) => key[1]));
    request.onerror = () => reject(request.error);
  });
}

export async function getChunks(videoId) {
  const db = await openDB();
  const range = IDBKeyRange.bound([videoId, 0], [videoId, Number.MAX_SAFE_INTEGER]);
  return new Promise((resolve, reject) => {
    const request = db
      .transaction(CHUNK_STORE, 'readonly')
      .objectStore(CHUNK_STORE)
      .getAll(range);
    request.onsuccess = () => {
      const chunks = request.result || [];
      chunks.sort((a, b) => a.index - b.index);
      resolve(chunks);
    };
    request.onerror = () => reject(request.error);
  });
}

export async function storageInfo() {
  try {
    if (!navigator.storage?.estimate) return null;
    const { usage = 0, quota = 0 } = await navigator.storage.estimate();
    return { usage, quota };
  } catch {
    return null;
  }
}

export async function requestPersistence() {
  try {
    if (!navigator.storage?.persist) return false;
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}

export function chunkByteLength(size, index, chunkSize) {
  const start = index * chunkSize;
  return Math.max(0, Math.min(chunkSize, size - start));
}
