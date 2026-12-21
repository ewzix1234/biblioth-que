import * as pdfjs from './vendor/pdf.min.mjs';
import * as db from './db.js';
import { analyze, groupPages, printedDirection, SPREADS_VERSION } from './spreads.js';
import { sync, syncNow, connect, disconnect, fingerprint } from './sync.js';
import { unzip } from './vendor/fflate.mjs';

pdfjs.GlobalWorkerOptions.workerSrc = new URL('./vendor/pdf.worker.min.mjs', import.meta.url).href;

const $ = (sel) => document.querySelector(sel);
const coverUrls = new Map(); // book id -> its cover, ready to show

/* ================= Theme ================= */

$('#themeBtn').addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  document.querySelector('meta[name=theme-color]').content = next === 'dark' ? '#0e0e10' : '#f5f5f7';
  try { localStorage.setItem('theme', next); } catch {}
});

/* ================= Library ================= */

// "En cours" = started and not finished. Going back to page 1 takes a book out of it.
const isReading = (b) => !b.finished && b.page > 1;

// Sorts like a human: "2.jpg" before "10.jpg", "Chapitre 2/…" before "Chapitre 10/…".
const collator = new Intl.Collator('fr', { numeric: true, sensitivity: 'base' });

// "Blue Lock Tome 19" -> { series: "Blue Lock", number: 19 }. No number found -> no series.
function parseSeries(title) {
  const t = String(title || '').trim();
  const num = (x) => Number(x.replace(',', '.'));
  let m = t.match(/^(.*?)[\s\-–:,]*(?:\b(?:tomes?|vol(?:ume)?|t|v|n°|no|chapitre|chap|ch)\.?\s*|#\s*)(\d+(?:[.,]\d+)?)\b/i);
  if (!m) m = t.match(/^(.*?\D)[\s\-–:,#]*(\d+(?:[.,]\d+)?)$/);
  const series = m?.[1].replace(/[\s\-–:,#]+$/, '').trim();
  if (!m || !series) return { series: '', number: null };
  return { series, number: num(m[2]) };
}

// Series and number of a book: as saved (import or edit), else guessed from its title.
function infoOf(b) {
  const guess = parseSeries(b.title);
  return {
    series: b.series !== undefined ? b.series : guess.series,
    number: b.number !== undefined ? b.number : guess.number,
  };
}
const seriesKey = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
const numberText = (n) => String(n).replace('.', ',');

async function renderLibrary() {
  const books = await db.allBooks();
  const reading = books.filter(isReading).sort((a, b) => b.lastReadAt - a.lastReadAt);
  $('#readingRow').replaceChildren(...reading.map((b) => bookCard(b, { resume: true })));
  $('#readingSection').hidden = reading.length === 0;

  // One row per series with the tomes not started yet, in order; books without a series go
  // last. Tomes being read are only in "En cours", finished books leave their series for the "Terminés" row at the bottom.
  const groups = new Map();
  for (const b of books) {
    const { series, number } = infoOf(b);
    const key = series ? seriesKey(series) : '';
    if (!groups.has(key)) groups.set(key, { items: [], total: 0, read: 0 });
    const g = groups.get(key);
    g.total++;
    if (b.finished) g.read++;
    else if (!isReading(b)) g.items.push({ b, number, series });
  }
  const keys = [...groups.keys()].filter((k) => groups.get(k).items.length)
    .sort((a, b) => (a === '') - (b === '') || collator.compare(groups.get(a).items[0].series, groups.get(b).items[0].series));

  const rows = keys.map((key) => {
    const { items, total, read } = groups.get(key);
    items.sort((x, y) => (x.number ?? Infinity) - (y.number ?? Infinity) || collator.compare(x.b.title, y.b.title));
    const name = key ? items[0].series : 'Autres lectures'; // spelled like its first tome
    const count = key && total > 1 && read ? `${read} / ${total} lus` : '';
    return rowSection(name, count, items.map((x) => bookCard(x.b, { short: Boolean(key) && x.number != null, number: x.number })));
  });

  const done = books.filter((b) => b.finished).sort((a, b) => (b.finishedAt || 0) - (a.finishedAt || 0));
  if (done.length) rows.push(rowSection('Terminés', '', done.map((b) => bookCard(b))));

  $('#seriesRows').replaceChildren(...rows);
  $('#empty').hidden = books.length > 0;
}

function rowSection(name, countText, cards) {
  const section = document.createElement('section');
  const h = document.createElement('h2');
  h.className = 'row-title';
  h.textContent = name;
  if (countText) {
    const count = document.createElement('span');
    count.className = 'row-count';
    count.textContent = countText;
    h.append(count);
  }
  const row = document.createElement('div');
  row.className = 'row';
  row.append(...cards);
  section.append(h, row);
  return section;
}

// Covers are kept as text (data URL): Safari loses images read from its storage when the app
// stays open for long, and shows a blue "?" instead.
function showCover(img, book) {
  const known = coverUrls.get(book.id);
  if (known) img.src = known;
  else loadCover(book).then((url) => { if (url) img.src = url; });
}

async function loadCover(book) {
  const tries = [
    () => toDataUrl(book.cover),
    async () => { await db.reconnect(); return toDataUrl((await db.getBook(book.id)).cover); },
    async () => { // cover really lost: make it again from the first page
      const file = await db.getFile(book.id);
      if (!Array.isArray(file)) return '';
      const cover = await coverFromImage(file[0]);
      await db.updateBook(book.id, { cover });
      return toDataUrl(cover);
    },
  ];
  for (const attempt of tries) {
    try {
      const url = await attempt();
      if (url) { coverUrls.set(book.id, url); return url; }
    } catch { /* next try */ }
  }
  return '';
}

const toDataUrl = (blob) => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(r.result);
  r.onerror = () => reject(r.error);
  r.readAsDataURL(blob);
});

function bookCard(book, { resume: withResume = false, short = false, number = null } = {}) {
  const card = document.createElement('button');
  card.type = 'button';
  card.className = 'card';
  card.dataset.id = book.id;
  card.classList.toggle('removed', Boolean(book.removed));
  const pct = book.pages > 1 ? Math.round(((book.page || 1) - 1) / (book.pages - 1) * 100) : 100;

  const cover = document.createElement('div');
  cover.className = 'cover';
  const img = document.createElement('img');
  img.alt = '';
  showCover(img, book);
  cover.append(img);

  if (book.finished) {
    const badge = document.createElement('span');
    badge.className = 'badge';
    badge.textContent = 'Terminé';
    cover.append(badge);
  } else if (isReading(book)) {
    const bar = document.createElement('div');
    bar.className = 'progress';
    bar.innerHTML = `<span style="width:${pct}%"></span>`;
    cover.append(bar);
  }

  card.append(cover);

  if (withResume) {
    const resume = document.createElement('span'); // the whole card is the button
    resume.className = 'resume-btn';
    resume.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4.5v15l12-7.5z" fill="currentColor" stroke="none"/></svg><span>Reprendre</span>';
    cover.append(resume);
  }

  const title = document.createElement('p');
  title.className = 'card-title';
  title.textContent = short ? `Tome ${numberText(number)}` : book.title;
  if (short) card.title = book.title;
  const sub = document.createElement('p');
  sub.className = 'card-sub';
  sub.textContent = book.removed ? `${book.finished ? 'Lu · ' : ''}fichier supprimé`
    : book.finished ? `Lu · ${book.pages} pages`
    : isReading(book) ? `Page ${book.page} / ${book.pages}` : `${book.pages} pages`;

  card.append(title, sub);
  return card;
}

$('.content').addEventListener('click', (e) => {
  const card = e.target.closest('.card');
  if (card) openReader(card.dataset.id);
});
// Right-click on a tome (Mac/PC): change its title, series or number.
$('.content').addEventListener('contextmenu', (e) => {
  const card = e.target.closest('.card');
  if (!card) return;
  e.preventDefault();
  openEdit(card.dataset.id);
});

/* ================= Questions (replaces the browser's confirm / prompt) ================= */

const askDialog = $('#askDialog');
let askDone = null;

// Shows a question in the app's own style. Resolves to true/false, or to the typed text (null if cancelled).
function ask({ title, text = '', ok = 'OK', danger = false, input = null }) {
  askDone?.(input === null ? false : null);
  $('#askTitle').textContent = title;
  $('#askText').textContent = text;
  $('#askText').hidden = !text;
  $('#askOk').textContent = ok;
  $('#askOk').classList.toggle('danger', danger);
  const field = $('#askInput');
  field.hidden = input === null;
  field.value = input ?? '';
  askDialog.hidden = false;
  if (input !== null) field.focus();
  return new Promise((resolve) => {
    askDone = (answer) => { askDone = null; askDialog.hidden = true; resolve(answer); };
  });
}
$('#askForm').addEventListener('submit', (e) => {
  e.preventDefault();
  askDone?.($('#askInput').hidden ? true : $('#askInput').value);
});
askDialog.addEventListener('click', (e) => {
  if (e.target.closest('[data-ask=no]')) askDone?.($('#askInput').hidden ? false : null);
});

/* ================= Add dialog ================= */

const addDialog = $('#addDialog');
function showAdd() { addDialog.hidden = false; }
function hideAdd() { addDialog.hidden = true; $('#urlInput').value = ''; }

$('#addBtn').addEventListener('click', showAdd);
document.addEventListener('click', (e) => {
  const action = e.target.closest('[data-action]')?.dataset.action;
  if (action === 'add') showAdd();
  if (action === 'close-add') hideAdd();
});

const IMAGE_RE = /\.(jpe?g|png|webp|gif|avif|bmp)$/i;
const isImage = (f) => IMAGE_RE.test(f.name) || /^image\//.test(f.type);
const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

// iPhone/iPad cannot pick a whole folder: hide that button there.
if (isIOS || !('webkitdirectory' in document.createElement('input'))) {
  $('#dirBtn').hidden = true;
  $('#fileBtnHint').textContent = 'CBZ ou PDF : un fichier = un tome. Ou sélectionne toutes les images d\'un tome';
}
// iPhone/iPad grey out .cbz files when a filter is set: show every file there.
if (isIOS) $('#fileInput').removeAttribute('accept');

// Files picked: each CBZ / PDF = one book; all loose images together = one book.
const isCbz = (f) => /\.(cbz|zip)$/i.test(f.name) || /zip/.test(f.type);
const isPdfFile = (f) => /\.pdf$/i.test(f.name) || f.type === 'application/pdf';

$('#fileInput').addEventListener('change', async (e) => {
  const files = [...e.target.files].sort((x, y) => collator.compare(x.name, y.name));
  e.target.value = '';
  if (!files.length) return;
  hideAdd();
  const books = files.filter((f) => isCbz(f) || isPdfFile(f));
  const images = files.filter((f) => !isCbz(f) && !isPdfFile(f) && isImage(f));
  const ignored = files.length - books.length - images.length;
  if (!books.length && !images.length) return fail('Aucun CBZ, PDF ou image dans ta sélection.');
  // Loose images carry no folder name: suggest one and let the user confirm it.
  let imagesTitle = '';
  if (images.length) {
    const guess = guessTitle(images);
    const typed = await ask({
      title: 'Nom de ce tome', text: `${images.length} image${images.length > 1 ? 's' : ''} = un seul tome.`,
      ok: 'Ajouter', input: guess === 'Sans titre' ? '' : guess,
    });
    if (typed === null) images.length = 0; // cancelled: these images are not added
    else imagesTitle = cleanTitle(typed) || guess;
  }
  const jobs = books.length + (images.length ? 1 : 0);
  if (!jobs) return;
  const failed = [];
  let n = 0;
  for (const f of books) {
    const label = jobs > 1 ? `(${++n}/${jobs}) ` : '';
    try {
      progress(`${label}Lecture de « ${f.name} »…`, 0.05);
      if (isCbz(f)) await importCbz(f, label);
      else await importPdf(new Uint8Array(await f.arrayBuffer()), f.name, label);
    } catch (err) {
      failed.push(`« ${f.name} » : ${err.message}`);
    }
  }
  if (images.length) {
    const label = jobs > 1 ? `(${++n}/${jobs}) ` : '';
    try {
      await importImages(images, imagesTitle, label);
    } catch (err) {
      failed.push(`Les images : ${err.message}`);
    }
  }
  const added = jobs - failed.length;
  const nFailed = failed.length;
  if (ignored) failed.push(`${ignored} fichier${ignored > 1 ? 's' : ''} ignoré${ignored > 1 ? 's' : ''} (ni CBZ, ni PDF, ni image).`);
  if (!failed.length) return done(jobs > 1 ? `${jobs} lectures ajoutées.` : 'Lecture ajoutée.');
  fail(`${added ? `${added} ajoutée${added > 1 ? 's' : ''}. ` : ''}${nFailed ? `Pas ajouté${nFailed > 1 ? 's' : ''} :\n` : ''}${failed.join('\n')}`);
});

// A whole folder (Mac/PC): one book, named after the folder.
$('#dirInput').addEventListener('change', async (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  if (!files.length) return;
  hideAdd();
  const folder = cleanTitle((files[0].webkitRelativePath || '').split('/')[0]) || 'Sans titre';
  try {
    await importImages(files.filter(isImage), folder);
    done('Lecture ajoutée.');
  } catch (err) {
    fail(`« ${folder} » n'a pas été ajouté. ${err.message}`);
  }
});

// Title for loose images: the file name without its page number, e.g. "OnePiece_T24_001.jpg" -> "OnePiece T24".
function guessTitle(files) {
  const folder = (files[0].webkitRelativePath || '').split('/')[0];
  if (folder) return cleanTitle(folder) || 'Sans titre';
  const name = files[0].name.replace(IMAGE_RE, '').replace(/[\s_\-.]*(p|page)?\d+$/i, '');
  return cleanTitle(name) || 'Sans titre';
}

// "Blue_Lock - Tome 19 [FR] (scan)" -> "Blue Lock Tome 19"
function cleanTitle(raw) {
  const t = String(raw)
    .replace(/\.(pdf|cbz|zip)$/i, '')
    .replace(/\[[^\]]*\]|\([^)]*\)|\{[^}]*\}/g, ' ') // [FR], (scan), {v2}...
    .replace(/[_.]+/g, ' ')
    .replace(/(^|\s)-+|-+(?=\s|$)/g, ' ') // " - " separators, dashes around words
    .replace(/\s+/g, ' ')
    .trim();
  return t.charAt(0).toUpperCase() + t.slice(1);
}

const pathOf = (f) => f.webkitRelativePath || f.name;

async function importImages(files, title, label = '') {
  if (!files.length) throw new Error("Aucune image trouvée (formats acceptés : JPG, PNG, WEBP, GIF, AVIF).");
  files = [...files].sort((a, b) => collator.compare(pathOf(a), pathOf(b)));

  // Read every image fully; if a single one fails, nothing is saved.
  const pages = [];
  for (let i = 0; i < files.length; i++) {
    progress(`${label}Lecture des images… ${i + 1} / ${files.length}`, 0.05 + 0.8 * (i / files.length));
    try {
      const f = files[i];
      pages.push(new Blob([await f.arrayBuffer()], { type: f.type || mimeOf(f.name) }));
    } catch {
      throw new Error(`L'image « ${files[i].name} » n'a pas pu être lue.`);
    }
  }
  await savePages(pages, { title, ...parseSeries(title) }, label);
}

const MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif', bmp: 'image/bmp' };
const mimeOf = (name) => MIME[name.split('.').pop().toLowerCase()] || 'image/jpeg';

// A CBZ is a zip of images (plus sometimes a ComicInfo.xml with the series and number).
async function importCbz(file, label = '') {
  const data = new Uint8Array(await file.arrayBuffer());
  progress(`${label}Ouverture de « ${file.name} »…`, 0.3);
  let entries;
  try {
    entries = await new Promise((resolve, reject) => unzip(data, {
      filter: (f) => !/(^|\/)(__MACOSX|\.)/.test(f.name) && (IMAGE_RE.test(f.name) || /(^|\/)comicinfo\.xml$/i.test(f.name)),
    }, (err, out) => (err ? reject(err) : resolve(out))));
  } catch {
    throw new Error('Le fichier est abîmé ou incomplet : il ne peut pas être ouvert.');
  }
  const names = Object.keys(entries).filter((n) => IMAGE_RE.test(n)).sort((a, b) => collator.compare(a, b));
  if (!names.length) throw new Error("Il n'y a aucune image dedans.");
  const empty = names.find((n) => !entries[n].length);
  if (empty) throw new Error(`L'image « ${empty} » est vide : le fichier est incomplet.`);
  const pages = names.map((n) => new Blob([entries[n]], { type: mimeOf(n) }));

  let title = cleanTitle(file.name) || 'Sans titre';
  let info = parseSeries(title);
  const xmlName = Object.keys(entries).find((n) => /comicinfo\.xml$/i.test(n));
  if (xmlName) {
    try {
      const xml = new DOMParser().parseFromString(new TextDecoder().decode(entries[xmlName]), 'application/xml');
      const get = (tag) => xml.getElementsByTagName(tag)[0]?.textContent.trim() || '';
      const series = get('Series');
      const number = Number(get('Number').replace(',', '.'));
      if (series && get('Number') && !Number.isNaN(number)) {
        info = { series, number };
        title = `${series} Tome ${numberText(number)}`;
      }
    } catch { /* bad ComicInfo: keep the file name */ }
  }
  await savePages(pages, { title, ...info }, label, names[0]);
}

// Saves a book made of images: cover, fingerprint, then pages + info in one go.
async function savePages(pages, { title, series, number }, label = '', firstName = '') {
  progress(`${label}Création de la couverture…`, 0.88);
  let cover;
  try {
    cover = await coverFromImage(pages[0]);
  } catch {
    throw new Error(`La première image${firstName ? ` (« ${firstName} »)` : ''} est illisible.`);
  }
  const key = await keyOf(pages[0], pages.length);
  const size = pages.reduce((s, p) => s + p.size, 0);
  if (await putBack(key, pages, size)) return;

  progress(`${label}Enregistrement…`, 0.95);
  const now = Date.now();
  await db.addBook({
    id: newId(), type: 'images', title, series, number, pages: pages.length, page: 1, cover,
    size, addedAt: now, lastReadAt: 0, key, syncedAt: 0,
  }, pages);
  await renderLibrary();
  runSync(); // picks up the progress made on another device, if any
}

// The same tome added twice would show twice: refuse it with a clear message.
// If only its cover was kept, its file is put back (returns true) and its progress stays.
async function putBack(key, content, size) {
  const twin = key && (await db.allBooks()).find((b) => b.key === key);
  if (!twin) return false;
  if (twin.removed) {
    await db.restoreFile(twin.id, content, size);
    await renderLibrary();
    return true;
  }
  throw new Error(`Ce tome est déjà dans ta bibliothèque (« ${twin.title} »).`);
}

// Fingerprint used by the sync to recognise the same book on another device.
async function keyOf(blob, pages) {
  try { return await fingerprint(blob, pages); } catch { return undefined; }
}

async function coverFromImage(blob) {
  const bmp = await createImageBitmap(blob);
  const canvas = document.createElement('canvas');
  canvas.width = 400;
  canvas.height = Math.round(bmp.height * (400 / bmp.width));
  canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
  bmp.close();
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.82));
}

