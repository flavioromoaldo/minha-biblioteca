/* Minha Biblioteca v3.2 — vanilla JS SPA, offline-first.
   v3.2: visual glass/aurora, cor das letras nas Configurações e
   zoom da lupa robusto (imediato, sem corrida de renders).
   Mantém EXATAMENTE o IndexedDB ('biblioteca-v2') e as chaves
   de localStorage da v2.5: atualizar no mesmo endereço preserva
   livros, progresso, notas, capas e arquivos anexados.
   IndexedDB is the single source of truth. pdf.js is vendored locally
   (vendor/pdf.min.mjs, same version as the worker) and lazy-loaded
   only when the reader opens. */
'use strict';

const PDFJS_VERSION = '4.10.38';
const APP_VERSION = '3.2';
const DB_NAME = 'biblioteca-v2';
const DB_VERSION = 1;
const STORES = ['books', 'files', 'covers', 'notes', 'quotes', 'sessions', 'settings'];
const MAX_IMPORT_MB = 25;
const STATUS_LABELS = { 'quero-ler': 'Quero ler', 'lendo': 'Lendo', 'lido': 'Lido', 'abandonado': 'Abandonado' };

const DRIVE_BOOKS = [
  { id: 'drive_1ch0cck-KuHVbTEWC6aUw0kBsxnavACNA', title: 'Em mim basta', author: 'William Sanches', driveId: '1ch0cck-KuHVbTEWC6aUw0kBsxnavACNA' },
  { id: 'drive_1eEiNCEY82xJ-J6wNyLxbYUoVdIBlSuau', title: 'Emoções que curam', author: 'Daniel Goleman', driveId: '1eEiNCEY82xJ-J6wNyLxbYUoVdIBlSuau' },
  { id: 'drive_1RhseQiIFQjS0fB6NRNdD6YFU_gJfppWD', title: 'Hackeando Mentes', author: 'Marcelo Maia', driveId: '1RhseQiIFQjS0fB6NRNdD6YFU_gJfppWD' },
  { id: 'drive_1U3lsD6b8QbTP1Ex-DNPHdZvMnsxJS_7d', title: 'Riqueza Infinita', author: 'Omar Souki', driveId: '1U3lsD6b8QbTP1Ex-DNPHdZvMnsxJS_7d' }
];

/* ---------------- utils ---------------- */
const $ = (s, r) => (r || document).querySelector(s);
const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
const todayStr = (d) => { const x = d || new Date(); return x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0') + '-' + String(x.getDate()).padStart(2, '0'); };
const fmtDate = (ts) => ts ? new Date(ts).toLocaleDateString('pt-BR') : '—';
const fmtSize = (b) => { if (!b && b !== 0) return '—'; if (b < 1024) return b + ' B'; if (b < 1048576) return (b / 1024).toFixed(0) + ' KB'; return (b / 1048576).toFixed(1) + ' MB'; };
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* Accent-insensitive: "José" matches "jose" */
const norm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
const normKey = (title, author) => norm(title) + '|' + norm(author);

async function sha256Hex(buf) {
  const h = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(h)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

let toastTimer = null;
function toast(msg, ms) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), ms || 4000);
}

/* ---------------- IndexedDB (small promise wrapper) ---------------- */
const dbp = new Promise((resolve, reject) => {
  const req = indexedDB.open(DB_NAME, DB_VERSION);
  req.onupgradeneeded = (e) => {
    const db = e.target.result;
    for (const s of STORES) if (!db.objectStoreNames.contains(s)) db.createObjectStore(s);
  };
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

function idb(store, mode, op) {
  return dbp.then((db) => new Promise((resolve, reject) => {
    let req;
    try {
      const tx = db.transaction(store, mode);
      req = op(tx.objectStore(store));
      tx.onerror = () => reject(tx.error);
    } catch (err) { reject(err); return; }
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }));
}
const dbGet = (store, key) => idb(store, 'readonly', (s) => s.get(key));
const dbGetAll = (store) => idb(store, 'readonly', (s) => s.getAll());
const dbPut = (store, val, key) => idb(store, 'readwrite', (s) => s.put(val, key));
const dbDel = (store, key) => idb(store, 'readwrite', (s) => s.delete(key));
const dbKeys = (store) => idb(store, 'readonly', (s) => s.getAllKeys());

/* One atomic transaction across several stores. `fn` must only issue
   synchronous IDB requests (all async prep happens before). */
function idbTx(stores, fn) {
  return dbp.then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(stores, 'readwrite');
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Transação cancelada'));
    try { fn(tx); } catch (err) { tx.abort(); reject(err); }
  }));
}

const settingsGet = async (key, fallback) => { const v = await dbGet('settings', key); return v === undefined ? fallback : v; };
const settingsSet = (key, val) => dbPut('settings', val, key);

/* ---------------- state ---------------- */
let books = [];            // metadata array, sorted for display
let settings = { theme: 'dark', view: 'grid', goal: 12, reminderOn: false, reminderTime: '20:00', sort: 'titulo', defaultZoom: 1, textFontSize: 19, textColor: '' };
let ui = { filter: 'todos', query: '', detailId: null, notesTab: 'notes' };
let coverUrls = new Map(); // bookId -> objectURL
let deferredInstall = null;

/* ---------------- covers ---------------- */
function hashHue(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) >>> 0;
  return h % 360;
}
function wrapText(ctx, text, maxW) {
  const words = String(text || '').split(/\s+/);
  const lines = [];
  let line = '';
  for (const w of words) {
    const test = line ? line + ' ' + w : w;
    if (ctx.measureText(test).width > maxW && line) { lines.push(line); line = w; } else line = test;
  }
  if (line) lines.push(line);
  return lines.slice(0, 4);
}
/* Deterministic typographic placeholder, 2:3, no emoji. */
function placeholderCoverBlob(title, author) {
  return new Promise((resolve) => {
    const W = 200, H = 300;
    const c = document.createElement('canvas'); c.width = W; c.height = H;
    const x = c.getContext('2d');
    const hue = hashHue(title || 'livro');
    const g = x.createLinearGradient(0, 0, W, H);
    g.addColorStop(0, 'hsl(' + hue + ',45%,32%)');
    g.addColorStop(1, 'hsl(' + ((hue + 40) % 360) + ',50%,20%)');
    x.fillStyle = g; x.fillRect(0, 0, W, H);
    x.strokeStyle = 'rgba(255,255,255,.35)'; x.lineWidth = 2;
    x.strokeRect(10, 10, W - 20, H - 20);
    x.fillStyle = '#fff'; x.textAlign = 'center';
    x.font = 'bold 20px system-ui, sans-serif';
    const lines = wrapText(x, title || 'Sem título', W - 36);
    let y = 110;
    for (const ln of lines) { x.fillText(ln, W / 2, y); y += 26; }
    x.font = '14px system-ui, sans-serif'; x.fillStyle = 'rgba(255,255,255,.85)';
    const alines = wrapText(x, author || '', W - 36);
    y = H - 40 - (alines.length - 1) * 18;
    for (const ln of alines) { x.fillText(ln, W / 2, y); y += 18; }
    c.toBlob((b) => resolve(b || new Blob()), 'image/png');
  });
}
async function coverBlobFor(book) {
  const stored = await dbGet('covers', book.id);
  if (stored) return stored;
  const blob = await placeholderCoverBlob(book.title, book.author);
  if (!book.coverCustom) { try { await dbPut('covers', blob, book.id); } catch (e) { /* ignore */ } }
  return blob;
}
async function coverUrl(book) {
  if (coverUrls.has(book.id)) return coverUrls.get(book.id);
  const blob = await coverBlobFor(book);
  const url = URL.createObjectURL(blob);
  coverUrls.set(book.id, url);
  return url;
}
function invalidateCover(bookId) { const u = coverUrls.get(bookId); if (u) URL.revokeObjectURL(u); coverUrls.delete(bookId); }

/* ---------------- book helpers ---------------- */
const bookById = (id) => books.find((b) => b.id === id);
function progressOf(b) { return b.numPages ? clamp((b.currentPage || 0) / b.numPages, 0, 1) : 0; }
function pctOf(b) { return Math.round(progressOf(b) * 100); }
async function saveBook(b) { b.updatedAt = Date.now(); await dbPut('books', b, b.id); }
function statusLabel(b) { return b.favorite && ui.filter === 'favoritos' ? 'Favorito' : (STATUS_LABELS[b.status] || 'Quero ler'); }

/* ---------------- migration from the old app (runs once, defensive) ---------------- */
function lsJson(key) {
  try {
    const raw = localStorage.getItem(key);
    if (raw == null) return undefined;
    return JSON.parse(raw);
  } catch (e) { return undefined; }
}
function asArray(v) {
  if (Array.isArray(v)) return v;
  if (v && typeof v === 'object') return Object.values(v);
  return [];
}
function asMap(v) {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  const m = {};
  if (Array.isArray(v)) v.forEach((x, i) => { if (x && x.id != null) m[x.id] = x; else m[i] = x; });
  return m;
}
function pickNum(v, fallback) { const n = Number(v); return Number.isFinite(n) ? n : fallback; }
function lookupMap(map, raw, title, author) {
  if (!map) return undefined;
  const keys = [];
  if (raw && raw.id != null) keys.push(raw.id);
  if (title) { keys.push(title); keys.push(norm(title)); keys.push(normKey(title, author)); }
  for (const k of keys) if (map[k] !== undefined) return map[k];
  return undefined;
}

