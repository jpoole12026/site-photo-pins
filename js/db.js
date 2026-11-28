// IndexedDB storage. All job data and media stay on this device.
const DB_NAME = 'site-photo-pins';
const DB_VERSION = 1;
const STORES = {
  jobs: { keyPath: 'id' },
  sheets: { keyPath: 'id', indexes: ['jobId'] },
  pins: { keyPath: 'id', indexes: ['jobId', 'sheetId'] },
  media: { keyPath: 'id', indexes: ['jobId', 'pinId'] },
  files: { keyPath: 'id', indexes: ['jobId'] },
  templates: { keyPath: 'id' },
  settings: { keyPath: 'key' },
};

let dbPromise = null;

export function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const [name, def] of Object.entries(STORES)) {
        if (db.objectStoreNames.contains(name)) continue;
        const os = db.createObjectStore(name, { keyPath: def.keyPath });
        for (const ix of def.indexes || []) os.createIndex(ix, ix);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function reqP(req) {
  return new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });
}

async function tx(stores, mode, fn) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const t = db.transaction(stores, mode);
    let result;
    Promise.resolve(fn(t)).then(r => { result = r; }, reject);
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('Transaction aborted'));
  });
}

export const put = (store, obj) => tx([store], 'readwrite', t => { t.objectStore(store).put(obj); return obj; });
export const get = (store, key) => tx([store], 'readonly', t => reqP(t.objectStore(store).get(key)));
export const del = (store, key) => tx([store], 'readwrite', t => { t.objectStore(store).delete(key); });
export const all = (store) => tx([store], 'readonly', t => reqP(t.objectStore(store).getAll()));
export const byIndex = (store, index, value) =>
  tx([store], 'readonly', t => reqP(t.objectStore(store).index(index).getAll(value)));

export function uid(prefix = '') {
  const r = crypto.getRandomValues(new Uint8Array(8));
  return prefix + Date.now().toString(36) + Array.from(r, b => b.toString(16).padStart(2, '0')).join('');
}

// Binary files (plans, photos, thumbnails) are stored as Blobs.
export async function putFile(jobId, blob, extra = {}) {
  const id = uid('f_');
  await put('files', { id, jobId, blob, type: blob.type, size: blob.size, ...extra });
  return id;
}
export async function getFileBlob(id) {
  const f = await get('files', id);
  return f ? f.blob : null;
}

export async function deleteJob(jobId) {
  await tx(['jobs', 'sheets', 'pins', 'media', 'files'], 'readwrite', async t => {
    t.objectStore('jobs').delete(jobId);
    for (const s of ['sheets', 'pins', 'media', 'files']) {
      const keys = await reqP(t.objectStore(s).index('jobId').getAllKeys(jobId));
      for (const k of keys) t.objectStore(s).delete(k);
    }
  });
}

export async function deletePin(pin) {
  const media = await byIndex('media', 'pinId', pin.id);
  await tx(['pins', 'media', 'files'], 'readwrite', t => {
    t.objectStore('pins').delete(pin.id);
    for (const m of media) {
      t.objectStore('media').delete(m.id);
      if (m.fileId) t.objectStore('files').delete(m.fileId);
      if (m.thumbId) t.objectStore('files').delete(m.thumbId);
    }
  });
}

export async function deleteMedia(m) {
  await tx(['media', 'files'], 'readwrite', t => {
    t.objectStore('media').delete(m.id);
    if (m.fileId) t.objectStore('files').delete(m.fileId);
    if (m.thumbId) t.objectStore('files').delete(m.thumbId);
  });
}

export async function deleteSheet(sheet) {
  const pins = await byIndex('pins', 'sheetId', sheet.id);
  for (const p of pins) await deletePin(p);
  await del('sheets', sheet.id);
  // Source file may be shared by other sheets from the same PDF.
  const others = (await byIndex('sheets', 'jobId', sheet.jobId)).filter(s => s.sourceFileId === sheet.sourceFileId);
  if (!others.length && sheet.sourceFileId) await del('files', sheet.sourceFileId);
  if (sheet.overviewFileId) await del('files', sheet.overviewFileId);
}

export async function requestPersistence() {
  try {
    if (navigator.storage && navigator.storage.persist) return await navigator.storage.persist();
  } catch (e) { /* ignore */ }
  return false;
}

export async function storageEstimate() {
  try { return await navigator.storage.estimate(); } catch (e) { return null; }
}