const newId = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);

$('#urlForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const raw = $('#urlInput').value.trim();
  if (!raw) return $('#urlInput').focus();
  let url;
  try {
    if (/\s/.test(raw)) throw new Error('space');
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    // A real address has a domain with a dot (or is a local address).
    if (!/\./.test(url.hostname) && url.hostname !== 'localhost') throw new Error('host');
  } catch {
    hideAdd();
    return fail("Ce lien n'est pas valide. Vérifie qu'il est complet (il commence souvent par https://).");
  }
  hideAdd();
  try {
    const bytes = await download(url);
    await importPdf(bytes, decodeURIComponent(url.pathname.split('/').pop() || 'Sans titre'));
    done('Lecture ajoutée.');
  } catch (err) {
    fail(err.message);
  }
});

// Downloads the whole file, refusing anything incomplete.
async function download(url) {
  progress('Connexion…', 0.02);
  let res;
  try {
    res = await fetch(url, { mode: 'cors', credentials: 'omit' });
  } catch {
    throw new Error("Impossible de récupérer ce lien. Soit tu n'as pas internet, soit ce site ne permet pas le téléchargement depuis une autre appli. Télécharge le PDF sur ton appareil, puis utilise « Choisir des fichiers ».");
  }
  if (!res.ok) throw new Error(`Le site a refusé l'accès (erreur ${res.status}). Vérifie le lien.`);

  const total = Number(res.headers.get('content-length')) || 0;
  const reader = res.body?.getReader();
  if (!reader) return new Uint8Array(await res.arrayBuffer());

  const chunks = [];
  let got = 0;
  try {
    for (;;) {
      const { done: end, value } = await reader.read();
      if (end) break;
      chunks.push(value);
      got += value.length;
      const mb = (got / 1048576).toFixed(1);
      progress(total ? `Téléchargement… ${mb} / ${(total / 1048576).toFixed(1)} Mo` : `Téléchargement… ${mb} Mo`,
        total ? 0.05 + 0.6 * (got / total) : 0.3);
    }
  } catch {
    throw new Error("Le téléchargement a été coupé. Rien n'a été ajouté : réessaie quand la connexion est stable.");
  }
  if (total && got < total) throw new Error("Le fichier est arrivé incomplet. Rien n'a été ajouté : réessaie.");

  const bytes = new Uint8Array(got);
  let pos = 0;
  for (const c of chunks) { bytes.set(c, pos); pos += c.length; }
  return bytes;
}