async function migrateOldData() {
  if (await settingsGet('migrated', false)) return null;
  const counts = { books: 0, notes: 0, quotes: 0, files: 0, progress: 0 };
  try {
    const deleted = new Set(asArray(lsJson('bib_deleted')).map((d) => norm(typeof d === 'string' ? d : (d && (d.title || d.id) || ''))));
    const statusMap = asMap(lsJson('bib_status'));
    const pagesMap = asMap(lsJson('bib_pages'));
    const localPagesMap = asMap(lsJson('bib_local_pages'));
    const ratingsMap = asMap(lsJson('bib_ratings'));
    const favsRaw = lsJson('bib_favs');
    const favSet = new Set(asArray(favsRaw).map((f) => norm(typeof f === 'string' ? f : (f && (f.title || f.id) || ''))));
    const coversMap = asMap(lsJson('bib_covers'));
    const notesRaw = lsJson('bib_notes') || lsJson('bib_book_notes');
    const quotesRaw = lsJson('bib_quotes');
    const readLog = lsJson('bib_read_log');
    const extra = asArray(lsJson('bib_extra'));

    const existingByKey = new Map(books.map((b) => [normKey(b.title, b.author), b]));
    const extraBooks = [];
    for (const raw of extra) {
      if (!raw || typeof raw !== 'object') continue;
      const title = raw.title || raw.name || '';
      if (!title) continue;
      if (deleted.has(norm(title))) continue;
      const author = raw.author || raw.autor || '';
      const key = normKey(title, author);
      if (existingByKey.has(key)) continue;
      const b = {
        id: raw.id && typeof raw.id === 'string' ? raw.id : ('old_' + uid()),
        title, author,
        numPages: pickNum(raw.pages || raw.numPages || raw.totalPages, 0),
        currentPage: pickNum(raw.currentPage || raw.page, 0),
        status: 'quero-ler', favorite: false, rating: 0,
        addedAt: pickNum(raw.addedAt || raw.createdAt, Date.now()),
        lastReadAt: pickNum(raw.lastReadAt, 0),
        updatedAt: Date.now(),
        driveId: raw.driveId || null,
        hash: raw.hash || raw.sha256 || null,
        fileSize: pickNum(raw.fileSize || raw.size, 0),
        hasFile: false, coverCustom: false, mode: 'pagina', crop: null, zoom: 1
      };
      // status / pages / rating / favs may be keyed by old id, raw title,
      // normalized title, or normalized title+author — try them all
      const st = lookupMap(statusMap, raw, title, author);
      if (st && STATUS_LABELS[st]) b.status = st;
      const pg = lookupMap(pagesMap, raw, title, author) ?? lookupMap(localPagesMap, raw, title, author);
      if (pg != null) { b.currentPage = pickNum(pg, 0); if (b.currentPage > 0) { b.status = b.status === 'quero-ler' ? 'lendo' : b.status; counts.progress++; } }
      const rt = lookupMap(ratingsMap, raw, title, author);
      if (rt != null) b.rating = clamp(pickNum(rt, 0), 0, 5);
      if (favSet.has(norm(title)) || (raw.id != null && favSet.has(raw.id))) b.favorite = true;
      extraBooks.push(b);
      existingByKey.set(key, b);
    }
    // Apply status/pages/ratings/favs to the 4 Drive books too (matched by title)
    for (const b of books) {
      const st = lookupMap(statusMap, b, b.title, b.author);
      if (st && STATUS_LABELS[st]) b.status = st;
      const pg = lookupMap(pagesMap, b, b.title, b.author) ?? lookupMap(localPagesMap, b, b.title, b.author);
      if (pg != null) { b.currentPage = pickNum(pg, 0); if (b.currentPage > 0) counts.progress++; }
      const rt = lookupMap(ratingsMap, b, b.title, b.author);
      if (rt != null) b.rating = clamp(pickNum(rt, 0), 0, 5);
      if (favSet.has(norm(b.title)) || favSet.has(b.id)) b.favorite = true;
    }
    // Old covers (data URLs) -> covers store
    for (const [k, v] of Object.entries(coversMap)) {
      try {
        if (typeof v !== 'string' || !v.startsWith('data:image')) continue;
        const target = books.find((b) => b.id === k) || extraBooks.find((b) => b.id === k) ||
          books.find((b) => norm(b.title) === norm(k)) || extraBooks.find((b) => norm(b.title) === norm(k));
        if (!target) continue;
        const res = await fetch(v);
        const blob = await res.blob();
        if (blob && blob.size > 0) { await dbPut('covers', blob, target.id); target.coverCustom = true; }
      } catch (e) { /* per-cover failure must not break migration */ }
    }
    // Notes & quotes: accept map bookId->array or flat array with bookId/bookTitle
    const importItems = async (raw, store, counter) => {
      if (!raw) return;
      const items = asArray(raw);
      const grouped = {};
      for (const it of items) {
        if (!it || typeof it !== 'object') continue;
        const bk = it.bookId || it.book || it.id;
        const title = it.bookTitle || it.title;
        let target = books.find((b) => b.id === bk) || extraBooks.find((b) => b.id === bk);
        if (!target && title) target = books.find((b) => norm(b.title) === norm(title)) || extraBooks.find((b) => norm(b.title) === norm(title));
        if (!target && typeof raw === 'object' && !Array.isArray(raw)) {
          // raw was a map: key is the book id/title
        }
        if (!target) continue;
        (grouped[target.id] = grouped[target.id] || []).push(it);
      }
      // map form: keys are book ids/titles
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        for (const [k, arr] of Object.entries(raw)) {
          const target = books.find((b) => b.id === k) || extraBooks.find((b) => b.id === k) ||
            books.find((b) => norm(b.title) === norm(k)) || extraBooks.find((b) => norm(b.title) === norm(k));
          if (!target) continue;
          for (const it of asArray(arr)) (grouped[target.id] = grouped[target.id] || []).push(it);
        }
      }
      for (const [bookId, list] of Object.entries(grouped)) {
        for (const it of list) {
          const rec = {
            id: it.id || uid(), bookId,
            page: pickNum(it.page || it.pageNumber, 1),
            text: it.text || it.note || it.content || '',
            selectedText: it.selectedText || it.quote || it.highlight || '',
            createdAt: pickNum(it.createdAt, Date.now()),
            updatedAt: pickNum(it.updatedAt, Date.now())
          };
          if (!rec.text && !rec.selectedText) continue;
          await dbPut(store, rec, rec.id);
          counts[counter]++;
        }
      }
    };
    await importItems(notesRaw, 'notes', 'notes');
    await importItems(quotesRaw, 'quotes', 'quotes');

    // Reading log -> sessions (for streak/stats)
    const logItems = asArray(readLog);
    for (const it of logItems) {
      try {
        if (!it || typeof it !== 'object') continue;
        const date = it.date || it.day || (it.timestamp ? todayStr(new Date(it.timestamp)) : null);
        if (!date) continue;
        await dbPut('sessions', {
          id: uid(), bookId: it.bookId || null, date: String(date).slice(0, 10),
          pages: pickNum(it.pages || it.pagesRead, 0),
          minutes: pickNum(it.minutes || it.durationMin, 0),
          createdAt: pickNum(it.timestamp, Date.now())
        }, uid());
      } catch (e) { /* ignore */ }
    }
    // Streak from old keys
    const oldStreak = pickNum(lsJson('bib_streak'), 0);
    const oldLastRead = lsJson('bib_last_read_date');
    if (oldStreak > 0 || oldLastRead) {
      await settingsSet('legacyStreak', oldStreak);
      if (oldLastRead) await settingsSet('legacyLastRead', String(oldLastRead));
    }
    // Settings from old keys
    const oldGoal = pickNum(lsJson('bib_goal'), 0);
    if (oldGoal > 0) { settings.goal = oldGoal; await settingsSet('goal', oldGoal); }
    const oldTheme = lsJson('bib_theme');
    if (oldTheme === 'light' || oldTheme === 'dark') { settings.theme = oldTheme; await settingsSet('theme', oldTheme); }
    const oldView = lsJson('bib_view');
    if (oldView === 'grid' || oldView === 'list') { settings.view = oldView; await settingsSet('view', oldView); }
    const oldRemTime = lsJson('bib_reminder_time');
    if (typeof oldRemTime === 'string' && /^\d{2}:\d{2}$/.test(oldRemTime)) { settings.reminderTime = oldRemTime; await settingsSet('reminderTime', oldRemTime); }
    const oldRemOn = lsJson('bib_reminder_on');
    if (typeof oldRemOn === 'boolean') { settings.reminderOn = oldRemOn; await settingsSet('reminderOn', oldRemOn); }
    const oldZoom = pickNum(lsJson('bib_zoom'), 0);
    if (oldZoom > 0) await settingsSet('defaultZoom', clamp(oldZoom, 0.5, 3));
    if (lsJson('bib_last_backup')) await settingsSet('lastBackup', lsJson('bib_last_backup'));

    // Persist extra books + updated Drive books
    for (const b of extraBooks) { await dbPut('books', b, b.id); books.push(b); counts.books++; }
    for (const b of books) await dbPut('books', b, b.id);

    // Old IndexedDB "bib_pdfs" — copy local PDF Blobs read-only
    try {
      const oldBlobs = await readOldPdfBlobs();
      for (const { key, blob } of oldBlobs) {
        try {
          if (!blob || !(blob instanceof Blob) || blob.size === 0) continue;
          const buf = await blob.arrayBuffer();
          const hash = await sha256Hex(buf);
          let target = books.find((b) => b.hash === hash) || books.find((b) => b.id === key) ||
            books.find((b) => b.id === 'old_' + key) || null;
          if (!target) {
            // key may be a normalized title
            target = books.find((b) => norm(b.title) === norm(String(key)));
          }
          if (!target) continue; // cannot match safely — skip, never guess
          await dbPut('files', blob, target.id);
          if (!target.hash) { target.hash = hash; }
          target.hasFile = true;
          if (!target.numPages) { /* pages filled on first open */ }
          await dbPut('books', target, target.id);
          counts.files++;
        } catch (e) { /* per-file failure must not break migration */ }
      }
    } catch (e) { /* old DB absent or unreadable — fine */ }

    await settingsSet('migrated', true);
    return counts;
  } catch (err) {
    console.warn('Migração do app antigo falhou parcialmente:', err);
    try { await settingsSet('migrated', true); } catch (e) { /* ignore */ }
    return counts;
  }
}
function openOldDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('bib_pdfs');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('blocked'));
  });
}
async function readOldPdfBlobs() {
  const out = [];
  let db;
  try { db = await openOldDb(); } catch (e) { return out; }
  try {
    for (const storeName of Array.from(db.objectStoreNames)) {
      const items = await new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error);
      });
      const keys = await new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).getAllKeys();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error);
      });
      items.forEach((v, i) => {
        const blob = v instanceof Blob ? v : (v && v.blob instanceof Blob ? v.blob : (v && v.file instanceof Blob ? v.file : null));
        if (blob) out.push({ key: keys[i], blob });
      });
    }
  } finally { try { db.close(); } catch (e) { /* ignore */ } }
  return out;
}

/* Seed the 4 built-in Drive books (metadata only, no local file yet). */
async function seedDriveBooks() {
  const existing = await dbGetAll('books');
  books = existing || [];
  const have = new Set(books.map((b) => b.id));
  // Livros do Drive que o usuário removeu de propósito não voltam:
  // sem esta lista, apagar um deles era inútil — ele reaparecia
  // sozinho na próxima abertura.
  const removed = await settingsGet('removedDrive', []);
  for (const d of DRIVE_BOOKS) {
    if (have.has(d.id) || removed.includes(d.id)) continue;
    const b = {
      id: d.id, title: d.title, author: d.author, driveId: d.driveId,
      numPages: 0, currentPage: 0, status: 'quero-ler', favorite: false, rating: 0,
      addedAt: Date.now(), lastReadAt: 0, updatedAt: Date.now(),
      hash: null, fileSize: 0, hasFile: false, coverCustom: false, mode: 'pagina', crop: null, zoom: 1
    };
    await dbPut('books', b, b.id);
    books.push(b);
  }
}

/* ---------------- library ---------------- */
function filteredBooks() {
  let list = books.slice();
  if (ui.filter === 'favoritos') list = list.filter((b) => b.favorite);
  else if (ui.filter === 'sem-arquivo') list = list.filter((b) => !b.hasFile);
  else if (ui.filter !== 'todos') list = list.filter((b) => b.status === ui.filter);
  if (ui.query) {
    const q = norm(ui.query);
    list = list.filter((b) => norm(b.title).includes(q) || norm(b.author).includes(q));
  }
  const s = settings.sort;
  const by = {
    titulo: (a, b) => norm(a.title).localeCompare(norm(b.title), 'pt-BR'),
    autor: (a, b) => norm(a.author).localeCompare(norm(b.author), 'pt-BR') || norm(a.title).localeCompare(norm(b.title), 'pt-BR'),
    recentes: (a, b) => (b.addedAt || 0) - (a.addedAt || 0),
    'ultima-leitura': (a, b) => (b.lastReadAt || 0) - (a.lastReadAt || 0),
    progresso: (a, b) => progressOf(b) - progressOf(a),
    avaliacao: (a, b) => (b.rating || 0) - (a.rating || 0)
  };
  list.sort(by[s] || by.titulo);
  return list;
}

function coverImgHtml(book, cls) {
  return '<img class="' + (cls || '') + '" data-cover-for="' + esc(book.id) + '" alt="Capa de ' + esc(book.title) + '" loading="lazy">';
}

async function renderLibrary() {
  const list = filteredBooks();
  const grid = $('#grid');
  grid.classList.toggle('list-view', settings.view === 'list');
  $('#result-count').textContent = list.length + (list.length === 1 ? ' livro' : ' livros');
  const summary = $('#library-summary');
  if (summary) {
    const reading = books.filter((b) => b.status === 'lendo').length;
    const noFile = books.filter((b) => !b.hasFile).length;
    summary.textContent = books.length + (books.length === 1 ? ' livro' : ' livros') +
      ' · ' + reading + ' lendo' + (noFile ? ' · ' + noFile + ' sem arquivo' : '');
  }
  $('#empty-state').classList.toggle('hidden', list.length > 0);
  grid.innerHTML = list.map((b) => {
    const pct = pctOf(b);
    const fav = b.favorite ? '<span class="bc-fav" aria-label="Favorito">♥</span>' : '';
    const badge = !b.hasFile && b.driveId ? '<span class="bc-badge">Drive</span>' : (!b.hasFile ? '<span class="bc-badge">Sem arquivo</span>' : '');
    return '<article class="book-card" data-id="' + esc(b.id) + '" tabindex="0" role="button" aria-label="' + esc(b.title) + '">' +
      badge + fav + coverImgHtml(b) +
      '<div class="bc-info"><div class="bc-title">' + esc(b.title) + '</div>' +
      '<div class="bc-author">' + esc(b.author || 'Autor desconhecido') + '</div>' +
      '<div class="progress-track"><div class="progress-fill" style="width:' + pct + '%"></div></div>' +
      '<div class="bc-pct">' + (b.numPages ? 'Pág. ' + (b.currentPage || 0) + ' de ' + b.numPages + ' · ' + pct + '%' : 'Ainda não lido') + (b.rating ? ' · ★' + b.rating : '') + '</div></div>' +
      '</article>';
  }).join('');
  // covers (async, fill in as they resolve)
  for (const b of list) {
    coverUrl(b).then((url) => {
      $$('img[data-cover-for="' + CSS.escape(b.id) + '"]').forEach((img) => { img.src = url; });
    });
  }
  // Continuar lendo: most recently read, with progress (a migrated book
  // with a saved page but no read date still counts as in progress)
  const cont = books.filter((b) => ((b.lastReadAt || 0) > 0 || (b.currentPage || 0) > 0) && b.status !== 'lido').sort((a, b) => (b.lastReadAt || 0) - (a.lastReadAt || 0)).slice(0, 6);
  const sec = $('#continue-section');
  sec.classList.toggle('hidden', cont.length === 0);
  $('#continue-row').innerHTML = cont.map((b) =>
    '<button class="continue-card" data-id="' + esc(b.id) + '">' + coverImgHtml(b) +
    '<span class="cc-title">' + esc(b.title) + '</span>' +
    '<span class="cc-prog">Pág. ' + (b.currentPage || 0) + ' de ' + (b.numPages || '—') + ' · ' + pctOf(b) + '%</span></button>'
  ).join('');
  for (const b of cont) {
    coverUrl(b).then((url) => {
      $$('#continue-row img[data-cover-for="' + CSS.escape(b.id) + '"]').forEach((img) => { img.src = url; });
    });
  }
  renderStatsCard();
  checkReminderBanner();
}

async function computeStreak() {
  const sessions = await dbGetAll('sessions');
  const days = new Set(sessions.map((s) => s.date));
  const legacyLast = await settingsGet('legacyLastRead', null);
  const legacyStreak = await settingsGet('legacyStreak', 0);
  if (legacyLast) days.add(String(legacyLast).slice(0, 10));
  let streak = 0;
  const d = new Date();
  if (!days.has(todayStr(d))) d.setDate(d.getDate() - 1); // streak counts if read yesterday
  while (days.has(todayStr(d))) { streak++; d.setDate(d.getDate() - 1); }
  if (legacyStreak > 0 && legacyLast) {
    // Preserve the old streak when the last read was today/yesterday:
    // the old app only stored the count, not the individual days.
    const diff = Math.floor((new Date(todayStr()) - new Date(String(legacyLast).slice(0, 10))) / 86400000);
    if (diff <= 1 && legacyStreak > streak) streak = legacyStreak;
  }
  // longest streak
  const sorted = Array.from(days).sort();
  let longest = 0, run = 0, prev = null;
  for (const ds of sorted) {
    if (prev && (new Date(ds) - new Date(prev)) === 86400000) run++; else run = 1;
    longest = Math.max(longest, run);
    prev = ds;
  }
  return { streak, longest, days };
}

