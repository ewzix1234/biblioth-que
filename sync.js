// Sync of reading progress between devices, through a private GitHub Gist
// (a small private file on the user's GitHub account).
//
// Only light information travels: title, series, number, page reached, finished or not, direction.
// The books themselves stay on each device. The same book is recognised on two
// devices by a fingerprint of its content (see fingerprint below).

import * as db from './db.js';

const API = 'https://api.github.com/gists';
const FILE = 'bibliotheque-sync.json';
const DESCRIPTION = 'Ma Bibliothèque — progression de lecture';

const store = {
  get token() { return localStorage.getItem('syncToken') || ''; },
  set token(v) { v ? localStorage.setItem('syncToken', v) : localStorage.removeItem('syncToken'); },
  get gistId() { return localStorage.getItem('syncGistId') || ''; },
  set gistId(v) { v ? localStorage.setItem('syncGistId', v) : localStorage.removeItem('syncGistId'); },
  get lastSync() { return Number(localStorage.getItem('syncLast')) || 0; },
  set lastSync(v) { localStorage.setItem('syncLast', String(v)); },
};

export const sync = {
  status: 'off', // off | ok | busy | offline | error
  message: '',
  onStatus: null,
  onChange: null, // called when another device brought something new
  get enabled() { return Boolean(store.token); },
  get lastSync() { return store.lastSync; },
};

function setStatus(status, message = '') {
  sync.status = status;
  sync.message = message;
  sync.onStatus?.(status, message);
}

const headers = () => ({
  Accept: 'application/vnd.github+json',
  Authorization: `Bearer ${store.token}`,
  'X-GitHub-Api-Version': '2022-11-28',
  'Content-Type': 'application/json',
});

class SyncError extends Error {}

async function api(url, options = {}) {
  let res;
  try {
    res = await fetch(url, {
      ...options, headers: headers(), cache: 'no-store',
      signal: AbortSignal.timeout?.(20000), // a dead connection must not block the next syncs
    });
  } catch {
    throw new SyncError('offline');
  }
  if (res.status === 401) throw new SyncError('Code GitHub refusé : vérifie-le ou crée-en un nouveau.');
  if (res.status === 403) throw new SyncError("Le code GitHub n'a pas la permission « gist ».");
  if (!res.ok) throw new SyncError(`GitHub a répondu une erreur (${res.status}).`);
  return res.json();
}