// Checks the PDF, reads its title and page count, draws a cover, then saves it all.
async function importPdf(bytes, nameHint, label = '') {
  if (!isPdf(bytes)) throw new Error("Ce n'est pas un fichier PDF (le lien mène peut-être à une page web).");
  const blob = new Blob([bytes], { type: 'application/pdf' });

  progress(`${label}Analyse du PDF…`, 0.7);
  const task = pdfjs.getDocument({ data: bytes }); // pdf.js takes over `bytes`; the blob keeps its own copy
  let pdf;
  try {
    pdf = await task.promise;
  } catch (err) {
    if (err?.name === 'PasswordException') throw new Error('Ce PDF est protégé par un mot de passe : il ne peut pas être ajouté.');
    throw new Error('Ce PDF semble abîmé ou incomplet : il ne peut pas être ouvert.');
  }

  try {
    const pages = pdf.numPages;
    if (!pages) throw new Error('Ce PDF ne contient aucune page.');
    let title = '';
    try { title = (await pdf.getMetadata()).info?.Title?.trim() || ''; } catch {}
    if (!title || /^untitled|^microsoft word|\.(docx?|indd)$/i.test(title)) {
      title = cleanTitle(nameHint) || 'Sans titre';
    }

    progress(`${label}Création de la couverture…`, 0.85);
    const cover = await renderCover(pdf);

    const key = await keyOf(blob, pages);
    if (await putBack(key, blob, blob.size)) return;
    progress(`${label}Enregistrement…`, 0.95);
    const now = Date.now();
    await db.addBook({
      id: newId(), type: 'pdf', title, ...parseSeries(title), pages, page: 1, cover, size: blob.size,
      addedAt: now, lastReadAt: 0, key, syncedAt: 0,
    }, blob);
  } finally {
    task.destroy();
  }
  await renderLibrary();
  runSync();
}