function weekStart(d) { const x = new Date(d); const day = (x.getDay() + 6) % 7; x.setDate(x.getDate() - day); x.setHours(0, 0, 0, 0); return x; }

async function renderStatsCard() {
  const sessions = await dbGetAll('sessions');
  const now = new Date();
  const ws = weekStart(now);
  const monthKey = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0');
  let weekPages = 0, monthPages = 0, totalPages = 0;
  for (const s of sessions) {
    totalPages += s.pages || 0;
    const sd = new Date(s.date + 'T12:00:00');
    if (sd >= ws) weekPages += s.pages || 0;
    if (String(s.date).slice(0, 7) === monthKey) monthPages += s.pages || 0;
  }
  const { streak } = await computeStreak();
  const finished = books.filter((b) => b.status === 'lido').length;
  const goal = settings.goal || 12;
  $('#stat-week').textContent = weekPages;
  $('#stat-streak').textContent = '🔥 ' + streak + (streak === 1 ? ' dia' : ' dias');
  $('#stat-goal').textContent = finished + '/' + goal;
  $('#goal-fill').style.width = clamp(finished / goal * 100, 0, 100) + '%';
  const year = now.getFullYear();
  const monthsLeft = 12 - now.getMonth();
  const missing = Math.max(0, goal - finished);
  const perMonth = monthsLeft > 0 ? Math.ceil(missing / monthsLeft) : missing;
  $('#goal-pace').textContent = missing === 0
    ? 'Meta do ano concluída! Parabéns!'
    : 'Faltam ' + missing + ' livro' + (missing === 1 ? '' : 's') + ' · cerca de ' + perMonth + ' por mês até o fim de ' + year + ' · ' + monthPages + ' pág. este mês';
}

async function checkReminderBanner() {
  const banner = $('#reminder-banner');
  if (!settings.reminderOn) { banner.classList.add('hidden'); return; }
  const sessions = await dbGetAll('sessions');
  const readToday = sessions.some((s) => s.date === todayStr());
  if (readToday) { banner.classList.add('hidden'); return; }
  const now = new Date();
  const [rh, rm] = (settings.reminderTime || '20:00').split(':').map(Number);
  const rem = new Date(now); rem.setHours(rh, rm, 0, 0);
  if (now < rem) { banner.classList.add('hidden'); return; }
  banner.innerHTML = '⏰ Hora de ler! Você ainda não leu hoje. <button id="btn-reminder-go">Ler agora</button>';
  banner.classList.remove('hidden');
  $('#btn-reminder-go').onclick = () => {
    const next = books.filter((b) => b.status === 'lendo').sort((a, b) => (b.lastReadAt || 0) - (a.lastReadAt || 0))[0] || books[0];
    if (next) openDetail(next.id);
  };
}

/* ---------------- detail ---------------- */
function showView(id) {
  $$('.view').forEach((v) => v.classList.add('hidden'));
  $(id).classList.remove('hidden');
  try { window.scrollTo(0, 0); } catch (e) { /* some embeds lack scrollTo */ }
}
function starsHtml(rating) {
  let h = '';
  for (let i = 1; i <= 5; i++) h += '<button data-star="' + i + '" class="' + (i <= rating ? 'on' : '') + '" aria-label="' + i + ' estrela' + (i > 1 ? 's' : '') + '">' + (i <= rating ? '★' : '☆') + '</button>';
  return h;
}
async function openDetail(id) {
  const b = bookById(id);
  if (!b) return;
  ui.detailId = id;
  ui.notesTab = 'notes';
  $('#detail-title-h').textContent = 'Detalhes';
  $('#detail-title').textContent = b.title;
  $('#detail-author').textContent = b.author || 'Autor desconhecido';
  $('#detail-status').textContent = statusLabel(b);
  $('#detail-stars').innerHTML = starsHtml(b.rating || 0);
  $('#btn-detail-fav').textContent = b.favorite ? '♥' : '♡';
  $('#btn-detail-fav').style.color = b.favorite ? 'var(--danger)' : '';
  const pct = pctOf(b);
  $('#detail-progress').textContent = b.numPages
    ? 'Pág. ' + (b.currentPage || 0) + ' de ' + b.numPages + ' · ' + pct + '%'
    : 'Arquivo ainda não aberto';
  $('#detail-progress-fill').style.width = pct + '%';
  $('#btn-continue').textContent = (b.currentPage || 0) > 0 ? 'Continuar lendo — pág. ' + b.currentPage : 'Começar a ler';
  $('#detail-meta').textContent = 'Adicionado em ' + fmtDate(b.addedAt) +
    ' · ' + (b.numPages ? b.numPages + ' páginas' : 'páginas desconhecidas') +
    ' · ' + (b.fileSize ? fmtSize(b.fileSize) : (b.driveId ? 'Arquivo no Google Drive' : 'Sem arquivo local')) +
    (b.lastReadAt ? ' · Última leitura ' + fmtDate(b.lastReadAt) : '');
  const img = $('#detail-cover');
  img.src = await coverUrl(b);
  img.alt = 'Capa de ' + b.title;
  await renderDetailNotes();
  showView('#view-detail');
}
async function renderDetailNotes() {
  const b = bookById(ui.detailId);
  if (!b) return;
  const list = $('#detail-notes-list');
  const notes = (await dbGetAll('notes')).filter((n) => n.bookId === b.id).sort((a, c) => a.page - c.page);
  const quotes = (await dbGetAll('quotes')).filter((n) => n.bookId === b.id).sort((a, c) => a.page - c.page);
  $('#btn-detail-notes').textContent = 'Notas (' + notes.length + ')';
  $('#btn-detail-quotes').textContent = 'Citações (' + quotes.length + ')';
  const items = ui.notesTab === 'quotes' ? quotes : notes;
  const kind = ui.notesTab === 'quotes' ? 'Citações' : 'Notas';
  if (!items.length) { list.innerHTML = '<p class="hint">Nenhuma ' + (ui.notesTab === 'quotes' ? 'citação' : 'nota') + ' ainda. No leitor, selecione um trecho ou use o menu ⋯.</p>'; return; }
  list.innerHTML = '<h3>' + kind + '</h3>' + items.map((n) =>
    '<div class="note-item" data-note-id="' + esc(n.id) + '">' +
    '<button class="ni-del" data-del="' + esc(n.id) + '" data-kind="' + ui.notesTab + '" aria-label="Excluir">Excluir</button>' +
    '<span class="ni-page">Pág. ' + n.page + '</span>' +
    (n.selectedText ? '<div class="ni-quote">“' + esc(n.selectedText) + '”</div>' : '') +
    '<div class="ni-text">' + esc(n.text || '') + '</div>' +
    '<button class="text-btn" data-jump="' + n.page + '">Ir para a página ' + n.page + ' →</button>' +
    '</div>'
  ).join('');
}