// Same content = same fingerprint, on any device.
export async function fingerprint(blob, pages) {
  const head = await blob.slice(0, 1 << 20).arrayBuffer();
  const hash = await crypto.subtle.digest('SHA-256', head);
  const hex = [...new Uint8Array(hash)].slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex}-${blob.size}-${pages}`;
}

// Books added before the sync existed get their fingerprint now.
async function addMissingKeys(books) {
  for (const b of books.filter((x) => !x.key)) {
    const file = await db.getFile(b.id);
    if (!file) continue;
    b.key = await fingerprint(Array.isArray(file) ? file[0] : file, b.pages);
    await db.updateBook(b.id, { key: b.key }, { fromSync: true });
  }
}

async function findGist() {
  if (store.gistId) {
    try {
      return await api(`${API}/${store.gistId}`);
    } catch (err) {
      if (err.message === 'offline') throw err;
      store.gistId = ''; // deleted on GitHub: look for another one
    }
  }
  for (let page = 1; page <= 5; page++) {
    const list = await api(`${API}?per_page=100&page=${page}`);
    const found = list.find((g) => g.files?.[FILE]);
    if (found) {
      store.gistId = found.id;
      return api(`${API}/${found.id}`);
    }
    if (list.length < 100) break;
  }
  return null;
}

async function readRemote(gist) {
  const f = gist?.files?.[FILE];
  if (!f) return { books: {} };
  let text = f.content;
  if (f.truncated && f.raw_url) text = await (await fetch(f.raw_url)).text();
  // Unreadable file: stop rather than overwrite it and lose the other devices' progress.
  let data;
  try { data = JSON.parse(text); } catch { data = null; }
  if (!data || typeof data !== 'object' || (data.books != null && typeof data.books !== 'object')) {
    throw new SyncError("Le fichier de synchro sur GitHub est illisible : rien n'a été modifié.");
  }
  return { books: data.books || {} };
}

const pickSynced = (b) => Object.fromEntries(
  [...db.SYNCED_FIELDS, 'pages', 'updatedAt'].filter((k) => b[k] !== undefined).map((k) => [k, b[k]]),
);

// What to do with a book known on both sides. b = this device, r = GitHub.
// syncedAt = date of the version both had after the last sync, so we can tell who changed since.
// Both changed: the furthest page wins. Otherwise a device opened with an old page
// would send the other one back.
function compare(b, r) {
  const here = b.updatedAt || 0;
  const there = r.updatedAt || 0;
  if (here === there) return 'same';
  if (b.syncedAt === undefined) return there > here ? 'take' : 'send'; // synced by an older version of the app
  if (there === b.syncedAt) return 'send';
  if (here === b.syncedAt && there > here) return 'take';
  return 'both';
}

const PROGRESS = ['page', 'finished', 'finishedAt', 'lastReadAt'];
const reached = (x) => (x.finished ? Infinity : x.page || 1);

function mergeBoth(b, r) {
  const last = (b.updatedAt || 0) > (r.updatedAt || 0) ? b : r;
  const first = last === b ? r : b;
  const ahead = reached(b) === reached(r) ? last : reached(b) > reached(r) ? b : r;
  const out = {};
  for (const k of db.SYNCED_FIELDS) {
    const v = PROGRESS.includes(k) ? ahead[k] : last[k] ?? first[k];
    if (v !== undefined) out[k] = v;
  }
  if (!ahead.finished) out.finished = false;
  out.updatedAt = Math.max(Date.now(), last.updatedAt + 1);
  return out;
}

let running = null;
let again = false;

// Pull, merge (see compare), push. Returns true if
// something changed on this device.
export function syncNow() {
  if (!sync.enabled) return Promise.resolve(false);
  if (running) { again = true; return running; }
  running = (async () => {
    setStatus('busy');
    let changedHere = false;
    try {
      const books = await db.allBooks();
      await addMissingKeys(books);
      const gist = await findGist();
      const remote = await readRemote(gist);
      const merged = { ...remote.books };
      let changedThere = !gist;
      const agreed = []; // [book, date] both sides will have once this sync is done

      for (const b of books) {
        if (!b.key) continue;
        const r = remote.books[b.key];
        const todo = r ? compare(b, r) : 'send';
        // Never over a page turned here during this sync: the next sync will deal with it.
        const ifDate = b.updatedAt || 0;
        if (todo === 'take') {
          const patch = Object.fromEntries(db.SYNCED_FIELDS.filter((k) => k in r).map((k) => [k, r[k]]));
          if (!await db.updateBook(b.id, { ...patch, updatedAt: r.updatedAt, syncedAt: r.updatedAt }, { fromSync: true, ifDate })) { again = true; continue; }
          changedHere = true;
        } else if (todo === 'both') {
          const both = mergeBoth(b, r);
          if (!await db.updateBook(b.id, both, { fromSync: true, ifDate })) { again = true; continue; }
          merged[b.key] = { ...pickSynced(b), ...both };
          agreed.push([b, both.updatedAt]);
          changedHere = changedThere = true;
        } else {
          agreed.push([b, ifDate]);
          if (todo === 'send') {
            merged[b.key] = pickSynced(b);
            changedThere = true;
          }
        }
      }

      if (changedThere) {
        const body = JSON.stringify({
          description: DESCRIPTION,
          public: false,
          files: { [FILE]: { content: JSON.stringify({ version: 1, books: merged }, null, 1) } },
        });
        const saved = gist
          ? await api(`${API}/${gist.id}`, { method: 'PATCH', body })
          : await api(API, { method: 'POST', body });
        store.gistId = saved.id;
      }
      for (const [b, date] of agreed) {
        if (b.syncedAt !== date) await db.updateBook(b.id, { syncedAt: date }, { fromSync: true });
      }
      store.lastSync = Date.now();
      setStatus('ok');
    } catch (err) {
      if (err instanceof SyncError && err.message === 'offline') setStatus('offline', 'Pas de connexion : la synchro reprendra plus tard.');
      else if (err instanceof SyncError) setStatus('error', err.message);
      else { console.error(err); setStatus('error', 'La synchro a échoué.'); }
    } finally {
      running = null;
    }
    if (changedHere) sync.onChange?.();
    if (again) { again = false; changedHere = (await syncNow()) || changedHere; }
    return changedHere;
  })();
  return running;
}

// Sync a few seconds after the last change (page turned...), not at every page.
let timer;
db.onSyncedChange(() => {
  if (!sync.enabled) return;
  clearTimeout(timer);
  timer = setTimeout(syncNow, 8000);
});

export async function connect(token) {
  store.token = token.trim();
  store.gistId = '';
  return syncNow();
}

export function disconnect() {
  store.token = '';
  store.gistId = '';
  localStorage.removeItem('syncLast');
  setStatus('off');
}

if (!sync.enabled) setStatus('off');