function isPdf(bytes) {
  // A PDF starts with "%PDF" (sometimes after a few junk bytes).
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 1024));
  return head.includes('%PDF');
}

async function renderCover(pdf) {
  const page = await pdf.getPage(1);
  const base = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: 400 / base.width });
  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);
  await page.render({ canvas, viewport }).promise;
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.82));
}

/* ================= Toast (progress + messages) ================= */

const toast = $('#toast');
let toastTimer;
function progress(text, ratio) {
  clearTimeout(toastTimer);
  toast.hidden = false;
  toast.classList.remove('error');
  $('#toastText').textContent = text;
  $('#toastBar').hidden = false;
  $('#toastBar span').style.width = `${Math.round(ratio * 100)}%`;
  $('#toastClose').hidden = true;
}
function done(text) {
  progress(text, 1);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 2500);
}
function fail(text) {
  clearTimeout(toastTimer);
  toast.hidden = false;
  toast.classList.add('error');
  $('#toastText').textContent = text;
  $('#toastBar').hidden = true;
  $('#toastClose').hidden = false;
}
$('#toastClose').addEventListener('click', () => { toast.hidden = true; });

/* ================= Reader ================= */

const readerEl = $('#reader');
const canvas = $('#pageCanvas');
const slider = $('#pageSlider');
// Open book: its info, its content (PDF or list of images), the page shown,
// running PDF renders, and which pages are shown together (groupOf).
const state = {
  book: null, pdf: null, loading: null, images: null, page: 1,
  tasks: [], token: 0, groupOf: [], groupKey: null, next: null,
};

// Only the cover was kept: offer to put the file back.
async function askFileBack(book) {
  const ok = await ask({
    title: `« ${book.title} » n'est plus sur cet appareil`,
    text: 'Tu as supprimé son fichier pour gagner de la place. Pour le relire, choisis à nouveau son fichier.',
    ok: 'Choisir le fichier',
  });
  if (ok) $('#fileInput').click();
}

// fromReader: the reader is already open (next tome), so it must not add a history step.
async function openReader(id, { fromReader = false } = {}) {
  const book = await db.getBook(id);
  if (book?.removed) return askFileBack(book);
  const file = await db.getFile(id);
  if (!book || !file) return fail('Cette lecture est introuvable sur cet appareil.');
  if (fromReader && readerEl.hidden) return; // closed meanwhile

  releaseBook();
  state.book = book;
  // Resume where we stopped; a book finished and left at its end starts again from page 1.
  const atEnd = (book.page || 1) >= book.pages - 1;
  state.page = book.finished && atEnd ? 1 : Math.min(Math.max(book.page || 1, 1), book.pages);
  state.saveWarned = false;
  $('#readerTitle').textContent = book.title;
  slider.max = book.pages;
  canvas.width = canvas.height = 0;
  readerEl.hidden = false;
  document.body.style.overflow = 'hidden';
  if (fromReader) history.replaceState({ reader: id }, '');
  else history.pushState({ reader: id }, '');
  showUi();

  if (book.type === 'images') {
    state.images = file; // list of page images
  } else {
    try {
      state.loading = pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) });
      state.pdf = await state.loading.promise;
    } catch {
      history.back(); // closes the reader (and removes the history step it added)
      return fail("Ce PDF n'a pas pu être ouvert.");
    }
  }
  state.groupKey = null;
  // Opening is not reading: nothing is saved until a page is turned, so an old page opened
  // here never replaces a newer one coming from another device.
  showPage(state.page, { save: spread(state.page).length === book.pages });
  findNext();
  keepScreenOn();
  detectSpreads(book);
}

// Forgets the open book and stops what is still being drawn.
function releaseBook() {
  state.token++;
  state.tasks.forEach((t) => t.cancel());
  state.tasks = [];
  state.loading?.destroy();
  state.pdf = state.book = state.loading = state.images = state.next = null;
  $('#nextBtn').hidden = true;
  letScreenSleep();
  clearTimeout(sharpenTimer);
  fingers.clear();
  zoom.key = '';
  resetZoom();
}

/* ---- Last page: next tome of the series ---- */

// Next tome = the first one not finished with a higher number in the same series.
async function findNext() {
  const { book } = state;
  const { series, number } = infoOf(book);
  let next = null;
  if (series && number != null) {
    next = (await db.allBooks())
      .map((b) => ({ b, ...infoOf(b) }))
      .filter((x) => !x.b.finished && !x.b.removed && x.number > number && seriesKey(x.series) === seriesKey(series))
      .sort((x, y) => x.number - y.number)[0] || null;
  }
  if (state.book !== book) return;
  state.next = next;
  updateNextBtn();
}

function updateNextBtn() {
  const { next, book } = state;
  const btn = $('#nextBtn');
  btn.hidden = !(next && isOpen() && spread(state.page).includes(book.pages));
  if (next) btn.textContent = `${isReading(next.b) ? 'Reprendre' : 'Lire'} le tome ${numberText(next.number)}`;
}