/* ---------------- note / quote sheet ---------------- */
let sheetCtx = null; // {kind, bookId, page, selectedText}
function openSheet(kind, bookId, page, selectedText) {
  sheetCtx = { kind, bookId, page, selectedText: selectedText || '' };
  $('#sheet-title').textContent = kind === 'quote' ? 'Nova citação' : 'Nova nota';
  $('#sheet-context').textContent = (bookById(bookId)?.title || '') + ' · Pág. ' + page;
  $('#sheet-selected').value = selectedText || '';
  $('#sheet-selected-wrap').classList.toggle('hidden', !selectedText);
  $('#sheet-text').value = '';
  $('#sheet').classList.remove('hidden');
  setTimeout(() => $('#sheet-text').focus(), 50);
}
function closeSheet() { $('#sheet').classList.add('hidden'); sheetCtx = null; }
async function saveSheet() {
  if (!sheetCtx) return;
  const text = $('#sheet-text').value.trim();
  const sel = $('#sheet-selected').value.trim();
  if (!text && !sel) { toast('Escreva algo antes de salvar.'); return; }
  const rec = { id: uid(), bookId: sheetCtx.bookId, page: sheetCtx.page, text, selectedText: sel, createdAt: Date.now(), updatedAt: Date.now() };
  await dbPut(sheetCtx.kind === 'quote' ? 'quotes' : 'notes', rec, rec.id);
  closeSheet();
  toast(sheetCtx.kind === 'quote' ? 'Citação salva.' : 'Nota salva.');
  if (ui.detailId) renderDetailNotes();
}
async function exportNotesMd(bookId) {
  const b = bookById(bookId);
  if (!b) return;
  const notes = (await dbGetAll('notes')).filter((n) => n.bookId === bookId).sort((a, c) => a.page - c.page);
  const quotes = (await dbGetAll('quotes')).filter((n) => n.bookId === bookId).sort((a, c) => a.page - c.page);
  let md = '# ' + b.title + '\n\n' + (b.author ? 'Autor: ' + b.author + '\n\n' : '');
  md += '## Notas\n\n';
  md += notes.length ? notes.map((n) => '- **Pág. ' + n.page + ':** ' + (n.selectedText ? '“' + n.selectedText + '” — ' : '') + n.text).join('\n') + '\n\n' : '_Nenhuma nota._\n\n';
  md += '## Citações\n\n';
  md += quotes.length ? quotes.map((n) => '- **Pág. ' + n.page + ':** “' + (n.selectedText || n.text) + '”' + (n.text && n.selectedText ? ' — ' + n.text : '')).join('\n') + '\n\n' : '_Nenhuma citação._\n';
  downloadText(md, 'notas-' + slug(b.title) + '.md', 'text/markdown');
  toast('Notas exportadas em Markdown.');
}
function slug(s) { return norm(s).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'livro'; }
function downloadText(content, filename, mime) {
  const blob = new Blob([content], { type: mime || 'text/plain;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
}

/* ---------------- pdf.js (lazy, vendored, pinned version) ---------------- */
let pdfjsLib = null;
async function loadPdfJs() {
  if (pdfjsLib) return pdfjsLib;
  pdfjsLib = await import('./vendor/pdf.min.mjs');
  pdfjsLib.GlobalWorkerOptions.workerSrc = './vendor/pdf.worker.min.mjs';
  return pdfjsLib;
}
async function openPdfDoc(data) {
  const lib = await loadPdfJs();
  const task = lib.getDocument({ data, cMapUrl: './vendor/cmaps/', cMapPacked: true, standardFontDataUrl: './vendor/standard_fonts/' });
  return task.promise;
}
async function fileToPdfInfo(fileOrBlob) {
  const buf = await fileOrBlob.arrayBuffer();
  const doc = await openPdfDoc(new Uint8Array(buf));
  let title = '', author = '';
  try {
    const meta = await doc.getMetadata();
    title = (meta && meta.info && meta.info.Title) || '';
    author = (meta && meta.info && meta.info.Author) || '';
  } catch (e) { /* ignore */ }
  const numPages = doc.numPages;
  return { buf, doc, title, author, numPages };
}
async function makeThumbnail(doc) {
  try {
    const page = await doc.getPage(1);
    const vp = page.getViewport({ scale: 1 });
    const scale = 200 / vp.width;
    const v2 = page.getViewport({ scale });
    const c = document.createElement('canvas');
    c.width = Math.round(v2.width); c.height = Math.round(v2.height);
    const ctx = c.getContext('2d');
    await page.render({ canvasContext: ctx, viewport: v2 }).promise;
    // Blank page check: almost all pixels white -> no usable cover
    const img = ctx.getImageData(0, 0, c.width, c.height).data;
    let nonWhite = 0, step = 4 * 37;
    for (let i = 0; i < img.length; i += step) {
      if (img[i] < 245 || img[i + 1] < 245 || img[i + 2] < 245) nonWhite++;
    }
    if (nonWhite < 5) return null;
    return await new Promise((res) => c.toBlob((b) => res(b), 'image/webp', 0.7));
  } catch (e) { return null; }
}

/* ---------------- add books ---------------- */
async function importFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;
  const prog = $('#import-progress');
  let added = 0, skipped = 0, relinked = 0;
  for (const file of files) {
    const row = document.createElement('div');
    row.className = 'ip-row';
    row.textContent = '⏳ ' + file.name + '…';
    prog.appendChild(row);
    try {
      if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') throw new Error('Não é um PDF.');
      if (file.size > MAX_IMPORT_MB * 1048576) {
        const ok = await confirmDlg('O arquivo "' + file.name + '" tem ' + fmtSize(file.size) + ' (acima de ' + MAX_IMPORT_MB + ' MB). Importar mesmo assim? Pode ficar lento no celular.');
        if (!ok) { row.textContent = '⊘ ' + file.name + ' — cancelado por você.'; skipped++; continue; }
      }
      const res = await importOnePdf(file, file.name.replace(/\.pdf$/i, ''));
      if (res === 'relinked') { row.textContent = '✓ ' + file.name + ' — arquivo anexado ao livro.'; relinked++; }
      else if (res === 'dup') { row.textContent = '⧉ ' + file.name + ' — já estava na biblioteca.'; skipped++; }
      else { row.textContent = '✓ ' + file.name + ' — adicionado.'; added++; }
    } catch (err) {
      console.warn('Falha ao importar', file.name, err);
      row.textContent = '✕ ' + file.name + ' — ' + (err && err.message ? err.message : 'não foi possível ler este PDF.');
      skipped++;
    }
  }
  await renderLibrary();
  if (added > 0 || relinked > 0) {
    const parts = [];
    if (added > 0) parts.push(added + (added === 1 ? ' livro adicionado.' : ' livros adicionados.'));
    if (relinked > 0) parts.push(relinked + (relinked === 1 ? ' arquivo anexado.' : ' arquivos anexados.'));
    toast(parts.join(' '));
    try { await navigator.storage.persist(); } catch (e) { /* ignore */ }
  } else if (skipped > 0) toast('Nenhum livro novo foi adicionado.');
}
/* confirmDlg: promise-based confirm dialog — uses the sheet, never a blocking popup. */
let confirmResolve = null;
function confirmDlg(message) {
  return new Promise((resolve) => {
    confirmResolve = resolve;
    $('#sheet-title').textContent = 'Confirmar';
    $('#sheet-context').textContent = message;
    $('#sheet-selected-wrap').classList.add('hidden');
    const ta = $('#sheet-text');
    ta.value = ''; ta.placeholder = ''; ta.rows = 1; ta.readOnly = true;
    ta.style.display = 'none';
    $('#btn-sheet-save').textContent = 'Sim, importar';
    $('#sheet').classList.remove('hidden');
    const cancel = $('#btn-sheet-cancel');
    cancel.onclick = () => { cleanup(); resolve(false); };
    $('#btn-sheet-save').onclick = () => { cleanup(); resolve(true); };
    function cleanup() {
      $('#sheet').classList.add('hidden');
      ta.style.display = ''; ta.readOnly = false; ta.rows = 4; ta.placeholder = 'Escreva aqui…';
      $('#btn-sheet-save').textContent = 'Salvar';
      cancel.onclick = closeSheet;
      $('#btn-sheet-save').onclick = saveSheet;
      confirmResolve = null;
    }
  });
}
async function importOnePdf(fileOrBlob, fallbackTitle) {
  const buf = await fileOrBlob.arrayBuffer();
  const hash = await sha256Hex(buf);
  const id = 'sha_' + hash;
  const existing = bookById(id) || books.find((b) => b.hash === hash);
  if (existing) {
    // O livro veio de um backup sem o arquivo ("Sem arquivo"): anexa o PDF
    // ao livro que já existe, mantendo progresso, notas e status.
    await dbPut('files', new Blob([buf], { type: 'application/pdf' }), existing.id);
    existing.hasFile = true;
    existing.fileSize = buf.byteLength;
    if (!existing.hash) existing.hash = hash;
    await dbPut('books', existing, existing.id);
    // Gera a capa real (miniatura da primeira página); sem ela o livro
    // fica só com a capa colorida gerada pelo título.
    try {
      const info = await fileToPdfInfo(new Blob([buf], { type: 'application/pdf' }));
      let thumb = null;
      try { thumb = await makeThumbnail(info.doc); await info.doc.destroy(); } catch (e) { /* ignore */ }
      if (thumb && !existing.coverCustom) { await dbPut('covers', thumb, existing.id); invalidateCover(existing.id); }
    } catch (e) { /* capa continua a gerada — não quebra a importação */ }
    return 'relinked';
  }
  const { doc, title, author, numPages } = await fileToPdfInfo(new Blob([buf], { type: 'application/pdf' }));
  let thumb = await makeThumbnail(doc);
  try { await doc.destroy(); } catch (e) { /* ignore */ }
  const book = {
    id, title: title || fallbackTitle || 'Sem título', author: author || '',
    numPages, currentPage: 0, status: 'quero-ler', favorite: false, rating: 0,
    addedAt: Date.now(), lastReadAt: 0, updatedAt: Date.now(),
    hash, fileSize: buf.byteLength, hasFile: true, coverCustom: false, mode: 'pagina', crop: null, zoom: 1, driveId: null
  };
  await idbTx(['books', 'files', 'covers'], (tx) => {
    tx.objectStore('books').put(book, book.id);
    tx.objectStore('files').put(new Blob([buf], { type: 'application/pdf' }), book.id);
    if (thumb) tx.objectStore('covers').put(thumb, book.id);
  });
  books.push(book);
  return 'added';
}

/* ---------------- Google Drive built-in books ---------------- */
/* Tries, in order, each with the user's logged-in Google session
   (withCredentials:true equivalent in fetch is credentials:'include'):
   (a) drive.usercontent.google.com download, (b) drive.google.com uc,
   (c) anonymous uc. If all fail, the caller falls back to the Drive preview. */
async function fetchDrivePdf(driveId) {
  const urls = [
    'https://drive.usercontent.google.com/download?id=' + encodeURIComponent(driveId) + '&export=download',
    'https://drive.google.com/uc?export=download&id=' + encodeURIComponent(driveId),
    'https://drive.google.com/uc?export=download&id=' + encodeURIComponent(driveId)
  ];
  let lastErr = null;
  for (let i = 0; i < urls.length; i++) {
    try {
      const opts = i < 2 ? { credentials: 'include' } : {};
      const resp = await fetch(urls[i], opts);
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      const blob = await resp.blob();
      if (!blob || blob.size < 1024) throw new Error('Resposta vazia');
      if ((blob.type || '').includes('text/html')) throw new Error('O Drive devolveu uma página, não o PDF');
      return blob;
    } catch (err) { lastErr = err; }
  }
  throw lastErr || new Error('Não foi possível baixar do Drive');
}
async function ensureDriveFile(book) {
  const blob = await fetchDrivePdf(book.driveId);
  const buf = await blob.arrayBuffer();
  const hash = await sha256Hex(buf);
  const info = await fileToPdfInfo(new Blob([buf], { type: 'application/pdf' }));
  let thumb = null;
  try { thumb = await makeThumbnail(info.doc); await info.doc.destroy(); } catch (e) { /* ignore */ }
  book.hash = hash;
  book.fileSize = buf.byteLength;
  book.numPages = info.numPages || book.numPages;
  if (info.title) book.title = info.title;
  if (info.author) book.author = info.author;
  book.hasFile = true;
  await idbTx(['books', 'files', 'covers'], (tx) => {
    tx.objectStore('books').put(book, book.id);
    tx.objectStore('files').put(new Blob([buf], { type: 'application/pdf' }), book.id);
    if (thumb && !book.coverCustom) tx.objectStore('covers').put(thumb, book.id);
  });
  invalidateCover(book.id);
  return blob;
}
function drivePreviewUrl(driveId) {
  return 'https://drive.google.com/file/d/' + encodeURIComponent(driveId) + '/preview';
}

/* ---------------- reader ---------------- */
const reader = {
  book: null, doc: null, numPages: 0, currentPage: 1, half: 0, mode: 'pagina',
  zoom: 1, scale: 1, crop: null, dpr: 1,
  io: null, renderTasks: new Map(), textLayerDone: new Set(),
  sessionStart: null, sessionPages: new Set(), chromeTimer: null,
  scrollEl: null, pagesEl: null, driveFallback: false,
  immersive: false, textFontSize: 19, flipDir: 1,
  zoomGen: 0, zoomRenderTimer: null, zoomSaveTimer: null, halfTask: null
};
const savePosition = debounce(async () => {
  if (!reader.book) return;
  const b = reader.book;
  const scrollOffset = reader.mode === 'pagina' && reader.scrollEl ? reader.scrollEl.scrollTop : 0;
  b.currentPage = reader.currentPage;
  b.half = reader.half;
  b.scrollOffset = scrollOffset;
  b.lastReadAt = Date.now();
  if (b.status === 'quero-ler') b.status = 'lendo';
  if (b.numPages && b.currentPage >= b.numPages) b.status = 'lido';
  await saveBook(b);
  renderStatsCard();
}, 500);

async function recordSession() {
  if (!reader.book || !reader.sessionStart) return;
  const mins = Math.max(0, Math.round((Date.now() - reader.sessionStart) / 60000));
  const pages = reader.sessionPages.size;
  if (mins < 1 && pages < 1) { reader.sessionStart = Date.now(); reader.sessionPages.clear(); return; }
  const rec = { id: uid(), bookId: reader.book.id, date: todayStr(), pages, minutes: mins, createdAt: Date.now() };
  try { await dbPut('sessions', rec, rec.id); } catch (e) { /* ignore */ }
  reader.sessionStart = Date.now();
  reader.sessionPages.clear();
}
async function closeReader(save) {
  if (save !== false) { await recordSession(); await savePositionNow(); }
  if (reader.io) { reader.io.disconnect(); reader.io = null; }
  for (const t of reader.renderTasks.values()) { try { t.cancel(); } catch (e) { /* ignore */ } }
  reader.renderTasks.clear();
  if (reader.doc) { try { await reader.doc.destroy(); } catch (e) { /* ignore */ } reader.doc = null; }
  reader.book = null;
  clearTimeout(reader.chromeTimer);
  reader.immersive = false;
  $('#view-reader').classList.remove('immersive');
  document.removeEventListener('selectionchange', onSelectionChange);
  showView('#view-library');
  await renderLibrary();
}
async function savePositionNow() {
  if (!reader.book) return;
  const b = reader.book;
  b.currentPage = reader.currentPage;
  b.half = reader.half;
  b.lastReadAt = Date.now();
  if (b.status === 'quero-ler') b.status = 'lendo';
  if (b.numPages && b.currentPage >= b.numPages) b.status = 'lido';
  await saveBook(b);
}

async function openReader(bookId) {
  const b = bookById(bookId);
  if (!b) return;
  showView('#view-reader');
  $('#reader-title').textContent = b.title;
  $('#pages').innerHTML = '<div class="reader-loading">Abrindo o livro…</div>';
  $('#text-mode').classList.add('hidden');
  $('#pages').classList.remove('hidden');
  $('#half-indicator').classList.add('hidden');
  $('#text-banner').classList.add('hidden');
  reader.book = b;
  reader.mode = b.mode || 'pagina';
  reader.zoom = clamp(Math.round((Number(b.zoom) || Number(settings.defaultZoom) || 1) * 20) * 5, 50, 300) / 100; // zoom salvo por livro, sempre na faixa 50–300%
  reader.zoomGen++;
  $('#zoom-panel').classList.add('hidden');
  $('#btn-zoom-toggle').classList.remove('active');
  $('#btn-zoom-toggle').setAttribute('aria-expanded', 'false');
  reader.half = b.half || 0;
  reader._pageSize = null; // tamanho da página é por livro, nunca reaproveitar
  reader.textFontSize = clamp(b.textFontSize || settings.textFontSize || 19, 14, 30);
  updateFontLabel();
  reader.currentPage = clamp(b.currentPage || 1, 1, Math.max(1, b.numPages || 1));
  reader.dpr = Math.min(2, window.devicePixelRatio || 1);
  reader.sessionStart = Date.now();
  reader.sessionPages.clear();
  reader.driveFallback = false;
  updateModeButtons();
  updateZoomLabel();
  document.addEventListener('selectionchange', onSelectionChange);
  try {
    let blob = await dbGet('files', b.id);
    if (!blob && b.driveId) {
      $('#pages').innerHTML = '<div class="reader-loading">Baixando do Google Drive…</div>';
      try {
        blob = await ensureDriveFile(b);
        toast('Livro baixado do Drive — agora abre direto no app.');
      } catch (err) {
        showDriveFallback(b);
        return;
      }
    }
    if (!blob) { toast('Este livro ainda não tem arquivo. Adicione o PDF para ler no app.'); showView('#view-detail'); return; }
    const buf = await blob.arrayBuffer();
    reader.doc = await openPdfDoc(new Uint8Array(buf));
    reader.numPages = reader.doc.numPages;
    if (!b.numPages || b.numPages !== reader.numPages) { b.numPages = reader.numPages; await saveBook(b); }
    reader.currentPage = clamp(reader.currentPage, 1, reader.numPages);
    // Table of contents
    try {
      const outline = await reader.doc.getOutline();
      renderToc(outline || []);
    } catch (e) { renderToc([]); }
    // Margin crop: sample text-layer boxes on a few pages (once per book)
    if (!b.crop) {
      b.crop = await sampleCrop(reader.doc);
      await saveBook(b);
    }
    reader.crop = b.crop;
    buildReaderDom();
    applyMode();
    resetChromeTimer();
  } catch (err) {
    console.warn('Falha ao abrir livro', err);
    $('#pages').innerHTML = '<div class="reader-loading">Não foi possível abrir este PDF.<br>Tente importar o arquivo novamente.</div>';
  }
}
function showDriveFallback(b) {
  reader.driveFallback = true;
  const pages = $('#pages');
  pages.innerHTML = '<div class="drive-fallback">' +
    '<p><b>Não consegui baixar este livro do Google Drive.</b></p>' +
    '<p class="hint">O arquivo não está compartilhado publicamente, então o leitor do app não consegue abri-lo. Abaixo você pode ler na prévia do Drive — mas nela não há modo Meia página nem notas.</p>' +
    '<p class="hint">Para corrigir de vez: no Google Drive, toque em ⋮ no arquivo → <b>Compartilhar</b> → <b>Qualquer pessoa com o link pode visualizar</b>.</p>' +
    '<iframe src="' + drivePreviewUrl(b.driveId) + '" title="Prévia do Google Drive" allow="autoplay"></iframe></div>';
  toast('O arquivo não está público no Drive — abrindo a prévia do Drive.');
  $('#reader-bottombar').classList.add('hidden');
}
function renderToc(outline) {
  const list = $('#toc-list');
  if (!outline || !outline.length) {
    list.innerHTML = '<p class="hint">Este livro não tem sumário.</p>';
    $('#btn-toc').style.opacity = '.4';
    return;
  }
  $('#btn-toc').style.opacity = '';
  const walk = (items, depth) => items.map((it) => {
    const dest = it.dest;
    return '<button data-toc="' + esc(JSON.stringify(dest || null)) + '" style="padding-left:' + (6 + depth * 14) + 'px">' + esc(it.title || 'Sem título') + '</button>' +
      (it.items && it.items.length ? walk(it.items, depth + 1).join('') : '');
  }).join('');
  list.innerHTML = walk(outline, 0);
  $$('#toc-list button').forEach((btn) => {
    btn.onclick = async () => {
      $('#toc-panel').classList.add('hidden');
      try {
        const dest = JSON.parse(btn.dataset.toc);
        if (dest && reader.doc) {
          const idx = await reader.doc.getPageIndex(dest[0]);
          goToPage(idx + 1);
        }
      } catch (e) { /* ignore */ }
    };
  });
}

/* Sample text-layer bounding boxes on a few pages to estimate margins.
   Uses the 2nd smallest margin found per side (never the average): one odd
   page doesn't shrink the crop, but a page with genuinely wider text is
   never cut. Page 1 (often cover/title) is skipped. Caps are conservative. */
async function sampleCrop(doc) {
  try {
    const n = doc.numPages;
    const pages = [2, Math.floor(n * 0.25), Math.floor(n * 0.5), Math.floor(n * 0.75), n]
      .filter((p, i, a) => p >= 2 && p <= n && a.indexOf(p) === i);
    const L = [], R = [], T = [], B = [];
    for (const p of pages) {
      const page = await doc.getPage(p);
      const tc = await page.getTextContent();
      if (!tc.items.length) continue;
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (const it of tc.items) {
        if (!it.transform || !it.width) continue;
        const x = it.transform[4], y = it.transform[5];
        minX = Math.min(minX, x); maxX = Math.max(maxX, x + it.width);
        minY = Math.min(minY, y); maxY = Math.max(maxY, y + (it.height || 12));
      }
      if (!isFinite(minX)) continue;
      const vp = page.getViewport({ scale: 1 });
      L.push(minX / vp.width); R.push((vp.width - maxX) / vp.width);
      B.push(minY / vp.height); T.push((vp.height - maxY) / vp.height);
    }
    if (!L.length) return null;
    const pick = (arr) => { const s = arr.slice().sort((a, b) => a - b); return s.length >= 2 ? s[1] : s[0]; };
    const crop = {
      left: clamp(pick(L) - 0.01, 0, 0.18),
      right: clamp(pick(R) - 0.01, 0, 0.18),
      top: clamp(pick(T) - 0.01, 0, 0.12),
      bottom: clamp(pick(B) - 0.01, 0, 0.12)
    };
    if (crop.left + crop.right > 0.30 || crop.top + crop.bottom > 0.20) return null;
    return crop;
  } catch (e) { return null; }
}

/* Effective crop, clamped at render time: even a book whose stored crop
   was sampled too aggressively can never lose text at the edges. */
function effectiveCrop() {
  if (!reader.crop) return null;
  const c = reader.crop;
  const crop = {
    left: clamp(c.left || 0, 0, 0.18),
    right: clamp(c.right || 0, 0, 0.18),
    top: clamp(c.top || 0, 0, 0.12),
    bottom: clamp(c.bottom || 0, 0, 0.12)
  };
  if (crop.left + crop.right > 0.30) { const k = 0.30 / (crop.left + crop.right); crop.left *= k; crop.right *= k; }
  if (crop.top + crop.bottom > 0.20) { const k = 0.20 / (crop.top + crop.bottom); crop.top *= k; crop.bottom *= k; }
  return crop;
}
/* Viewport for an already-fetched page, cropped to the text block.
   Returns the viewport plus the cropped pixel size (cw/ch). */
function croppedViewport(page, scale) {
  const crop = effectiveCrop();
  if (!crop) return { page, viewport: page.getViewport({ scale }) };
  const vp0 = page.getViewport({ scale });
  const cw = vp0.width * (1 - crop.left - crop.right);
  const ch = vp0.height * (1 - crop.top - crop.bottom);
  const viewport = page.getViewport({
    scale,
    offsetX: -vp0.width * crop.left,
    offsetY: -vp0.height * crop.top
  });
  return { page, viewport, cw, ch };
}

function baseScale(pageWidth) {
  const containerW = Math.min(480, window.innerWidth);
  const w = pageWidth || (reader._pageSize || { width: 595 }).width;
  const crop = effectiveCrop();
  const cropW = crop ? (1 - crop.left - crop.right) : 1;
  return (containerW / (w * cropW)) * reader.zoom;
}
/* Largura visual da página: 100% = cabendo na tela (fit); acima disso a
   página cresce e o leitor rola para o lado. */
function applyZoomLayout() {
  const w = Math.round(Math.min(480, window.innerWidth) * reader.zoom);
  $$('.page-wrap', reader.pagesEl || document).forEach((wrap) => {
    if (reader.mode === 'pagina') { wrap.style.width = w + 'px'; wrap.style.maxWidth = 'none'; }
  });
}
function buildReaderDom() {
  const pagesEl = $('#pages');
  pagesEl.innerHTML = '';
  reader.pagesEl = pagesEl;
  reader.scrollEl = $('#reader-scroll');
  for (let i = 1; i <= reader.numPages; i++) {
    const wrap = document.createElement('div');
    wrap.className = 'page-wrap';
    wrap.dataset.page = i;
    wrap.innerHTML = '<canvas></canvas><div class="page-num">Pág. ' + i + ' de ' + reader.numPages + '</div>';
    pagesEl.appendChild(wrap);
  }
  if (reader.io) reader.io.disconnect();
  reader.io = new IntersectionObserver((entries) => {
    // A página "atual" é a mais visível na tela (maior área visível,
    // desempate pela mais próxima do topo): é ela que o rótulo de baixo
    // e o rótulo do meio da página mostram — sempre o mesmo número.
    let best = 0, bestKey = -Infinity;
    const rootTop = reader.scrollEl ? reader.scrollEl.getBoundingClientRect().top : 0;
    for (const en of entries) {
      const p = Number(en.target.dataset.page);
      if (en.isIntersecting) {
        const key = en.intersectionRatio * 1000 - Math.abs(en.boundingClientRect.top - rootTop) / 1000;
        if (key > bestKey) { bestKey = key; best = p; }
        renderPage(p);
        renderPage(p + 1); renderPage(p - 1);
      } else {
        freePage(p);
      }
    }
    if (best) setCurrentPage(best, true);
  }, { root: reader.scrollEl, rootMargin: '600px 0px' });
  $$('.page-wrap', pagesEl).forEach((w) => reader.io.observe(w));
  applyZoomLayout();
  $('#page-slider').max = reader.numPages;
  $('#page-slider').value = reader.currentPage;
  updatePageLabel();
}
async function renderPage(p, force) {
  if (!reader.doc || p < 1 || p > reader.numPages) return;
  if (reader.mode !== 'pagina') return;
  const wrap = $('.page-wrap[data-page="' + p + '"]', reader.pagesEl);
  if (!wrap) return;
  if (!force && wrap.dataset.rendered === '1' && Number(wrap.dataset.zoom) === reader.zoom) return;
  const gen = reader.zoomGen, zoomAtStart = reader.zoom;
  wrap.dataset.rendered = '1';
  const canvas = $('canvas', wrap);
  const prev = reader.renderTasks.get(p);
  if (prev) { try { prev.cancel(); } catch (e) { /* ignore */ } }
  try {
    // Fit-to-width por página: a escala é calculada da largura DESTA página,
    // então livros com páginas de tamanhos diferentes nunca passam da tela.
    const page = await reader.doc.getPage(p);
    if (gen !== reader.zoomGen) { wrap.dataset.rendered = ''; return; } // zoom mudou no meio: descarta
    const vp1 = page.getViewport({ scale: 1 });
    const scale = baseScale(vp1.width) * reader.dpr;
    const { viewport, cw, ch } = croppedViewport(page, scale);
    canvas.width = Math.round(cw || viewport.width);
    canvas.height = Math.round(ch || viewport.height);
    const ctx = canvas.getContext('2d');
    const task = page.render({ canvasContext: ctx, viewport });
    reader.renderTasks.set(p, task);
    await task.promise;
    reader.renderTasks.delete(p);
    if (gen !== reader.zoomGen) { // render velho terminou depois do novo: não marca como pronto
      wrap.dataset.rendered = '';
      if (Math.abs(p - reader.currentPage) <= 1) renderPage(p, true);
      return;
    }
    wrap.dataset.zoom = zoomAtStart;
    maybeRenderTextLayer(wrap, page, viewport, scale);
  } catch (err) {
    reader.renderTasks.delete(p);
    wrap.dataset.rendered = '';
    if (err && err.name === 'RenderingCancelledException' && gen !== reader.zoomGen && Math.abs(p - reader.currentPage) <= 1) {
      renderPage(p, true); // foi cancelado por um zoom novo: redesenha já no zoom certo
    }
  }
}
function freePage(p) {
  const wrap = reader.pagesEl && $('.page-wrap[data-page="' + p + '"]', reader.pagesEl);
  if (!wrap) return;
  if (Math.abs(p - reader.currentPage) <= 2) return; // keep ~3-page window
  const task = reader.renderTasks.get(p);
  if (task) { try { task.cancel(); } catch (e) { /* ignore */ } reader.renderTasks.delete(p); }
  const canvas = $('canvas', wrap);
  if (canvas && wrap.dataset.rendered === '1') {
    canvas.width = 0; canvas.height = 0;
    wrap.dataset.rendered = '';
  }
  const tl = $('.textLayer', wrap);
  if (tl) tl.remove();
}
async function maybeRenderTextLayer(wrap, page, viewport, scale) {
  try {
    if (reader.textLayerDone.has(Number(wrap.dataset.page))) return;
    if (!pdfjsLib.renderTextLayer) return;
    const div = document.createElement('div');
    div.className = 'textLayer';
    div.style.cssText = 'position:absolute;inset:0;overflow:hidden;line-height:1;text-align:initial;';
    wrap.style.position = 'relative';
    wrap.appendChild(div);
    const textContent = await page.getTextContent();
    const task = pdfjsLib.renderTextLayer({
      textContentSource: textContent, container: div, viewport
    });
    await task.promise;
    reader.textLayerDone.add(Number(wrap.dataset.page));
  } catch (e) { /* text layer is best-effort; selection still works in Texto mode */ }
}

/* ---- modes ---- */
function updateModeButtons() {
  $$('#reader-menu .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.mode === reader.mode));
}
function updateZoomLabel() {
  const pct = Math.round(reader.zoom * 100);
  $('#zoom-label').textContent = pct + '%';
  $('#zoom-panel-value').textContent = pct + '%';
  const slider = $('#zoom-slider');
  if (slider && Number(slider.value) !== pct) slider.value = pct;
}
function applyMode() {
  updateModeButtons();
  $('#text-mode').classList.add('hidden');
  $('#pages').classList.remove('hidden');
  $('#half-indicator').classList.add('hidden');
  if (reader.mode === 'texto') { renderTextPage(reader.currentPage); return; }
  if (reader.mode === 'meia') { renderHalfPage(); return; }
  // pagina: continuous scroll
  buildReaderDom();
  setTimeout(() => scrollToPage(reader.currentPage, false), 60);
}
async function setMode(mode) {
  reader.mode = mode;
  if (reader.book) { reader.book.mode = mode; await saveBook(reader.book); }
  applyMode();
}
async function renderTextPage(p) {
  const tm = $('#text-mode');
  $('#pages').classList.add('hidden');
  tm.classList.remove('hidden');
  applyTextFontSize();
  tm.innerHTML = '<p class="hint">Carregando texto…</p>';
  updatePageLabel();
  try {
    const page = await reader.doc.getPage(p);
    const tc = await page.getTextContent();
    const items = tc.items || [];
    if (!items.length) {
      $('#text-banner').classList.remove('hidden');
      tm.innerHTML = '<p class="hint">Esta página é uma imagem — volte ao modo Página.</p>';
      return;
    }
    $('#text-banner').classList.add('hidden');
    // group items into lines by y, then paragraphs by gaps
    const lines = [];
    for (const it of items) {
      if (!it.str || !it.str.trim()) continue;
      const y = Math.round(it.transform[5]);
      const last = lines[lines.length - 1];
      if (last && Math.abs(last.y - y) < 4) last.parts.push({ x: it.transform[4], s: it.str });
      else lines.push({ y, parts: [{ x: it.transform[4], s: it.str }] });
    }
    lines.sort((a, b) => b.y - a.y);
    let html = '', para = [];
    let prevY = null;
    for (const ln of lines) {
      ln.parts.sort((a, b) => a.x - b.x);
      const text = ln.parts.map((x) => x.s).join(' ');
      if (prevY !== null && prevY - ln.y > 22 && para.length) { html += '<p>' + esc(para.join(' ')) + '</p>'; para = []; }
      para.push(text);
      prevY = ln.y;
    }
    if (para.length) html += '<p>' + esc(para.join(' ')) + '</p>';
    tm.innerHTML = html || '<p class="hint">Sem texto extraível nesta página.</p>';
    tm.scrollTop = 0;
    flipPageEl(tm, reader.flipDir || 1);
  } catch (e) {
    tm.innerHTML = '<p class="hint">Não foi possível extrair o texto desta página.</p>';
  }
}
async function renderHalfPage() {
  const gen = reader.zoomGen, pageAtStart = reader.currentPage, halfAtStart = reader.half;
  if (reader.halfTask) { try { reader.halfTask.cancel(); } catch (e) { /* ignore */ } reader.halfTask = null; }
  const pagesEl = $('#pages');
  pagesEl.innerHTML = '';
  $('#half-indicator').classList.remove('hidden');
  $('#half-indicator').textContent = (reader.half + 1) + '/2';
  const wrap = document.createElement('div');
  wrap.className = 'page-wrap';
  wrap.style.overflow = 'hidden';
  wrap.style.width = '100%';
  wrap.innerHTML = '<canvas style="width:100%"></canvas><div class="page-num">Pág. ' + reader.currentPage + ' de ' + reader.numPages + ' · metade ' + (reader.half + 1) + ' de 2</div>';
  pagesEl.appendChild(wrap);
  updatePageLabel();
  try {
    const containerW = Math.min(480, window.innerWidth);
    const page = await reader.doc.getPage(reader.currentPage);
    const vp1 = page.getViewport({ scale: 1 });
    const scale = (containerW / vp1.width) * reader.zoom * reader.dpr;
    const viewport = page.getViewport({ scale });
    const canvas = $('canvas', wrap);
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);
    const ctx = canvas.getContext('2d');
    const task = page.render({ canvasContext: ctx, viewport });
    reader.halfTask = task;
    await task.promise;
    if (reader.halfTask === task) reader.halfTask = null;
    if (gen !== reader.zoomGen || pageAtStart !== reader.currentPage || halfAtStart !== reader.half) return; // zoom/página mudou no meio
    canvas.style.display = 'block';
    // Fit-to-width: a página nunca passa da largura da tela. Com zoom, a
    // página cresce e o usuário desliza para o lado dentro do quadro.
    canvas.style.width = (100 * reader.zoom) + '%';
    canvas.style.height = 'auto';
    wrap.style.overflowX = reader.zoom > 1 ? 'auto' : 'hidden';
    // Size the window to exactly one half (+10% overlap) once laid out.
    requestAnimationFrame(() => {
      const fullH = canvas.getBoundingClientRect().height;
      if (!fullH) return;
      const halfH = fullH / 2;
      const overlap = halfH * 0.10;
      wrap.style.height = (halfH + overlap) + 'px';
      canvas.style.marginTop = reader.half === 0 ? '0px' : (-(halfH - overlap)) + 'px';
    });
    flipPageEl(wrap, reader.flipDir || 1);
  } catch (e) { /* ignore */ }
}
function halfNext() {
  reader.flipDir = 1;
  if (reader.half === 0) { reader.half = 1; renderHalfPage(); }
  else if (reader.currentPage < reader.numPages) { reader.half = 0; setCurrentPage(reader.currentPage + 1); renderHalfPage(); }
  savePosition();
}
function halfPrev() {
  reader.flipDir = -1;
  if (reader.half === 1) { reader.half = 0; renderHalfPage(); }
  else if (reader.currentPage > 1) { reader.half = 1; setCurrentPage(reader.currentPage - 1); renderHalfPage(); }
  savePosition();
}

/* ---- navigation ---- */
function setCurrentPage(p, fromScroll) {
  p = clamp(p, 1, reader.numPages || 1);
  if (p === reader.currentPage && fromScroll) { updatePageLabel(); return; }
  const changed = p !== reader.currentPage;
  reader.currentPage = p;
  if (changed) reader.sessionPages.add(p);
  updatePageLabel();
  $('#page-slider').value = p;
  if (reader.mode === 'texto' && changed) renderTextPage(p);
  if (changed) savePosition();
}
function updatePageLabel() {
  $('#page-label').textContent = 'Pág. ' + reader.currentPage + ' de ' + (reader.numPages || '—');
  const pct = reader.numPages ? Math.round(reader.currentPage / reader.numPages * 100) : 0;
  $('#reader-progress-fill').style.width = pct + '%';
}
function scrollToPage(p, smooth) {
  const wrap = $('.page-wrap[data-page="' + p + '"]', reader.pagesEl);
  if (!wrap || !reader.scrollEl) return;
  reader.scrollEl.scrollTo({ top: wrap.offsetTop - 8, behavior: smooth === false ? 'auto' : 'smooth' });
}
function goToPage(p) {
  p = clamp(Math.round(p) || 1, 1, reader.numPages);
  reader.flipDir = p >= reader.currentPage ? 1 : -1;
  setCurrentPage(p);
  if (reader.mode === 'pagina') {
    scrollToPage(p, false);
    if (reader.pagesEl) flipPageEl($('.page-wrap[data-page="' + p + '"]', reader.pagesEl), reader.flipDir);
  } else if (reader.mode === 'texto') renderTextPage(p);
  else if (reader.mode === 'meia') { reader.half = 0; renderHalfPage(); }
  savePosition();
}

/* ---- modo imersivo ---- */
/* Imersivo = some TUDO (barras, rótulos, indicador de metade e linha de
   progresso) e fica só a página do livro. Um toque na tela traz tudo de
   volta; sem tocar, o modo imersivo volta sozinho após 3 s parado. */
function setImmersive(on) {
  reader.immersive = !!on;
  $('#view-reader').classList.toggle('immersive', reader.immersive);
  $('#reader-topbar').classList.toggle('chrome-hidden', reader.immersive);
  $('#reader-bottombar').classList.toggle('chrome-hidden', reader.immersive);
  if (reader.immersive) {
    $('#reader-menu').classList.add('hidden');
    $('#toc-panel').classList.add('hidden');
  }
}
function resetChromeTimer() {
  clearTimeout(reader.chromeTimer);
  setImmersive(false);
  const tick = () => {
    // Com o painel de zoom ou o menu abertos, nunca esconde os botões:
    // era isso que fazia a lupa "não obedecer" no meio do ajuste.
    const panelOpen = !$('#zoom-panel').classList.contains('hidden');
    const menuOpen = !$('#reader-menu').classList.contains('hidden');
    if (panelOpen || menuOpen) { reader.chromeTimer = setTimeout(tick, 3000); return; }
    setImmersive(true);
  };
  reader.chromeTimer = setTimeout(tick, 3000);
}
function toggleChrome() {
  if (reader.immersive) { setImmersive(false); resetChromeTimer(); }
  else { clearTimeout(reader.chromeTimer); setImmersive(true); }
}

/* ---- virada de página (efeito livro) ---- */
function flipPageEl(el, dir) {
  if (!el || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  el.classList.remove('flip-next', 'flip-prev');
  void el.offsetWidth; // reinicia a animação
  el.classList.add(dir >= 0 ? 'flip-next' : 'flip-prev');
  el.addEventListener('animationend', () => el.classList.remove('flip-next', 'flip-prev'), { once: true });
}

/* ---- tamanho da letra no Modo texto ---- */
/* Só a letra muda, sem controle de espaçamento. O tamanho é guardado por
   livro (campo textFontSize) e o último usado vira o padrão dos próximos. */
function updateFontLabel() { $('#font-label').textContent = reader.textFontSize; }
function applyTextFontSize() {
  const tm = $('#text-mode'); if (!tm) return;
  // No modo Texto a lupa também funciona: o zoom amplia a letra.
  const eff = reader.mode === 'texto' ? reader.textFontSize * reader.zoom : reader.textFontSize;
  tm.style.fontSize = clamp(Math.round(eff), 12, 44) + 'px';
}
async function changeTextFontSize(d) {
  reader.textFontSize = clamp(reader.textFontSize + d, 14, 30);
  updateFontLabel();
  applyTextFontSize();
  if (reader.book) { reader.book.textFontSize = reader.textFontSize; await saveBook(reader.book); }
  settings.textFontSize = reader.textFontSize;
  await settingsSet('textFontSize', reader.textFontSize);
}

/* ---- selection -> note/quote ---- */
let lastSelection = '';
function onSelectionChange() {
  if (!reader.book || $('#view-reader').classList.contains('hidden')) return;
  const sel = window.getSelection();
  if (sel && sel.toString().trim().length > 1) lastSelection = sel.toString().trim();
}

/* ---------------- backup ---------------- */
async function exportBackup() {
  const allBooks = await dbGetAll('books');
  const notes = await dbGetAll('notes');
  const quotes = await dbGetAll('quotes');
  const sessions = await dbGetAll('sessions');
  const data = {
    app: 'biblioteca', formatVersion: 1, exportedAt: new Date().toISOString(),
    books: allBooks.map((b) => ({
      id: b.id, hash: b.hash || null, title: b.title, author: b.author || '',
      numPages: b.numPages || 0, status: b.status || 'quero-ler', favorite: !!b.favorite,
      rating: b.rating || 0, currentPage: b.currentPage || 0,
      progress: progressOf(b), addedAt: b.addedAt || 0, lastReadAt: b.lastReadAt || 0,
      updatedAt: b.updatedAt || 0, driveId: b.driveId || null,
      notes: notes.filter((n) => n.bookId === b.id),
      quotes: quotes.filter((n) => n.bookId === b.id)
    })),
    sessions
  };
  const fname = 'biblioteca-' + todayStr() + '.json';
  downloadText(JSON.stringify(data, null, 2), fname, 'application/json');
  await settingsSet('lastBackup', todayStr());
  toast('Backup exportado: ' + fname);
}
function parseBackupJson(data) {
  // New format: {app:'biblioteca', formatVersion:1, books:[...]}
  // Old format (lenient): books array/object, or a bare array, or an object of books.
  if (!data || typeof data !== 'object') throw new Error('Arquivo inválido.');
  if (data.formatVersion != null && data.formatVersion !== 1) {
    throw new Error('Versão de backup desconhecida (' + data.formatVersion + '). Este app só lê a versão 1.');
  }
  let rawBooks = data.books;
  if (!rawBooks && Array.isArray(data)) rawBooks = data;
  if (!rawBooks && typeof data === 'object') {
    const vals = Object.values(data).filter((v) => v && typeof v === 'object' && (v.title || v.name));
    if (vals.length) rawBooks = vals;
  }
  if (!rawBooks) throw new Error('Nenhum livro encontrado neste backup.');
  const list = asArray(rawBooks).map((r) => {
    if (!r || typeof r !== 'object') return null;
    const title = r.title || r.name || '';
    if (!title) return null;
    return {
      id: r.id || (r.hash ? 'sha_' + r.hash : 'imp_' + uid()),
      hash: r.hash || r.sha256 || null,
      title, author: r.author || r.autor || '',
      numPages: pickNum(r.numPages || r.pages || r.totalPages, 0),
      status: STATUS_LABELS[r.status] ? r.status : 'quero-ler',
      favorite: !!r.favorite,
      rating: clamp(pickNum(r.rating, 0), 0, 5),
      currentPage: pickNum(r.currentPage || r.page, 0),
      addedAt: pickNum(r.addedAt, Date.now()),
      lastReadAt: pickNum(r.lastReadAt, 0),
      updatedAt: pickNum(r.updatedAt, Date.now()),
      driveId: r.driveId || null,
      notes: asArray(r.notes), quotes: asArray(r.quotes)
    };
  }).filter(Boolean);
  return { books: list, sessions: asArray(data.sessions), isOld: data.formatVersion == null };
}
async function importBackup(file) {
  const text = await file.text();
  let data;
  try { data = JSON.parse(text); } catch (e) { toast('Arquivo inválido: não é um JSON válido.'); return; }
  let parsed;
  try { parsed = parseBackupJson(data); } catch (err) { toast(err.message); return; }
  const existing = await dbGetAll('books');
  const byId = new Map(existing.map((b) => [b.id, b]));
  const byKey = new Map(existing.map((b) => [normKey(b.title, b.author), b]));
  const byHash = new Map(existing.filter((b) => b.hash).map((b) => [b.hash, b]));
  let novo = 0, atualizado = 0, mantido = 0;
  const toPutBooks = [], toPutNotes = [], toPutQuotes = [];
  for (const rb of parsed.books) {
    const match = (rb.hash && byHash.get(rb.hash)) || byId.get(rb.id) || byKey.get(normKey(rb.title, rb.author));
    if (match) {
      if ((rb.updatedAt || 0) > (match.updatedAt || 0)) {
        const merged = Object.assign({}, match, {
          title: rb.title, author: rb.author, numPages: rb.numPages || match.numPages,
          status: rb.status, favorite: rb.favorite, rating: rb.rating,
          currentPage: rb.currentPage, lastReadAt: rb.lastReadAt, updatedAt: rb.updatedAt,
          driveId: rb.driveId || match.driveId, hash: rb.hash || match.hash
        });
        toPutBooks.push(merged);
        atualizado++;
      } else mantido++;
      rb._targetId = match.id;
    } else {
      const nb = {
        id: rb.id, title: rb.title, author: rb.author, numPages: rb.numPages,
        currentPage: rb.currentPage, status: rb.status, favorite: rb.favorite, rating: rb.rating,
        addedAt: rb.addedAt, lastReadAt: rb.lastReadAt, updatedAt: rb.updatedAt || Date.now(),
        hash: rb.hash, fileSize: 0, hasFile: false, coverCustom: false, mode: 'pagina', crop: null, zoom: 1, driveId: rb.driveId
      };
      toPutBooks.push(nb);
      rb._targetId = nb.id;
      novo++;
    }
    for (const n of rb.notes) toPutNotes.push({ id: n.id || uid(), bookId: rb._targetId, page: pickNum(n.page, 1), text: n.text || n.note || '', selectedText: n.selectedText || '', createdAt: pickNum(n.createdAt, Date.now()), updatedAt: pickNum(n.updatedAt, Date.now()) });
    for (const n of rb.quotes) toPutQuotes.push({ id: n.id || uid(), bookId: rb._targetId, page: pickNum(n.page, 1), text: n.text || '', selectedText: n.selectedText || n.quote || '', createdAt: pickNum(n.createdAt, Date.now()), updatedAt: pickNum(n.updatedAt, Date.now()) });
  }
  const preview = $('#backup-preview');
  preview.innerHTML = '<b>Prévia do backup:</b><br>' +
    parsed.books.length + ' livros · ' + toPutNotes.length + ' notas · ' + toPutQuotes.length + ' citações<br>' +
    novo + ' novos · ' + atualizado + ' atualizados · ' + mantido + ' mantidos (versão local mais recente)' +
    (parsed.isOld ? '<br>Formato antigo detectado — importado com compatibilidade.' : '');
  preview.classList.remove('hidden');
  await idbTx(['books', 'notes', 'quotes', 'sessions'], (tx) => {
    for (const b of toPutBooks) tx.objectStore('books').put(b, b.id);
    for (const n of toPutNotes) tx.objectStore('notes').put(n, n.id);
    for (const n of toPutQuotes) tx.objectStore('quotes').put(n, n.id);
    for (const s of parsed.sessions) {
      if (s && s.date) {
        const sid = s.id || uid();
        tx.objectStore('sessions').put({ id: sid, bookId: s.bookId || null, date: String(s.date).slice(0, 10), pages: pickNum(s.pages, 0), minutes: pickNum(s.minutes, 0), createdAt: pickNum(s.createdAt, Date.now()) }, sid);
      }
    }
  });
  books = await dbGetAll('books');
  await renderLibrary();
  toast('Backup importado: ' + novo + ' novos, ' + atualizado + ' atualizados, ' + mantido + ' mantidos.');
}

/* ---------------- cor das letras (v3.2) ---------------- */
const TEXT_COLOR_NAMES = { '': 'Padrão', '#ffffff': 'Branco', '#fde68a': 'Amarelo suave', '#86efac': 'Verde', '#67e8f9': 'Ciano', '#f9a8d4': 'Rosa', '#c4b5fd': 'Violeta' };
function validTextColor(c) { return (typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c)) ? c.toLowerCase() : ''; }
function applyTextColor(color, save) {
  const c = validTextColor(color);
  settings.textColor = c;
  if (c) document.documentElement.style.setProperty('--text', c);
  else document.documentElement.style.removeProperty('--text');
  const nameEl = $('#text-color-name');
  if (nameEl) nameEl.textContent = 'Atual: ' + (TEXT_COLOR_NAMES[c] || c);
  const input = $('#text-color-input');
  if (input && c) input.value = c;
  $$('#text-color-swatches .swatch').forEach((b) => b.classList.toggle('active', (b.dataset.color || '') === c));
  if (save) settingsSet('textColor', c);
}

/* ---------------- settings / stats ---------------- */
async function loadSettings() {
  settings.theme = await settingsGet('theme', 'dark');
  settings.view = await settingsGet('view', 'grid');
  settings.goal = await settingsGet('goal', 12);
  settings.reminderOn = await settingsGet('reminderOn', false);
  settings.reminderTime = await settingsGet('reminderTime', '20:00');
  settings.sort = await settingsGet('sort', 'titulo');
  settings.defaultZoom = await settingsGet('defaultZoom', 1);
  settings.textFontSize = await settingsGet('textFontSize', 19);
  settings.textColor = await settingsGet('textColor', '');
  applyTextColor(settings.textColor, false);
  document.documentElement.dataset.theme = settings.theme;
  $('#theme-select').value = settings.theme;
  $('#view-select').value = settings.view;
  $('#goal-input').value = settings.goal;
  $('#reminder-on').checked = settings.reminderOn;
  $('#reminder-time').value = settings.reminderTime;
  $('#sort').value = settings.sort;
  $('#btn-view-toggle').textContent = settings.view === 'grid' ? '▦' : '☰';
}
async function updateStorageInfo() {
  try {
    const est = await navigator.storage.estimate();
    const used = fmtSize(est.usage || 0);
    const quota = est.quota ? fmtSize(est.quota) : 'desconhecida';
    const persisted = await navigator.storage.persisted();
    $('#storage-info').textContent = 'Usando ' + used + ' de ' + quota + ' · Armazenamento persistente: ' + (persisted ? 'ativo' : 'não garantido — faça backup');
  } catch (e) { $('#storage-info').textContent = 'Não foi possível calcular o uso de armazenamento.'; }
}
async function renderStats() {
  const sessions = await dbGetAll('sessions');
  const finished = books.filter((b) => b.status === 'lido').length;
  let totalPages = 0, totalMin = 0;
  const byMonth = {};
  for (const s of sessions) {
    totalPages += s.pages || 0; totalMin += s.minutes || 0;
    const k = String(s.date).slice(0, 7);
    byMonth[k] = (byMonth[k] || 0) + (s.pages || 0);
  }
  const { streak, longest } = await computeStreak();
  const rated = books.filter((b) => b.rating > 0);
  const avg = rated.length ? (rated.reduce((a, b) => a + b.rating, 0) / rated.length).toFixed(1) : '—';
  $('#st-books-finished').textContent = finished;
  $('#st-pages-total').textContent = totalPages;
  $('#st-minutes').textContent = totalMin;
  $('#st-streak').textContent = '🔥 ' + streak;
  $('#st-longest').textContent = longest;
  $('#st-avg-rating').textContent = avg === '—' ? '—' : '★ ' + avg;
  // monthly bars: last 6 months
  const months = [];
  const now = new Date();
  for (let i = 5; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    months.push(d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0'));
  }
  const max = Math.max(1, ...months.map((m) => byMonth[m] || 0));
  const names = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
  $('#monthly-bars').innerHTML = months.map((m) => {
    const v = byMonth[m] || 0;
    const mo = Number(m.slice(5, 7)) - 1;
    return '<div class="mb-bar"><span class="mb-val">' + (v || '') + '</span><div class="mb-fill" style="height:' + Math.round(v / max * 70) + 'px"></div><span class="mb-label">' + names[mo] + '</span></div>';
  }).join('');
  const counts = {};
  for (const b of books) counts[b.status] = (counts[b.status] || 0) + 1;
  const maxS = Math.max(1, ...Object.values(counts));
  $('#status-bars').innerHTML = Object.entries(STATUS_LABELS).map(([k, label]) => {
    const v = counts[k] || 0;
    return '<div class="mb-bar"><span class="mb-val">' + v + '</span><div class="mb-fill" style="height:' + Math.round(v / maxS * 70) + 'px"></div><span class="mb-label">' + label + '</span></div>';
  }).join('') + '<div class="mb-bar"><span class="mb-val">' + books.filter((b) => b.favorite).length + '</span><div class="mb-fill" style="height:' + Math.round(books.filter((b) => b.favorite).length / maxS * 70) + 'px"></div><span class="mb-label">Favoritos</span></div>';
}

/* ---------------- events ---------------- */
function bindEvents() {
  // Library
  $('#search').addEventListener('input', debounce((e) => { ui.query = e.target.value; renderLibrary(); }, 150));
  const btnClearSearch = $('#btn-clear-search');
  if (btnClearSearch) btnClearSearch.onclick = () => { $('#search').value = ''; ui.query = ''; renderLibrary(); $('#search').focus(); };
  $$('#chips .chip').forEach((c) => c.onclick = () => {
    $$('#chips .chip').forEach((x) => x.classList.remove('active'));
    c.classList.add('active');
    ui.filter = c.dataset.filter;
    renderLibrary();
  });
  $('#sort').onchange = async (e) => { settings.sort = e.target.value; await settingsSet('sort', settings.sort); renderLibrary(); };
  $('#btn-view-toggle').onclick = async () => {
    settings.view = settings.view === 'grid' ? 'list' : 'grid';
    await settingsSet('view', settings.view);
    $('#btn-view-toggle').textContent = settings.view === 'grid' ? '▦' : '☰';
    renderLibrary();
  };
  $('#btn-theme').onclick = async () => {
    settings.theme = settings.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = settings.theme;
    await settingsSet('theme', settings.theme);
    $('#theme-select').value = settings.theme;
  };
  $('#btn-add').onclick = () => $('#file-input').click();
  $('#file-input').onchange = (e) => { importFiles(e.target.files); e.target.value = ''; };
  $('#grid').addEventListener('click', (e) => {
    const card = e.target.closest('[data-id]');
    if (card) openDetail(card.dataset.id);
  });
  $('#grid').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { const card = e.target.closest('[data-id]'); if (card) openDetail(card.dataset.id); }
  });
  $('#continue-row').addEventListener('click', (e) => {
    const card = e.target.closest('[data-id]');
    if (card) openDetail(card.dataset.id);
  });
  $('#btn-settings').onclick = () => { updateStorageInfo(); showView('#view-settings'); };
  $('#btn-stats').onclick = async () => { await renderStats(); showView('#view-stats'); };
  $('#btn-settings-back').onclick = () => showView('#view-library');
  $('#btn-stats-back').onclick = () => showView('#view-library');

  // Detail
  $('#btn-detail-back').onclick = async () => { showView('#view-library'); await renderLibrary(); };
  $('#btn-detail-fav').onclick = async () => {
    const b = bookById(ui.detailId); if (!b) return;
    b.favorite = !b.favorite; await saveBook(b);
    $('#btn-detail-fav').textContent = b.favorite ? '♥' : '♡';
    $('#btn-detail-fav').style.color = b.favorite ? 'var(--danger)' : '';
    toast(b.favorite ? 'Adicionado aos favoritos.' : 'Removido dos favoritos.');
  };
  $('#detail-stars').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-star]'); if (!btn) return;
    const b = bookById(ui.detailId); if (!b) return;
    const v = Number(btn.dataset.star);
    b.rating = (b.rating === v) ? 0 : v; // tap again to clear
    await saveBook(b);
    $('#detail-stars').innerHTML = starsHtml(b.rating || 0);
  });
  $('#btn-continue').onclick = () => openReader(ui.detailId);
  $('#btn-detail-notes').onclick = () => { ui.notesTab = 'notes'; renderDetailNotes(); };
  $('#btn-detail-quotes').onclick = () => { ui.notesTab = 'quotes'; renderDetailNotes(); };
  $('#btn-edit-meta').onclick = async () => {
    const b = bookById(ui.detailId); if (!b) return;
    const res = await editMetaDlg(b);
    if (!res) return;
    b.title = res.title || b.title; b.author = res.author;
    await saveBook(b);
    invalidateCover(b.id);
    await openDetail(b.id);
    toast('Dados atualizados.');
  };
  $('#btn-replace-cover').onclick = () => $('#cover-input').click();
  $('#cover-input').onchange = async (e) => {
    const f = e.target.files[0]; e.target.value = '';
    if (!f) return;
    const b = bookById(ui.detailId); if (!b) return;
    try {
      const img = new Image();
      const url = URL.createObjectURL(f);
      await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = url; });
      const c = document.createElement('canvas');
      const scale = Math.min(1, 200 / img.width);
      c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      const blob = await new Promise((res) => c.toBlob(res, 'image/webp', 0.8));
      await dbPut('covers', blob, b.id);
      b.coverCustom = true; await saveBook(b);
      invalidateCover(b.id);
      await openDetail(b.id);
      toast('Capa trocada.');
    } catch (err) { toast('Não consegui usar esta imagem como capa.'); }
  };
  $('#btn-export-notes').onclick = () => exportNotesMd(ui.detailId);
  $('#btn-remove-book').onclick = async () => {
    const b = bookById(ui.detailId); if (!b) return;
    const ok = await confirmDlg('Remover "' + b.title + '" da biblioteca? O arquivo, o progresso e as notas serão apagados.');
    if (!ok) return;
    await idbTx(['books', 'files', 'covers', 'notes', 'quotes'], (tx) => {
      tx.objectStore('books').delete(b.id);
      tx.objectStore('files').delete(b.id);
      tx.objectStore('covers').delete(b.id);
      // notes/quotes need a scan; delete via index-free cursor is complex — handled below
    });
    const notes = await dbGetAll('notes');
    for (const n of notes.filter((n) => n.bookId === b.id)) await dbDel('notes', n.id);
    const quotes = await dbGetAll('quotes');
    for (const n of quotes.filter((n) => n.bookId === b.id)) await dbDel('quotes', n.id);
    // Se era um livro do Drive, anota a remoção para o seed não trazer
    // ele de volta na próxima abertura.
    if (b.driveId) {
      const removed = await settingsGet('removedDrive', []);
      if (!removed.includes(b.id)) { removed.push(b.id); await settingsSet('removedDrive', removed); }
    }
    books = books.filter((x) => x.id !== b.id);
    invalidateCover(b.id);
    showView('#view-library');
    await renderLibrary();
    toast('Livro removido.');
  };
  $('#detail-notes-list').addEventListener('click', async (e) => {
    const del = e.target.closest('[data-del]');
    if (del) {
      await dbDel(del.dataset.kind === 'quotes' ? 'quotes' : 'notes', del.dataset.del);
      renderDetailNotes();
      return;
    }
    const jump = e.target.closest('[data-jump]');
    if (jump) { const b = bookById(ui.detailId); if (b) { b.currentPage = Number(jump.dataset.jump); await saveBook(b); openReader(b.id); } }
  });

  // Reader
  $('#btn-reader-back').onclick = () => closeReader(true);
  $('#btn-toc').onclick = () => $('#toc-panel').classList.toggle('hidden');
  $('#btn-reader-menu').onclick = () => $('#reader-menu').classList.toggle('hidden');
  $$('#reader-menu .seg-btn').forEach((btn) => btn.onclick = () => { setMode(btn.dataset.mode); $('#reader-menu').classList.add('hidden'); });
  $('#btn-zoom-in').onclick = () => { resetChromeTimer(); changeZoom(0.10); };
  $('#btn-zoom-out').onclick = () => { resetChromeTimer(); changeZoom(-0.10); };
  // Painel de zoom flutuante (v3.1): lupa mostra/oculta, slider 50–300%
  $('#btn-zoom-toggle').onclick = () => {
    const panel = $('#zoom-panel');
    const show = panel.classList.contains('hidden');
    panel.classList.toggle('hidden', !show);
    $('#btn-zoom-toggle').classList.toggle('active', show);
    $('#btn-zoom-toggle').setAttribute('aria-expanded', String(show));
    if (show) updateZoomLabel();
    resetChromeTimer();
  };
  $('#btn-zoom-panel-in').onclick = () => { resetChromeTimer(); changeZoom(0.10); };
  $('#btn-zoom-panel-out').onclick = () => { resetChromeTimer(); changeZoom(-0.10); };
  // Slider aplica NA HORA (estado + layout); só o redesenho nítido espera
  // um instante. Sem debounce de estado, nenhum toque é sobrescrito depois.
  $('#zoom-slider').addEventListener('input', (e) => { resetChromeTimer(); setZoom(Number(e.target.value) / 100); });
  $('#btn-font-plus').onclick = () => changeTextFontSize(2);
  $('#btn-font-minus').onclick = () => changeTextFontSize(-2);
  $('#btn-immersive').onclick = () => { $('#reader-menu').classList.add('hidden'); clearTimeout(reader.chromeTimer); setImmersive(true); };
  $('#btn-prev').onclick = () => readerPrev();
  $('#btn-next').onclick = () => readerNext();
  $('#btn-goto').onclick = () => { const v = Number($('#goto-input').value); if (v) { goToPage(v); $('#reader-menu').classList.add('hidden'); } };
  $('#page-slider').addEventListener('input', (e) => {
    const v = Number(e.target.value);
    const bub = $('#slider-bubble');
    bub.textContent = 'Pág. ' + v;
    bub.classList.remove('hidden');
    const r = e.target.getBoundingClientRect();
    bub.style.left = ((v - 1) / Math.max(1, (Number(e.target.max) - 1)) * r.width) + 'px';
  });
  $('#page-slider').addEventListener('change', (e) => {
    $('#slider-bubble').classList.add('hidden');
    goToPage(Number(e.target.value));
  });
  let lastSwipeAt = 0;
  $('#reader-scroll').addEventListener('click', (e) => {
    if (Date.now() - lastSwipeAt < 400) return; // clique gerado pelo swipe
    if (e.target.closest('button, a, input, .toc-panel')) return;
    toggleChrome();
  });
  // Swipe lateral troca de página (v3.1) — só quando a página cabe na
  // tela; com zoom acima de 100% o arrastar serve para rolar a página.
  let swipeStart = null;
  $('#reader-scroll').addEventListener('touchstart', (e) => {
    swipeStart = (e.touches.length === 1 && reader.zoom <= 1.05)
      ? { x: e.touches[0].clientX, y: e.touches[0].clientY, t: Date.now() } : null;
  }, { passive: true });
  $('#reader-scroll').addEventListener('touchend', (e) => {
    if (!swipeStart || !reader.book) { swipeStart = null; return; }
    const dx = e.changedTouches[0].clientX - swipeStart.x;
    const dy = e.changedTouches[0].clientY - swipeStart.y;
    const dt = Date.now() - swipeStart.t;
    swipeStart = null;
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5 && dt < 600) {
      lastSwipeAt = Date.now();
      if (dx < 0) readerNext(); else readerPrev();
    }
  }, { passive: true });
  $('#reader-scroll').addEventListener('scroll', () => { resetChromeTimer(); }, { passive: true });
  $('#btn-add-note').onclick = () => { $('#reader-menu').classList.add('hidden'); openSheet('note', reader.book.id, reader.currentPage, lastSelection); };
  $('#btn-add-quote').onclick = () => { $('#reader-menu').classList.add('hidden'); openSheet('quote', reader.book.id, reader.currentPage, lastSelection); };

  // Sheet
  $('#btn-sheet-cancel').onclick = closeSheet;
  $('#btn-sheet-save').onclick = saveSheet;
  $('#sheet').addEventListener('click', (e) => { if (e.target.id === 'sheet') closeSheet(); });

  // Settings
  $('#theme-select').onchange = async (e) => {
    settings.theme = e.target.value;
    document.documentElement.dataset.theme = settings.theme;
    await settingsSet('theme', settings.theme);
  };
  $('#view-select').onchange = async (e) => {
    settings.view = e.target.value;
    await settingsSet('view', settings.view);
    $('#btn-view-toggle').textContent = settings.view === 'grid' ? '▦' : '☰';
    renderLibrary();
  };
  $$('#text-color-swatches .swatch').forEach((b) => b.onclick = () => {
    applyTextColor(b.dataset.color || '', true);
    toast('Cor das letras: ' + (b.dataset.name || 'Padrão') + '.');
  });
  $('#text-color-input').addEventListener('input', (e) => applyTextColor(e.target.value, true));
  $('#btn-text-color-reset').onclick = () => { applyTextColor('', true); toast('Cor das letras voltou ao padrão.'); };
  $('#goal-input').onchange = async (e) => {
    const v = clamp(Number(e.target.value) || 12, 1, 365);
    settings.goal = v; e.target.value = v;
    await settingsSet('goal', v);
    renderStatsCard();
    toast('Meta do ano atualizada: ' + v + ' livros.');
  };
  $('#reminder-on').onchange = async (e) => { settings.reminderOn = e.target.checked; await settingsSet('reminderOn', settings.reminderOn); };
  $('#reminder-time').onchange = async (e) => { settings.reminderTime = e.target.value; await settingsSet('reminderTime', settings.reminderTime); };
  $('#btn-notify').onclick = async () => {
    try {
      const perm = await Notification.requestPermission();
      toast(perm === 'granted' ? 'Notificações ativadas.' : 'Notificações não autorizadas — o lembrete dentro do app continua funcionando.');
    } catch (e) { toast('Este navegador não permite notificações — o lembrete dentro do app continua funcionando.'); }
  };
  $('#btn-export-backup').onclick = exportBackup;
  $('#btn-import-backup').onclick = () => $('#backup-input').click();
  $('#backup-input').onchange = (e) => { if (e.target.files[0]) importBackup(e.target.files[0]); e.target.value = ''; };
  $('#btn-install').onclick = async () => {
    if (!deferredInstall) return;
    deferredInstall.prompt();
    await deferredInstall.userChoice;
    deferredInstall = null;
    $('#btn-install').classList.add('hidden');
  };
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstall = e;
    $('#btn-install').classList.remove('hidden');
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && reader.book) { recordSession(); savePositionNow(); }
  });
  window.addEventListener('pagehide', () => {
    if (reader.book) { recordSession(); savePositionNow(); }
  });
}
/* Edit title/author through the sheet (no window.prompt / alert). */
function editMetaDlg(book) {
  return new Promise((resolve) => {
    const selWrap = $('#sheet-selected-wrap');
    const selLabel = selWrap.childNodes[0];
    const selTa = $('#sheet-selected');
    const txtLabel = $('#sheet-text').parentElement.childNodes[0];
    const txtTa = $('#sheet-text');
    const origSelLabel = selLabel.textContent, origTxtLabel = txtLabel.textContent;
    $('#sheet-title').textContent = 'Editar livro';
    $('#sheet-context').textContent = '';
    selLabel.textContent = 'Título ';
    selWrap.classList.remove('hidden');
    selTa.readOnly = false; selTa.value = book.title; selTa.rows = 2;
    txtLabel.textContent = 'Autor ';
    txtTa.value = book.author || ''; txtTa.rows = 2; txtTa.placeholder = 'Autor';
    $('#btn-sheet-save').textContent = 'Salvar';
    $('#sheet').classList.remove('hidden');
    const saveBtn = $('#btn-sheet-save'), cancelBtn = $('#btn-sheet-cancel');
    const cleanup = () => {
      $('#sheet').classList.add('hidden');
      selLabel.textContent = origSelLabel; txtLabel.textContent = origTxtLabel;
      selTa.readOnly = true; selTa.rows = 2;
      txtTa.rows = 4; txtTa.placeholder = 'Escreva aqui…';
      saveBtn.textContent = 'Salvar';
      saveBtn.onclick = saveSheet; cancelBtn.onclick = closeSheet;
    };
    cancelBtn.onclick = () => { cleanup(); resolve(null); };
    saveBtn.onclick = () => {
      const title = selTa.value.trim(), author = txtTa.value.trim();
      cleanup(); resolve({ title, author });
    };
  });
}
/* Zoom robusto (v3.2). Causas da falha da lupa na v3.1:
   1) o modo imersivo escondia o painel 3 s após abrir o livro e os
      toques na lupa não renovavam o timer (painel sumia/sem toque);
   2) o slider tinha debounce de 150 ms: arrastar e tocar +/− logo em
      seguida fazia o slider atrasado sobrescrever o toque;
   3) setZoom esperava salvar no IndexedDB antes de aplicar e cada
      chamada apagava todos os canvas e cancelava renders, então
      toques rápidos se cancelavam e a página ficava em branco/velha;
   4) no modo Texto o zoom não fazia nada visível.
   Agora: estado e layout mudam na hora, em % inteiro (passos de 5),
   salvar é adiado, renders têm geração (o velho nunca sobrescreve o
   novo) e o bitmap antigo continua na tela, só reescalado, até o
   redesenho nítido chegar. */
