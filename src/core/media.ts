const DB_NAME = 'plexus-media-v1';
const DB_VERSION = 1;
const CHUNKS = 'chunks';
const BLOBS = 'blobs';

let dbPromise: Promise<IDBDatabase | null> | null = null;
const memoryChunks = new Map<string, Map<number, { bytes: Uint8Array; total: number; mime: string }>>();
const memoryBlobs = new Map<string, Blob>();
const objectUrls = new Map<string, string>();
const largeFiles = new Map<string, File>();
const MEDIA_DIR = 'plexus-media';

async function mediaDirectory(create: boolean): Promise<FileSystemDirectoryHandle | null> {
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) return null;
  try {
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle(MEDIA_DIR, { create });
  } catch {
    return null;
  }
}

export async function storeLargeFile(id: string, file: File): Promise<void> {
  largeFiles.set(id, file);
}

export async function getLargeFile(id: string): Promise<File | null> {
  const cached = largeFiles.get(id);
  if (cached) return cached;
  const dir = await mediaDirectory(false);
  if (!dir) return null;
  try {
    const handle = await dir.getFileHandle(id);
    const file = await handle.getFile();
    largeFiles.set(id, file);
    return file;
  } catch {
    return null;
  }
}

export interface LargeFileWriter {
  write: (bytes: Uint8Array) => Promise<void>;
  close: () => Promise<File>;
  abort: () => Promise<void>;
}

export async function createLargeFileWriter(
  id: string,
  mime: string,
  memoryFallbackLimit = 32 * 1024 * 1024,
): Promise<LargeFileWriter> {
  const dir = await mediaDirectory(true);
  if (dir) {
    const handle = await dir.getFileHandle(id, { create: true });
    const writable = await handle.createWritable();
    return {
      write: async (bytes) => {
        await writable.write(bytes as unknown as BufferSource);
      },
      close: async () => {
        await writable.close();
        const file = await handle.getFile();
        largeFiles.set(id, file);
        return file;
      },
      abort: async () => {
        try {
          await writable.abort();
        } catch {
          /* already closed */
        }
        try {
          await dir.removeEntry(id);
        } catch {
          /* ignore */
        }
        largeFiles.delete(id);
      },
    };
  }

  let size = 0;
  const parts: BlobPart[] = [];
  return {
    write: async (bytes) => {
      size += bytes.byteLength;
      if (size > memoryFallbackLimit) {
        throw new Error('Браузер не поддерживает потоковое хранилище для больших файлов.');
      }
      parts.push(bytes as unknown as BlobPart);
    },
    close: async () => {
      const file = new File(parts, `plexus-${id}`, { type: mime });
      largeFiles.set(id, file);
      return file;
    },
    abort: async () => {
      parts.length = 0;
      largeFiles.delete(id);
    },
  };
}

async function deleteLargeFile(id: string): Promise<void> {
  largeFiles.delete(id);
  const dir = await mediaDirectory(false);
  if (!dir) return;
  try {
    await dir.removeEntry(id);
  } catch {
    /* file may not exist */
  }
}

function openDb(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') {
      resolve(null);
      return;
    }
    try {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(CHUNKS)) {
          const store = db.createObjectStore(CHUNKS, { keyPath: 'key' });
          store.createIndex('byId', 'id', { unique: false });
        }
        if (!db.objectStoreNames.contains(BLOBS)) {
          db.createObjectStore(BLOBS, { keyPath: 'id' });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export { bytesToBase64, base64ToBytes };

function ready(id: string): void {
  const oldUrl = objectUrls.get(id);
  if (oldUrl) URL.revokeObjectURL(oldUrl);
  objectUrls.delete(id);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('plexus-media-ready', { detail: { id } }));
  }
}

export async function deleteMedia(id: string): Promise<void> {
  const url = objectUrls.get(id);
  if (url) URL.revokeObjectURL(url);
  objectUrls.delete(id);
  memoryBlobs.delete(id);
  memoryChunks.delete(id);
  await deleteLargeFile(id);
  const db = await openDb();
  if (!db) return;
  try {
    const tx = db.transaction(BLOBS, 'readwrite');
    tx.objectStore(BLOBS).delete(id);
    await transactionDone(tx);
    const chunkTx = db.transaction(CHUNKS, 'readwrite');
    const index = chunkTx.objectStore(CHUNKS).index('byId');
    const request = index.openKeyCursor(IDBKeyRange.only(id));
    request.onsuccess = () => {
      const cursor = request.result;
      if (cursor) {
        chunkTx.objectStore(CHUNKS).delete(cursor.primaryKey);
        cursor.continue();
      }
    };
    await transactionDone(chunkTx);
  } catch {
    /* best effort */
  }
}