function openNext() {
  const { next } = state;
  if (!next) return;
  state.next = null; // a double tap opens it once
  $('#nextBtn').hidden = true;
  openReader(next.b.id, { fromReader: true });
}

function closeReader() {
  if (readerEl.hidden) return;
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  readerEl.hidden = true;
  document.body.style.overflow = '';
  releaseBook();
  renderLibrary();
  runSync();
}

const isOpen = () => Boolean(state.pdf || state.images);

/* ---- One page or two pages side by side ---- */

// Saved choice: one page (two only for a drawing that covers both), or always two. One page by default.
let layoutPref = null;
try { layoutPref = localStorage.getItem('layout'); } catch {}
const isDouble = () => layoutPref === 'double';

// Which pages are shown together (see spreads.js). Rebuilt when the mode,
// the direction or the detection of cut drawings changes.
function regroup() {
  const s = state.book.spreads;
  const groups = groupPages(state.book.pages, {
    double: isDouble(),
    cut: s ? (isPrintedRtl() ? s.rtl : s.ltr) : [],
    wide: s?.wide || [],
  });
  state.groupOf = [];
  for (const g of groups) for (const p of g) state.groupOf[p] = g;
  state.groupKey = layoutKey();
}
const layoutKey = () => `${isDouble()}-${isPrintedRtl()}-${state.book.spreads?.v}-${Boolean(state.book.spreads)}`;

function spread(n) {
  if (state.groupKey !== layoutKey()) regroup();
  return state.groupOf[n] || [n];
}

// Looks for drawings cut in two the first time an image book is opened (a few seconds,
// in the background), then remembers the result.
async function detectSpreads(book) {
  if (book.type !== 'images' || book.spreads?.v === SPREADS_VERSION) return;
  try {
    const found = await analyze(state.images);
    if (state.book !== book) return; // reader closed meanwhile
    book.spreads = found;
    await db.updateBook(book.id, { spreads: found });
    showPage(state.page, { save: false });
  } catch (err) {
    console.error(err);
  }
}

function step(dir) {
  if (!isOpen()) return;
  const s = spread(state.page);
  if (dir > 0 && s[s.length - 1] < state.book.pages) showPage(s[s.length - 1] + 1);
  if (dir < 0 && s[0] > 1) showPage(spread(s[0] - 1)[0]);
}

/* ---- Reading direction ---- */

// Manga direction (right to left) by default for image folders, book direction for PDFs.
// Each book keeps its own choice.
const isRtl = () => state.book.rtl ?? state.book.type === 'images';
// Side by side, pages follow the printed book when its drawings tell the direction,
// so the Manga/Livre button can never put the two halves of a drawing the wrong way round.
const isPrintedRtl = () => {
  const printed = printedDirection(state.book.spreads);
  return printed ? printed === 'rtl' : isRtl();
};
// Going "left" means forward in a manga, back in a book.
const stepToward = (side) => step((side === 'left') === isRtl() ? 1 : -1);

$('#dirBtnReader').addEventListener('click', () => {
  state.book.rtl = !isRtl();
  db.updateBook(state.book.id, { rtl: state.book.rtl });
  showPage(state.page);
});

$('#layoutBtn').addEventListener('click', () => {
  layoutPref = isDouble() ? 'single' : 'double';
  try { localStorage.setItem('layout', layoutPref); } catch {}
  showPage(state.page);
});

// Safari may lose the images of a book left open for long: read them again from the storage.
async function openImage(n) {
  const { book } = state;
  try {
    return await createImageBitmap(state.images[n - 1]);
  } catch (err) {
    await db.reconnect();
    const file = await db.getFile(book.id);
    if (state.book !== book || !file) throw err;
    state.images = file;
    return createImageBitmap(file[n - 1]);
  }
}

// Loads one page (PDF page or image) and returns its size and a way to draw it.
async function loadPage(n) {
  if (state.images) {
    const bmp = await openImage(n);
    return {
      w: bmp.width, h: bmp.height, maxH: bmp.height,
      draw: async (ctx, x, w, h) => { ctx.drawImage(bmp, x, 0, w, h); },
      close: () => bmp.close(),
    };
  }
  const page = await state.pdf.getPage(n);
  const vp = page.getViewport({ scale: 1 });
  return {
    w: vp.width, h: vp.height, maxH: Infinity,
    draw: async (ctx, x, w, h) => {
      const c = document.createElement('canvas');
      c.width = Math.round(w);
      c.height = Math.round(h);
      const task = page.render({ canvas: c, viewport: page.getViewport({ scale: h / vp.height }) });
      state.tasks.push(task);
      await task.promise;
      ctx.drawImage(c, x, 0);
    },
    close: () => {},
  };
}

async function showPage(n, { save = true } = {}) {
  if (!isOpen()) return;
  n = Math.min(Math.max(n, 1), state.book.pages);
  const shown = spread(n);
  state.page = shown[0];
  updatePageUi(shown);
  if (save) {
    savePage(shown);
    keepScreenOn();
  }
  await drawPages(shown);
}

// Draws the pages on screen. Same pages as before (zoom, resize): the zoom is kept
// and the drawing gets sharper. Other pages: back to the normal size.
async function drawPages(shown) {
  const key = shown.join();
  const scale = key === zoom.key ? zoom.s : 1;
  const token = ++state.token;
  state.tasks.forEach((t) => t.cancel());
  state.tasks = [];
  const spinner = setTimeout(() => { $('#pageLoading').hidden = false; }, 250);
  let pages = [];
  try {
    pages = await Promise.all(shown.map(loadPage));
    if (token !== state.token) return;

    // All pages get the same height and sit side by side, as big as the screen allows.
    const stage = $('#stage');
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const ratio = pages.reduce((sum, p) => sum + p.w / p.h, 0);
    const cssH = Math.min(stage.clientHeight, stage.clientWidth / ratio);
    let h = Math.min(cssH * dpr * scale, ...pages.map((p) => p.maxH)); // images are never enlarged
    h = Math.min(h, Math.sqrt(16e6 / ratio)); // stay under the iPhone canvas limit

    const off = document.createElement('canvas'); // draw off-screen, then swap: no flicker
    off.width = Math.max(1, Math.round(h * ratio));
    off.height = Math.max(1, Math.round(h));
    const ctx = off.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    let x = 0;
    const ordered = isPrintedRtl() ? [...pages].reverse() : pages; // manga: first page on the right
    await Promise.all(ordered.map((p) => {
      const w = (p.w / p.h) * h;
      const at = x;
      x += w;
      return p.draw(ctx, at, w, h);
    }));
    if (token !== state.token) return;

    canvas.width = off.width;
    canvas.height = off.height;
    canvas.getContext('2d').drawImage(off, 0, 0);
    canvas.style.width = `${Math.floor(cssH * ratio)}px`;
    canvas.style.height = `${Math.floor(cssH)}px`;
    if (key !== zoom.key) resetZoom();
    zoom.key = key;
    zoom.drawn = scale;
    applyZoom();
  } catch (err) {
    if (err?.name !== 'RenderingCancelledException') console.error(err);
  } finally {
    pages.forEach((p) => p.close());
    clearTimeout(spinner);
    if (token === state.token) $('#pageLoading').hidden = true;
  }
}

/* ---- Zoom: two fingers (phone, trackpad), then move the page with one finger ---- */

