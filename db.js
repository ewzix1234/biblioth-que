// Local storage of the library in IndexedDB (stays on this device).
// "books" holds the info of each book (title, series, cover, page reached...),
// "files" holds its content (a PDF, or the list of page images), keyed by the same id.

const DB_NAME = 'bibliotheque';
const DB_VERSION = 1;
let dbPromise;

function open() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const r = indexedDB.open(DB_NAME, DB_VERSION);
      r.onupgradeneeded = () => {
        const db = r.result;
        if (!db.objectStoreNames.contains('books')) db.createObjectStore('books', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('files')) db.createObjectStore('files');
      };
      r.onsuccess = () => {
        const db = r.result;
        // The browser may close the connection (app left in the background, Safari): reopen next time.
        db.onclose = () => { dbPromise = null; };
        db.onversionchange = () => { db.close(); dbPromise = null; };
        resolve(db);
      };
      r.onerror = () => { dbPromise = null; reject(r.error); };
    });
  }
  return dbPromise;
}

// Runs a storage task; if the connection went stale, reopens it and tries once more.
// A full disk is not retried: that error is reported as is.
async function withRetry(task) {
  try {
    return await task(await open());
  } catch (err) {
    if (err?.name === 'QuotaExceededError') throw err;
    dbPromise = null;
    return task(await open());
  }
}

// Drops the current connection. Safari sometimes loses the images read through an old one.
export async function reconnect() {
  const old = dbPromise;
  dbPromise = null;
  try { (await old)?.close(); } catch { /* already closed */ }
}

const result = (req) => new Promise((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

const finished = (tx) => new Promise((resolve, reject) => {
  tx.oncomplete = () => resolve();
  tx.onerror = tx.onabort = () => reject(tx.error || new Error('Transaction annulée'));
});

export const allBooks = () => withRetry((db) => result(db.transaction('books').objectStore('books').getAll()));

export const getBook = (id) => withRetry((db) => result(db.transaction('books').objectStore('books').get(id)));

export const getFile = (id) => withRetry((db) => result(db.transaction('files').objectStore('files').get(id)));

// Book info and content are written in one transaction: either both are saved or neither.
export const addBook = (book, content) => withRetry((db) => {
  const tx = db.transaction(['books', 'files'], 'readwrite');
  tx.objectStore('files').put(content, book.id);
  tx.objectStore('books').put(book);
  return finished(tx);
});

// Removes a book and its file from this device (one transaction: both or neither).
export const deleteBook = (id) => withRetry((db) => {
  const tx = db.transaction(['books', 'files'], 'readwrite');
  tx.objectStore('books').delete(id);
  tx.objectStore('files').delete(id);
  return finished(tx);
});

// Frees the space of a book but keeps its cover, its info and its progress.
export const removeFile = (id) => withRetry((db) => {
  const tx = db.transaction(['books', 'files'], 'readwrite');
  const books = tx.objectStore('books');
  const get = books.get(id);
  get.onsuccess = () => {
    if (!get.result) return;
    books.put({ ...get.result, removed: true });
    tx.objectStore('files').delete(id);
  };
  return finished(tx);
});

// Puts the file of such a book back. Its progress is left as it was.
export const restoreFile = (id, content, size) => withRetry((db) => {
  const tx = db.transaction(['books', 'files'], 'readwrite');
  const books = tx.objectStore('books');
  const get = books.get(id);
  get.onsuccess = () => {
    if (!get.result) return;
    books.put({ ...get.result, removed: false, size });
    tx.objectStore('files').put(content, id);
  };
  return finished(tx);
});

// Fields shared between devices by the sync (see sync.js).
export const SYNCED_FIELDS = ['title', 'series', 'number', 'page', 'finished', 'finishedAt', 'lastReadAt', 'rtl'];
const listeners = new Set();
export const onSyncedChange = (fn) => listeners.add(fn);

// `fromSync` = the change comes from another device: keep its date, don't announce it.
// `ifDate` = write only if the book was not changed here since that date. Returns true if written.
export async function updateBook(id, patch, { fromSync = false, ifDate } = {}) {
  const synced = SYNCED_FIELDS.some((f) => f in patch);
  if (synced && !fromSync) patch = { ...patch, updatedAt: Date.now() };
  const written = await withRetry((db) => write(db, id, patch, ifDate));
  if (synced && !fromSync) listeners.forEach((fn) => fn());
  return written;
}

function write(db, id, patch, ifDate) {
  const tx = db.transaction('books', 'readwrite');
  const store = tx.objectStore('books');
  const get = store.get(id);
  let written = false;
  get.onsuccess = () => {
    if (!get.result) return;
    if (ifDate !== undefined && (get.result.updatedAt || 0) !== ifDate) return;
    store.put({ ...get.result, ...patch });
    written = true;
  };
  return finished(tx).then(() => written);
}

// Ask the browser not to clear our data when space runs low.
export async function askPersistentStorage() {
  try {
    if (navigator.storage?.persist && !(await navigator.storage.persisted())) {
      await navigator.storage.persist();
    }
  } catch { /* not supported: nothing to do */ }
}