export async function clearMediaStore(): Promise<void> {
  for (const url of objectUrls.values()) URL.revokeObjectURL(url);
  objectUrls.clear();
  memoryChunks.clear();
  memoryBlobs.clear();
  largeFiles.clear();
  try {
    if (typeof navigator !== 'undefined' && navigator.storage?.getDirectory) {
      const root = await navigator.storage.getDirectory();
      await root.removeEntry(MEDIA_DIR, { recursive: true });
    }
  } catch {
    /* OPFS may be unavailable */
  }
  const db = dbPromise ? await dbPromise : null;
  db?.close();
  dbPromise = null;
  if (typeof indexedDB === 'undefined') return;
  await new Promise<void>((resolve) => {
    const request = indexedDB.deleteDatabase(DB_NAME);
    request.onsuccess = () => resolve();
    request.onerror = () => resolve();
    request.onblocked = () => resolve();
  });
}

export async function storeBlob(id: string, blob: Blob): Promise<void> {
  memoryBlobs.set(id, blob);
  const db = await openDb();
  if (!db) return;
  try {
    const tx = db.transaction(BLOBS, 'readwrite');
    tx.objectStore(BLOBS).put({ id, blob });
    await transactionDone(tx);
  } catch {
    /* memory fallback is enough until reload */
  }
}

export async function getBlob(id: string): Promise<Blob | null> {
  const cached = memoryBlobs.get(id);
  if (cached) return cached;
  const large = await getLargeFile(id);
  if (large) return large;
  const db = await openDb();
  if (!db) return null;
  try {
    const tx = db.transaction(BLOBS, 'readonly');
    const record = await requestToPromise<{ id: string; blob: Blob } | undefined>(
      tx.objectStore(BLOBS).get(id),
    );
    if (record?.blob) {
      memoryBlobs.set(id, record.blob);
      return record.blob;
    }
  } catch {
    /* ignore */
  }
  return null;
}

export async function getObjectUrl(id: string): Promise<string | null> {
  const readyUrl = objectUrls.get(id);
  if (readyUrl) return readyUrl;
  const blob = await getBlob(id);
  if (!blob) return null;
  const url = URL.createObjectURL(blob);
  objectUrls.set(id, url);
  return url;
}

export async function putChunk(
  id: string,
  index: number,
  total: number,
  mime: string,
  bytes: Uint8Array,
): Promise<boolean> {
  const map = memoryChunks.get(id) ?? new Map();
  map.set(index, { bytes, total, mime });
  memoryChunks.set(id, map);
  const db = await openDb();
  if (db) {
    try {
      const tx = db.transaction(CHUNKS, 'readwrite');
      tx.objectStore(CHUNKS).put({
        key: `${id}:${index}`,
        id,
        index,
        total,
        mime,
        bytes,
      });
      await transactionDone(tx);
      const countTx = db.transaction(CHUNKS, 'readonly');
      const count = await requestToPromise<number>(
        countTx.objectStore(CHUNKS).index('byId').count(IDBKeyRange.only(id)),
      );
      if (count >= total) {
        await finalize(id, total, db);
        return true;
      }
      return false;
    } catch {
      /* fall through to memory */
    }
  }
  if (map.size >= total) {
    const parts: Uint8Array[] = [];
    for (let i = 0; i < total; i++) {
      const chunk = map.get(i);
      if (!chunk) return false;
      parts.push(chunk.bytes);
    }
    const blob = new Blob(parts as BlobPart[], { type: map.values().next().value?.mime });
    await storeBlob(id, blob);
    memoryChunks.delete(id);
    ready(id);
    return true;
  }
  return false;
}

async function finalize(id: string, total: number, db: IDBDatabase): Promise<void> {
  const tx = db.transaction(CHUNKS, 'readonly');
  const records = await requestToPromise<Array<{ index: number; mime: string; bytes: Uint8Array }>>(
    tx.objectStore(CHUNKS).index('byId').getAll(id),
  );
  if (records.length < total) return;
  records.sort((a, b) => a.index - b.index);
  const blob = new Blob(records.map((item) => item.bytes) as BlobPart[], {
    type: records[0]?.mime || 'application/octet-stream',
  });
  await storeBlob(id, blob);
  const deleteTx = db.transaction(CHUNKS, 'readwrite');
  for (const record of records) {
    deleteTx.objectStore(CHUNKS).delete(`${id}:${record.index}`);
  }
  memoryChunks.delete(id);
  await transactionDone(deleteTx);
  ready(id);
}

export async function hasBlob(id: string): Promise<boolean> {
  if (memoryBlobs.has(id) || largeFiles.has(id)) return true;
  const db = await openDb();
  if (!db) return false;
  try {
    const tx = db.transaction(BLOBS, 'readonly');
    const record = await requestToPromise<{ id: string } | undefined>(
      tx.objectStore(BLOBS).get(id),
    );
    return Boolean(record);
  } catch {
    return false;
  }
}

export function formatBytes(size: number): string {
  if (!Number.isFinite(size) || size <= 0) return '0 Б';
  if (size < 1024) return `${Math.round(size)} Б`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} КБ`;
  if (size < 1024 * 1024 * 1024) return `${(size / 1024 / 1024).toFixed(1)} МБ`;
  return `${(size / 1024 / 1024 / 1024).toFixed(2)} ГБ`;
}