function setZoom(z) {
  const pct = clamp(Math.round((Number(z) || 1) * 20) * 5, 50, 300);
  reader.zoom = pct / 100;
  reader.zoomGen++;
  updateZoomLabel(); // slider, % do painel e % do menu sempre juntos
  if (reader.book) {
    reader.book.zoom = reader.zoom;
    clearTimeout(reader.zoomSaveTimer);
    const book = reader.book;
    reader.zoomSaveTimer = setTimeout(() => saveBook(book), 400);
  }
  if (reader.mode === 'pagina') {
    applyZoomLayout(); // largura muda já neste toque
    clearTimeout(reader.zoomRenderTimer);
    reader.zoomRenderTimer = setTimeout(() => {
      reader.textLayerDone.clear();
      $$('.page-wrap', reader.pagesEl).forEach((w) => {
        if (Number(w.dataset.zoom) !== reader.zoom) {
          w.dataset.rendered = '';
          const tl = $('.textLayer', w); if (tl) tl.remove();
        }
      });
      renderPage(reader.currentPage, true);
      renderPage(reader.currentPage + 1, true);
      renderPage(reader.currentPage - 1, true);
    }, 100);
  } else if (reader.mode === 'meia') {
    renderHalfPage();
  } else if (reader.mode === 'texto') {
    applyTextFontSize();
  }
  return reader.zoom;
}
function changeZoom(d) {
  // Aritmética em % inteiro: cada toque é exatamente +10% ou −10%.
  return setZoom((Math.round(reader.zoom * 100) + Math.round(d * 100)) / 100);
}
function readerPrev() {
  if (reader.mode === 'meia') { halfPrev(); return; }
  goToPage(reader.currentPage - 1);
}
function readerNext() {
  if (reader.mode === 'meia') { halfNext(); return; }
  goToPage(reader.currentPage + 1);
}