// s = size (1 = whole page), x/y = offset from the centre of the screen,
// key = pages on screen, drawn = size the current drawing was made for.
const zoom = { s: 1, x: 0, y: 0, key: '', drawn: 1 };
const MAX_ZOOM = 5;
const stageEl = $('#stage');

function resetZoom() {
  Object.assign(zoom, { s: 1, x: 0, y: 0 });
  applyZoom();
}

// The page never leaves the screen: its edges stop at the edges of the screen.
function applyZoom() {
  const maxX = Math.max(0, (canvas.offsetWidth * zoom.s - stageEl.clientWidth) / 2);
  const maxY = Math.max(0, (canvas.offsetHeight * zoom.s - stageEl.clientHeight) / 2);
  zoom.x = Math.min(Math.max(zoom.x, -maxX), maxX);
  zoom.y = Math.min(Math.max(zoom.y, -maxY), maxY);
  canvas.style.transform = zoom.s === 1 ? '' : `translate(${zoom.x}px, ${zoom.y}px) scale(${zoom.s})`;
}

// Zooms by a factor, keeping the point under the fingers in place.
function zoomAt(factor, clientX, clientY) {
  const s = Math.min(Math.max(zoom.s * factor, 1), MAX_ZOOM);
  const px = clientX - stageEl.clientWidth / 2;
  const py = clientY - stageEl.clientHeight / 2;
  zoom.x = px - (px - zoom.x) * (s / zoom.s);
  zoom.y = py - (py - zoom.y) * (s / zoom.s);
  zoom.s = s;
  applyZoom();
  sharpenSoon();
}

// Once the fingers stop, redraws the page with more detail.
let sharpenTimer;
function sharpenSoon() {
  clearTimeout(sharpenTimer);
  sharpenTimer = setTimeout(() => {
    if (!isOpen() || fingers.size) return;
    if (zoom.s < 1.1) resetZoom(); // nearly normal: a tap must turn the page again
    const shown = spread(state.page);
    if (shown.join() === zoom.key && zoom.s > zoom.drawn * 1.1) drawPages(shown);
  }, 200);
}

const fingers = new Map(); // pointers touching the page
let dragged = false; // the gesture in progress is a zoom or a move, not a tap
let origin = null;

stageEl.addEventListener('pointerdown', (e) => {
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  if (e.isPrimary) fingers.clear(); // a lost "finger up" must not block the next gesture
  if (!fingers.size) { dragged = false; origin = { x: e.clientX, y: e.clientY }; }
  fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (fingers.size > 1) dragged = true;
});

window.addEventListener('pointermove', (e) => {
  const was = fingers.get(e.pointerId);
  if (!was) return;
  const now = { x: e.clientX, y: e.clientY };
  const other = [...fingers].find(([id]) => id !== e.pointerId)?.[1];
  fingers.set(e.pointerId, now);
  if (other) {
    const before = Math.hypot(was.x - other.x, was.y - other.y);
    const after = Math.hypot(now.x - other.x, now.y - other.y);
    zoom.x += (now.x - was.x) / 2; // the page also follows the middle of the two fingers
    zoom.y += (now.y - was.y) / 2;
    if (before > 0) zoomAt(after / before, (now.x + other.x) / 2, (now.y + other.y) / 2);
  } else if (zoom.s > 1) {
    if (!dragged && Math.hypot(now.x - origin.x, now.y - origin.y) < 8) return; // still a tap
    dragged = true;
    zoom.x += now.x - was.x;
    zoom.y += now.y - was.y;
    applyZoom();
  }
});

for (const type of ['pointerup', 'pointercancel']) {
  window.addEventListener(type, (e) => {
    if (fingers.delete(e.pointerId) && !fingers.size) sharpenSoon();
  });
}

// Trackpad (Mac/PC): two fingers apart = zoom (sent as Ctrl + wheel), two fingers sliding = move.
readerEl.addEventListener('wheel', (e) => {
  if (e.ctrlKey) {
    e.preventDefault(); // not the browser's own zoom
    zoomAt(Math.exp(-Math.max(-50, Math.min(50, e.deltaY)) * 0.01), e.clientX, e.clientY);
  } else if (zoom.s > 1) {
    e.preventDefault();
    zoom.x -= e.deltaX;
    zoom.y -= e.deltaY;
    applyZoom();
  }
}, { passive: false });

// Safari has its own events for two fingers. On iPhone they are only blocked (they would zoom
// the whole app, buttons included; the pointers above do the work). On a Mac they do the zoom.
let gestureScale = 1;
readerEl.addEventListener('gesturestart', (e) => { e.preventDefault(); gestureScale = 1; });
readerEl.addEventListener('gesturechange', (e) => {
  e.preventDefault();
  if (navigator.maxTouchPoints > 0) return;
  zoomAt(e.scale / gestureScale, e.clientX, e.clientY);
  gestureScale = e.scale;
});

function updatePageUi(shown) {
  const total = state.book.pages;
  const last = shown[shown.length - 1];
  slider.value = shown[0];
  $('#pageInfo').textContent = `${shown.join('-')} / ${total}`;
  const atStart = shown[0] <= 1;
  const atEnd = last >= total;
  const rtl = isRtl();
  const left = $('[data-action=left]');
  const right = $('[data-action=right]');
  left.disabled = rtl ? atEnd : atStart;
  right.disabled = rtl ? atStart : atEnd;
  left.setAttribute('aria-label', rtl ? 'Page suivante' : 'Page précédente');
  right.setAttribute('aria-label', rtl ? 'Page précédente' : 'Page suivante');
  slider.dir = rtl ? 'rtl' : 'ltr'; // the bar fills from the right in a manga
  $('#dirBtnReader').textContent = rtl ? '← Manga' : 'Livre →';
  $('#dirBtnReader').classList.toggle('on', rtl);
  readerEl.classList.toggle('is-double', isDouble());
  updateNextBtn();
}

// Saved at every page change, so nothing is lost if the app is closed.
function savePage(shown) {
  const { book } = state;
  book.page = shown[0];
  const patch = { page: shown[0], lastReadAt: Date.now() };
  // Seeing the last page marks the book "Terminé".
  if (shown.includes(book.pages) && !book.finished) {
    book.finished = true;
    Object.assign(patch, { finished: true, finishedAt: Date.now() });
  } else if (book.finished && shown[0] > 1 && !shown.includes(book.pages)) {
    // Reading again (or the end was reached by mistake): back to "En cours" with "Reprendre".
    book.finished = false;
    patch.finished = false;
  }
  db.updateBook(book.id, patch).catch((err) => {
    console.error(err);
    if (state.saveWarned) return; // one message per reading, not one per page
    state.saveWarned = true;
    fail(err?.name === 'QuotaExceededError'
      ? "Plus de place sur cet appareil : la page n'a pas été sauvegardée. Supprime des tomes déjà lus dans Réglages."
      : "La page n'a pas pu être sauvegardée. Ferme et rouvre l'appli, puis réessaie.");
  });
}

/* ---- Screen kept on while reading ---- */