/* ---------------- repair: capas dos livros vindos de backup ---------------- */
/* Livros que vieram de um backup têm o arquivo, mas só a capa colorida
   gerada pelo título — o backup não traz as capas. Uma única vez, em
   segundo plano, gera a capa real (miniatura da primeira página) de cada
   livro que já tem arquivo. Nunca trava a abertura do app: roda sem
   esperar e ignora falha de um livro sem parar os outros. */
async function repairMissingCovers() {
  try {
    if (await settingsGet('coversRepairedV24', false)) return;
    const targets = books.filter((b) => b.hasFile && !b.coverCustom);
    if (!targets.length) { await settingsSet('coversRepairedV24', true); return; }
    toast('Gerando as capas dos livros…');
    let fixed = 0;
    for (const b of targets) {
      try {
        const blob = await dbGet('files', b.id);
        if (!blob) continue;
        const info = await fileToPdfInfo(blob);
        let thumb = null;
        try { thumb = await makeThumbnail(info.doc); await info.doc.destroy(); } catch (e) { /* ignore */ }
        if (thumb) { await dbPut('covers', thumb, b.id); invalidateCover(b.id); fixed++; }
      } catch (e) { /* falha de um livro não para os outros */ }
      await new Promise((r) => setTimeout(r, 0));
    }
    await settingsSet('coversRepairedV24', true);
    if (fixed > 0) { await renderLibrary(); toast(fixed + (fixed === 1 ? ' capa gerada.' : ' capas geradas.')); }
  } catch (e) { /* nunca quebra a abertura do app */ }
}

/* ---------------- init ---------------- */
async function init() {
  bindEvents();
  const ver = $('.version');
  if (ver) ver.textContent = 'Minha Biblioteca v' + APP_VERSION;
  await loadSettings();
  await seedDriveBooks();
  const mig = await migrateOldData();
  if (mig && (mig.books > 0 || mig.notes > 0 || mig.files > 0 || mig.progress > 0)) {
    const banner = $('#migration-banner');
    banner.innerHTML = '✓ Seus ' + (books.length) + ' livros e seu progresso foram trazidos para o app novo' +
      (mig.files ? ' · ' + mig.files + ' arquivo(s) local(is) recuperado(s)' : '') +
      (mig.notes ? ' · ' + mig.notes + ' nota(s)' : '') + '.';
    banner.classList.remove('hidden');
    toast('Seus ' + books.length + ' livros e seu progresso foram trazidos para o app novo.');
  }
  await renderLibrary();
  repairMissingCovers();
}
document.addEventListener('DOMContentLoaded', init);