// Renewed at each page; after 10 minutes on the same page the screen may turn off again.
let screenLock = null;
let screenTimer;
async function keepScreenOn() {
  clearTimeout(screenTimer);
  screenTimer = setTimeout(letScreenSleep, 10 * 60000);
  if (!navigator.wakeLock || (screenLock && !screenLock.released)) return;
  try {
    const lock = await navigator.wakeLock.request('screen');
    if (readerEl.hidden || (screenLock && !screenLock.released)) lock.release();
    else screenLock = lock;
  } catch { /* refused (low battery, app hidden): the screen turns off as usual */ }
}
function letScreenSleep() {
  clearTimeout(screenTimer);
  screenLock?.release().catch(() => {});
  screenLock = null;
}

/* ---- Turning pages: buttons, click on the sides, keyboard ---- */

readerEl.addEventListener('click', (e) => {
  const action = e.target.closest('[data-action]')?.dataset.action;
  if (action === 'left' || action === 'right') stepToward(action);
  else if (action === 'next-book') openNext();
  else if (action === 'close-reader') history.back();
  else if (!e.target.closest('.controls')) {
    if (dragged) { dragged = false; return; } // end of a zoom or a move
    if (zoom.s > 1) return toggleUi(); // zoomed in: a tap never turns the page by mistake
    // Click/tap on the left or right third turns the page that way; middle = show/hide buttons.
    const x = e.clientX / readerEl.clientWidth;
    if (x < 0.33) stepToward('left');
    else if (x > 0.67) stepToward('right');
    else toggleUi();
    return;
  }
  showUi();
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (!askDialog.hidden) return askDone?.($('#askInput').hidden ? false : null);
    if (!editDialog.hidden) { editDialog.hidden = true; return; }
  }
  if (!askDialog.hidden || !editDialog.hidden) return; // typing in a form: no page turns
  if (readerEl.hidden || e.metaKey || e.ctrlKey || e.altKey) return;
  // ← and → follow the screen (and so the reading direction); the others always go forward/back.
  const keys = { ArrowDown: 1, PageDown: 1, ' ': 1, ArrowUp: -1, PageUp: -1 };
  const side = { ArrowLeft: 'left', ArrowRight: 'right' }[e.key];
  if (side || e.key in keys) {
    e.preventDefault();
    if (document.activeElement === slider) slider.blur();
    if (side) stepToward(side);
    else step(keys[e.key]);
  } else if (e.key === 'Escape' && !document.fullscreenElement) {
    history.back();
  }
});

// Tap the title to change title / series / number.
$('#readerTitle').addEventListener('click', () => openEdit(state.book.id));

/* ---- Edit title, series and number (reader title, or pencil in the settings) ---- */

const editDialog = $('#editDialog');
let editingId = null;

async function openEdit(id) {
  const book = await db.getBook(id);
  if (!book) return;
  editingId = id;
  const { series, number } = infoOf(book);
  $('#editName').value = book.title;
  $('#editSeries').value = series;
  $('#editNumber').value = number == null ? '' : numberText(number);
  $('#editError').hidden = true;
  // One tap to put the tome in an existing series, or "Aucune" to take it out.
  const names = new Map();
  for (const b of await db.allBooks()) {
    const s = infoOf(b).series;
    if (s && !names.has(seriesKey(s))) names.set(seriesKey(s), s);
  }
  const chips = [...names.values()].sort(collator.compare).map((s) => [s, s]);
  chips.push(['', 'Aucune (Autres lectures)']);
  $('#editSeriesList').replaceChildren(...chips.map(([value, label]) => {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'chip';
    chip.dataset.series = value;
    chip.textContent = label;
    return chip;
  }));
  markSeriesChip();
  editDialog.hidden = false;
}

function markSeriesChip() {
  const key = seriesKey($('#editSeries').value);
  $('#editSeriesList').querySelectorAll('.chip').forEach((c) => c.classList.toggle('on', seriesKey(c.dataset.series) === key));
}
$('#editSeries').addEventListener('input', markSeriesChip);

editDialog.addEventListener('click', (e) => {
  if (e.target.closest('[data-action=close-edit]')) editDialog.hidden = true;
  const chip = e.target.closest('.chip');
  if (chip) {
    $('#editSeries').value = chip.dataset.series;
    markSeriesChip();
  }
});

$('#editForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const showError = (text) => { $('#editError').textContent = text; $('#editError').hidden = false; };
  const title = $('#editName').value.trim();
  const series = $('#editSeries').value.trim().replace(/\s+/g, ' ');
  const rawNumber = $('#editNumber').value.trim().replace(',', '.');
  const number = rawNumber === '' ? null : Number(rawNumber);
  if (!title) return showError('Le titre ne peut pas être vide.');
  if (number !== null && (Number.isNaN(number) || number < 0)) return showError('Le numéro doit être un nombre, par exemple 19.');
  try {
    await db.updateBook(editingId, { title, series, number });
  } catch {
    return showError("L'enregistrement n'a pas marché. Réessaie.");
  }
  editDialog.hidden = true;
  if (state.book?.id === editingId) {
    Object.assign(state.book, { title, series, number });
    $('#readerTitle').textContent = title;
    findNext();
  }
  if (!syncDialog.hidden) await renderManageList();
  if ($('#reader').hidden) await renderLibrary();
});

slider.addEventListener('input', () => {
  $('#pageInfo').textContent = `${spread(Number(slider.value)).join('-')} / ${state.book.pages}`;
  showUi();
});
slider.addEventListener('change', () => showPage(Number(slider.value)));

// Back button / swipe-back closes the reader instead of leaving the app.
window.addEventListener('popstate', closeReader);

// Fullscreen: only where the browser supports it (not on iPhone, where the
// home-screen app is already full screen).
const fsBtn = $('#fsBtn');
fsBtn.hidden = !document.fullscreenEnabled;
fsBtn.addEventListener('click', () => {
  if (document.fullscreenElement) document.exitFullscreen();
  else readerEl.requestFullscreen().catch(() => {});
});

// Controls appear on tap and fade after a few seconds.
let uiTimer;
function showUi() {
  readerEl.classList.remove('hide-ui');
  clearTimeout(uiTimer);
  uiTimer = setTimeout(() => {
    if (readerEl.querySelector('.controls:hover')) return showUi(); // mouse on the buttons: keep them
    readerEl.classList.add('hide-ui');
  }, 3000);
}
// Moving the mouse brings the buttons back (Mac/PC).
readerEl.addEventListener('pointermove', (e) => {
  if (e.pointerType === 'mouse') showUi();
});
function toggleUi() {
  if (readerEl.classList.contains('hide-ui')) showUi();
  else { clearTimeout(uiTimer); readerEl.classList.add('hide-ui'); }
}

let resizeTimer;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { if (isOpen()) { resetZoom(); showPage(state.page, { save: false }); } }, 150);
});

/* ================= Sync between devices ================= */

const runSync = () => syncNow();

// Another device brought something newer: refresh the library, or go to its page in the open book.
sync.onChange = async () => {
  if (readerEl.hidden) return renderLibrary();
  const open = state.book;
  const fresh = open && await db.getBook(open.id);
  if (!fresh || state.book !== open || !isOpen()) return;
  const { page } = open;
  for (const k of db.SYNCED_FIELDS) if (k in fresh) open[k] = fresh[k];
  $('#readerTitle').textContent = open.title;
  if (open.page === page || spread(state.page).includes(open.page)) return;
  await showPage(open.page, { save: false });
  done(`Page ${open.page} : reprise de ton autre appareil.`);
};

const syncDialog = $('#syncDialog');

function formatWhen(t) {
  if (!t) return 'jamais';
  const min = Math.round((Date.now() - t) / 60000);
  if (min < 1) return "à l'instant";
  if (min < 60) return `il y a ${min} min`;
  return new Date(t).toLocaleString('fr-FR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

function showSyncState() {
  $('#syncBtn').dataset.status = sync.status;
  $('#syncOff').hidden = sync.enabled;
  $('#syncOn').hidden = !sync.enabled;
  const text = {
    ok: `✓ Synchronisé (${formatWhen(sync.lastSync)})`,
    busy: 'Synchronisation…',
    offline: sync.message,
    error: `⚠️ ${sync.message}`,
    off: '',
  }[sync.status];
  $('#syncState').textContent = text || '';
}
sync.onStatus = showSyncState;

$('#syncBtn').addEventListener('click', () => {
  showSyncState();
  $('#manageBox').open = false; // deletion stays tucked away until asked for
  renderManageList();
  syncDialog.hidden = false;
});

/* ---- Deleting books (inside the settings, folded by default) ---- */

const sizeText = (bytes) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} Go` : `${Math.max(1, Math.round(bytes / 1e6))} Mo`);

async function renderManageList() {
  const books = (await db.allBooks()).sort((a, b) => a.title.localeCompare(b.title, 'fr', { numeric: true }));
  const list = $('#manageList');
  const size = (all) => all.reduce((s, b) => s + (b.size || 0), 0);
  const here = books.filter((b) => !b.removed);
  const read = here.filter((b) => b.finished);
  $('#spaceUsed').textContent = here.length ? `Place utilisée : ${sizeText(size(here))}` : '';
  $('#freeBtn').hidden = !read.length;
  $('#freeBtn').textContent = `Supprimer les tomes terminés (${sizeText(size(read))})`;
  if (!books.length) {
    list.innerHTML = '<li class="manage-empty">Aucune lecture.</li>';
    return;
  }
  list.replaceChildren(...books.map((b) => {
    const li = document.createElement('li');
    const img = document.createElement('img');
    img.alt = '';
    showCover(img, b);
    const info = document.createElement('div');
    info.className = 'info';
    const name = document.createElement('b');
    name.textContent = b.title;
    const meta = document.createElement('small');
    meta.textContent = b.removed ? 'Fichier supprimé, couverture gardée' : `${b.pages} pages · ${sizeText(b.size || 0)}`;
    info.append(name, meta);
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'del';
    del.dataset.id = b.id;
    del.setAttribute('aria-label', `Supprimer ${b.title}`);
    del.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>';
    const edit = document.createElement('button');
    edit.type = 'button';
    edit.className = 'edit';
    edit.dataset.id = b.id;
    edit.setAttribute('aria-label', `Modifier ${b.title}`);
    edit.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4"/></svg>';
    li.append(img, info, edit, del);
    return li;
  }));
}

$('#manageList').addEventListener('click', async (e) => {
  const editBtn = e.target.closest('.edit');
  if (editBtn) return openEdit(editBtn.dataset.id);
  const btn = e.target.closest('.del');
  if (!btn) return;
  const book = await db.getBook(btn.dataset.id);
  if (!book) return;
  if (book.finished && !book.removed) return freeSpace([book]);
  const ok = await ask(book.removed ? {
    title: `Retirer « ${book.title} » ?`,
    text: 'Sa couverture disparaîtra aussi de cet appareil. Ta progression reste dans la synchro.',
    ok: 'Retirer', danger: true,
  } : {
    title: `Supprimer « ${book.title} » ?`,
    text: 'Le tome sera effacé de cet appareil et ne pourra pas être récupéré ici : il faudra le rajouter. Ta progression reste dans la synchro.',
    ok: 'Supprimer', danger: true,
  });
  if (!ok) return;
  try {
    await db.deleteBook(book.id);
  } catch {
    return fail("La suppression n'a pas marché. Réessaie.");
  }
  coverUrls.delete(book.id);
  await renderManageList();
  await renderLibrary();
});

// Finished tomes: only the file goes, the cover stays in "Terminés".
async function freeSpace(books) {
  const one = books.length === 1;
  const ok = await ask({
    title: one ? `Supprimer le fichier de « ${books[0].title} » ?` : `Supprimer les fichiers de ${books.length} tomes terminés ?`,
    text: `${one ? 'Sa couverture reste' : 'Leurs couvertures restent'} dans « Terminés ». Pour ${one ? 'le' : 'les'} relire, il faudra rajouter ${one ? 'son fichier' : 'les fichiers'}.`,
    ok: 'Supprimer', danger: true,
  });
  if (!ok) return;
  try {
    for (const b of books) {
      if (!b.key) { // needed to recognise the tome when it is added again
        const file = await db.getFile(b.id);
        await db.updateBook(b.id, { key: await fingerprint(Array.isArray(file) ? file[0] : file, b.pages) });
      }
      await db.removeFile(b.id);
    }
  } catch {
    fail("La suppression n'a pas marché. Réessaie.");
  }
  await renderManageList();
  await renderLibrary();
}
$('#freeBtn').addEventListener('click', async () => {
  freeSpace((await db.allBooks()).filter((b) => b.finished && !b.removed));
});

syncDialog.addEventListener('click', (e) => {
  if (e.target.closest('[data-action=close-sync]')) syncDialog.hidden = true;
});

$('#syncForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const token = $('#syncToken').value.trim();
  if (!token) return $('#syncToken').focus();
  $('#syncToken').value = '';
  await connect(token);
  if (sync.status === 'error') {
    const msg = sync.message;
    disconnect();
    showSyncState();
    return fail(msg);
  }
  showSyncState();
});

$('#syncNowBtn').addEventListener('click', runSync);
$('#syncOffBtn').addEventListener('click', async () => {
  const ok = await ask({
    title: 'Désactiver la synchro ?', text: 'Seulement sur cet appareil. Ta progression reste enregistrée ici et sur GitHub.',
    ok: 'Désactiver', danger: true,
  });
  if (!ok) return;
  disconnect();
  showSyncState();
});

// Sync when the app comes back on screen and when it is left (page closed, app switched).
document.addEventListener('visibilitychange', () => {
  runSync();
  if (!document.hidden && isOpen()) keepScreenOn(); // released by the browser while hidden
});
window.addEventListener('online', () => { runSync(); });

/* ================= Start ================= */

db.askPersistentStorage();
renderLibrary();
showSyncState();
runSync();
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  // A new version is downloaded in the background. It shows at once if nothing has been
  // touched yet, otherwise at the next start: never interrupt a reading or an import.
  let touched = false;
  for (const type of ['pointerdown', 'keydown', 'drop']) addEventListener(type, () => { touched = true; }, { capture: true, once: true });
  const updating = Boolean(navigator.serviceWorker.controller); // false on the very first visit
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (updating && !touched) location.reload();
  });
  navigator.serviceWorker.register('sw.js').then((reg) => {
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) reg.update().catch(() => {});
    });
  }).catch(() => {});
}
