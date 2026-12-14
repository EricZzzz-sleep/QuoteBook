const DATABASE = 'reading-tracker';
const VERSION = 3;
const STORES = ['books', 'documents', 'manualQuotes', 'writingMeta', 'ocrCache', 'sources'];
const OCR_CACHE_LIMIT = 200;
let databasePromise;

export const SOURCE_COLORS = ['cover-teal', 'cover-gold', 'cover-coral', 'cover-plum', 'cover-slate'];

export function openNotebookDatabase() {
  if (databasePromise) return databasePromise;
  databasePromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, VERSION);
    request.onupgradeneeded = () => {
      for (const name of STORES) {
        if (!request.result.objectStoreNames.contains(name)) request.result.createObjectStore(name, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => {
      request.result.onversionchange = () => { request.result.close(); databasePromise = null; };
      resolve(request.result);
    };
    request.onerror = () => { databasePromise = null; reject(request.error); };
    request.onblocked = () => reject(new Error('Close other QuoteBook tabs, then reload to finish the notebook upgrade.'));
  });
  return databasePromise;
}

export async function transact(name, mode, action) {
  const db = await openNotebookDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(name, mode);
    const request = action(tx.objectStore(name));
    let result;
    request.onsuccess = () => { result = request.result; };
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error || request.error);
    tx.onabort = () => reject(tx.error || new Error('The notebook could not be saved.'));
  });
}

async function update(name, id, change) {
  const db = await openNotebookDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(name, 'readwrite');
    const store = tx.objectStore(name);
    const request = store.get(id);
    let result;
    request.onsuccess = () => {
      result = change(request.result);
      if (result) store.put(result);
    };
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Could not save the draft.'));
  });
}

export async function readOcrCache(bookId, pageNumber) {
  const id = `${bookId}:${pageNumber}`;
  try {
    const record = await transact('ocrCache', 'readonly', s => s.get(id));
    if (!record || !Array.isArray(record.words)) return null;
    await transact('ocrCache', 'readwrite', s => s.put({ ...record, lastUsedAt: Date.now() })).catch(() => {});
    return record.words;
  } catch {
    return null;
  }
}

export async function writeOcrCache(bookId, pageNumber, words) {
  const id = `${bookId}:${pageNumber}`;
  try {
    await transact('ocrCache', 'readwrite', s => s.put({ id, bookId: String(bookId), page: Number(pageNumber), words, lastUsedAt: Date.now() }));
    const all = await transact('ocrCache', 'readonly', s => s.getAll());
    if (all.length > OCR_CACHE_LIMIT) {
      const oldest = all.sort((a, b) => (a.lastUsedAt || 0) - (b.lastUsedAt || 0)).slice(0, all.length - OCR_CACHE_LIMIT);
      for (const item of oldest) {
        await transact('ocrCache', 'readwrite', s => s.delete(item.id));
      }
    }
  } catch {
    // Ignore storage quota issues for OCR cache
  }
}

export const emptyContent = () => ({ type: 'doc', content: [{ type: 'paragraph' }] });
export const quoteKey = (quote) => quote.kind === 'manual' ? `manual:${quote.id}` : `pdf:${quote.bookId}:${quote.id}`;
export const citation = (quote) => [quote.sourceTitle || 'Untitled source', quote.author, quote.page ? `p. ${quote.page}` : ''].filter(Boolean).join(' · ');
export const sourceSnapshot = (quote) => ({
  key: quoteKey(quote), quoteId: quote.id, bookId: quote.bookId || '', kind: quote.kind,
  quote: quote.quote, note: quote.note || '', sourceTitle: quote.sourceTitle || '', author: quote.author || '',
  page: quote.page || null, color: quote.color || 'cover-teal', year: quote.year || '', missing: false,
});

export function normalizeQuotes(books, manualQuotes) {
  return [...books.filter(b => !b.isDemo).flatMap(book => (book.notes || []).map(note => ({
    ...note, kind: 'pdf', bookId: String(book.id), sourceTitle: book.title, author: book.author || '',
    color: book.color || 'cover-teal', year: book.year || '',
    storageMode: book.storageMode || (book.pdfUrl ? 'backend' : 'browser'), totalPages: book.totalPages,
  }))), ...manualQuotes.map(quote => ({ ...quote, kind: 'manual', color: quote.color || 'cover-teal', year: quote.year || '' }))]
    .sort((a, b) => new Date(b.updatedAt || b.createdAt || 0) - new Date(a.updatedAt || a.createdAt || 0));
}

export function documentText(node) {
  if (!node) return '';
  if (node.type === 'text') return node.text || '';
  if (node.type === 'sourcedQuote') return `${node.attrs.quote || ''} ${citation(node.attrs)}`;
  if (node.type === 'inlineCitation') return (node.attrs?.items || []).map(item => citation(item)).join('; ');
  return (node.content || []).map(documentText).join(' ');
}

const escapeMarkdown = value => String(value || '').replace(/([\\`*_{}\[\]<>#!|])/g, '\\$1');
export function documentMarkdown(document) {
  function render(node, indent = '') {
    const children = () => (node.content || []).map(n => render(n, indent)).join('');
    if (node.type === 'text') {
      let text = escapeMarkdown(node.text);
      for (const mark of node.marks || []) {
        if (mark.type === 'bold') text = `**${text}**`;
        if (mark.type === 'italic') text = `*${text}*`;
        if (mark.type === 'link' && /^(https?:|mailto:)/i.test(mark.attrs?.href || '')) text = `[${text}](${mark.attrs.href.replace(/[()\s]/g, c => c === '(' ? '%28' : c === ')' ? '%29' : encodeURIComponent(c))})`;
      }
      return text;
    }
    if (node.type === 'inlineCitation') {
      const items = node.attrs?.items || [];
      return `(${items.map(item => escapeMarkdown(citation(item))).join('; ')})`;
    }
    if (node.type === 'sourcedQuote') return `${String(node.attrs.quote || '[Source no longer available]').split('\n').map(line => `> ${escapeMarkdown(line)}`).join('\n')}\n>\n> — ${escapeMarkdown(citation(node.attrs))}\n\n`;
    if (node.type === 'hardBreak') return '  \n';
    if (node.type === 'heading') return `${'#'.repeat(node.attrs?.level || 2)} ${children()}\n\n`;
    if (node.type === 'paragraph') return `${children()}\n\n`;
    if (node.type === 'blockquote') return `${children().trimEnd().split('\n').map(line => `> ${line}`).join('\n')}\n\n`;
    if (node.type === 'bulletList' || node.type === 'orderedList') {
      return (node.content || []).map((item, i) => {
        const marker = node.type === 'orderedList' ? `${(node.attrs?.start || 1) + i}. ` : '- ';
        const lines = render(item).trimEnd().split('\n');
        return marker + lines.map((line, index) => index ? ' '.repeat(marker.length) + line : line).join('\n');
      }).join('\n') + '\n\n';
    }
    return children();
  }
  return `# ${escapeMarkdown(document.title || 'Untitled document')}\n\n${render(document.content).trim()}\n`;
}

export class WritingStore {
  constructor(apiBase) { this.apiBase = apiBase; this.mode = 'browser'; this.flushes = new Map(); }
  async request(path, options = {}) {
    const response = await fetch(this.apiBase + path, { ...options, headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(8000) });
    let data;
    try { data = await response.json(); } catch { throw new Error('The notebook server is unavailable.'); }
    if (!response.ok) { const error = new Error(data.error || 'The notebook could not be saved.'); error.status = response.status; throw error; }
    return data;
  }
  async initialize() {
    const seen = await transact('writingMeta', 'readonly', s => s.get('backend-capable'));
    if (seen) this.mode = 'backend';
    return this.listDocuments();
  }
  async listRecords(storeName, path, responseKey) {
    const local = await transact(storeName, 'readonly', s => s.getAll());
    try {
      const response = await this.request(path);
      this.mode = 'backend';
      await transact('writingMeta', 'readwrite', s => s.put({ id: 'backend-capable' }));
      const records = response[responseKey];
      const remoteIds = new Set(records.map(r => r.id));
      for (const remote of records) {
        await update(storeName, remote.id, current => (current?.dirty || current?.storageMode === 'browser' || (current?.remoteRevision || 0) > (remote.revision || 0)) ? current : ({ ...remote, storageMode: 'backend', remoteRevision: remote.revision || 0, localVersion: 0, dirty: false }));
      }
      for (const cached of local) {
        if (cached.storageMode === 'backend' && !cached.dirty && !remoteIds.has(cached.id)) await transact(storeName, 'readwrite', s => s.delete(cached.id));
      }
      this.online = true;
    } catch (error) { this.online = false; this.lastError = error; }
    return (await transact(storeName, 'readonly', s => s.getAll())).sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));
  }
  listDocuments() { return this.listRecords('documents', '/api/documents/', 'documents'); }
  listManualQuotes() { return this.listRecords('manualQuotes', '/api/manual-quotes/', 'quotes'); }
  listSources() { return this.listRecords('sources', '/api/sources/', 'sources'); }
  getDocument(id) { return transact('documents', 'readonly', s => s.get(id)); }
  async createDocument(title = 'Untitled document', content = emptyContent(), id = crypto.randomUUID()) {
    const now = new Date().toISOString();
    return update('documents', id, current => current || ({ id, title, content, schemaVersion: 1, createdAt: now, updatedAt: now,
      storageMode: this.mode, remoteRevision: 0, localVersion: 1, dirty: this.mode === 'backend' }));
  }
  stageDocument(id, changes) {
    return update('documents', id, current => {
      if (!current) return null;
      return { ...current, ...changes, updatedAt: new Date().toISOString(), localVersion: (current.localVersion || 0) + 1, dirty: current.storageMode === 'backend' };
    });
  }
  flushDocument(id) {
    if (this.flushes.has(id)) return this.flushes.get(id);
    const promise = this.flushLoop(id).finally(() => this.flushes.delete(id));
    this.flushes.set(id, promise);
    return promise;
  }
  async flushLoop(id) {
    let current;
    while ((current = await this.getDocument(id))?.dirty) {
      const creating = !current.remoteRevision;
      const schemaVersion = current.schemaVersion || 1;
      const data = await this.request(`/api/documents/${creating ? '' : `${encodeURIComponent(id)}/`}`, {
        method: creating ? 'POST' : 'PATCH', body: JSON.stringify({ id, title: current.title, content: current.content, schemaVersion, revision: current.remoteRevision }),
      });
      const remote = data.document;
      // Reconcile an acknowledged save without overwriting newer local typing.
      await update('documents', id, latest => latest && ({ ...latest, remoteRevision: remote.revision,
        dirty: latest.localVersion !== current.localVersion || (creating && (JSON.stringify(remote.content) !== JSON.stringify(current.content) || remote.title !== current.title)) }));
    }
    return current;
  }
  async deleteDocument(id) {
    await this.flushes.get(id)?.catch(() => {});
    const document = await this.getDocument(id);
    if (document?.storageMode === 'backend' && document.remoteRevision) await this.request(`/api/documents/${encodeURIComponent(id)}/`, { method: 'DELETE' });
    await transact('documents', 'readwrite', s => s.delete(id));
  }
  async saveManualQuote(value, existing) {
    const now = new Date().toISOString();
    let quote = { ...existing, ...value, id: existing?.id || crypto.randomUUID(), storageMode: existing?.storageMode || this.mode, createdAt: existing?.createdAt || now, updatedAt: now };
    if (quote.storageMode === 'backend') {
      const response = await this.request(`/api/manual-quotes/${existing ? `${encodeURIComponent(quote.id)}/` : ''}`, { method: existing ? 'PATCH' : 'POST', body: JSON.stringify(quote) });
      quote = { ...response.quote, storageMode: 'backend' };
    }
    await transact('manualQuotes', 'readwrite', s => s.put(quote));
    return quote;
  }
  async deleteManualQuote(quote) {
    if (quote.storageMode === 'backend') await this.request(`/api/manual-quotes/${encodeURIComponent(quote.id)}/`, { method: 'DELETE' });
    await transact('manualQuotes', 'readwrite', s => s.delete(quote.id));
  }
  async restoreBackup(payload, dryRun = false) {
    if (this.mode === 'backend') {
      try {
        const res = await this.request(`/api/backup/restore/${dryRun ? '?dry_run=1' : ''}`, {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        if (!dryRun) {
          await this.listDocuments();
          await this.listManualQuotes();
          await this.listSources();
        }
        return res.summary;
      } catch (error) {
        if (error.status && error.status >= 400 && error.status < 500) throw error;
        // Fallback to browser restore only when backend is unreachable
      }
    }
    return this.restoreBackupBrowser(payload, dryRun);
  }
  async restoreBackupBrowser(payload, dryRun = false) {
    if (!payload || typeof payload !== 'object' || ![1, 2, 3].includes(payload.version)) {
      throw new Error('Unsupported backup format.');
    }
    const summary = {
      added: { books: 0, captures: 0, sources: 0, manualQuotes: 0, documents: 0 },
      unchanged: { books: 0, captures: 0, sources: 0, manualQuotes: 0, documents: 0 },
      conflicts: { documents: 0 },
    };
    const existingBooks = new Map((await transact('books', 'readonly', s => s.getAll())).map(b => [String(b.id), b]));
    const existingDocs = new Map((await transact('documents', 'readonly', s => s.getAll())).map(d => [String(d.id), d]));
    const existingQuotes = new Map((await transact('manualQuotes', 'readonly', s => s.getAll())).map(q => [String(q.id), q]));
    const existingSources = new Map((await transact('sources', 'readonly', s => s.getAll())).map(s => [String(s.id), s]));

    for (const src of payload.sources || []) {
      if (!src?.id || !src?.title) continue;
      if (existingSources.has(String(src.id))) summary.unchanged.sources++;
      else {
        summary.added.sources++;
        if (!dryRun) await transact('sources', 'readwrite', s => s.put({ ...src, storageMode: 'browser' }));
      }
    }
    for (const book of payload.books || []) {
      if (!book?.id || !book?.title) continue;
      if (existingBooks.has(String(book.id))) {
        summary.unchanged.books++;
      } else {
        summary.added.books++;
        summary.added.captures += Array.isArray(book.notes) ? book.notes.length : 0;
        if (!dryRun) await transact('books', 'readwrite', s => s.put({ ...book, hasPdf: false, pdfUrl: '', storageMode: 'browser' }));
      }
    }
    for (const mq of payload.manualQuotes || []) {
      if (!mq?.id || !mq?.quote) continue;
      if (existingQuotes.has(String(mq.id))) summary.unchanged.manualQuotes++;
      else {
        summary.added.manualQuotes++;
        if (!dryRun) await transact('manualQuotes', 'readwrite', s => s.put({ ...mq, storageMode: 'browser' }));
      }
    }
    for (const doc of payload.documents || []) {
      if (!doc?.id || !doc?.content) continue;
      const prev = existingDocs.get(String(doc.id));
      if (!prev) {
        summary.added.documents++;
        if (!dryRun) await transact('documents', 'readwrite', s => s.put({ ...doc, storageMode: 'browser', dirty: false }));
      } else if (prev.title === doc.title && JSON.stringify(prev.content) === JSON.stringify(doc.content)) {
        summary.unchanged.documents++;
      } else {
        summary.conflicts.documents++;
        if (!dryRun) {
          const copyId = crypto.randomUUID();
          await transact('documents', 'readwrite', s => s.put({ ...doc, id: copyId, title: `${doc.title || 'Untitled document'} (restored copy)`, storageMode: 'browser', dirty: false }));
        }
      }
    }
    return summary;
  }
  async migrateProjects(quotes) {
    let projects;
    try { projects = JSON.parse(localStorage.getItem('quotebook-assignment-projects-v1') || '[]'); } catch { return; }
    if (!Array.isArray(projects)) return;
    const quoteMap = new Map(quotes.map(q => [quoteKey(q), q]));
    for (const project of projects.filter(p => p?.id && p?.name)) {
      const marker = `project:${project.id}`;
      if (await transact('writingMeta', 'readonly', s => s.get(marker))) continue;
      const content = (Array.isArray(project.quoteRefs) ? project.quoteRefs : []).map(value => {
        const ref = value || {};
        const key = `pdf:${ref.bookId}:${ref.quoteId}`;
        const quote = quoteMap.get(key);
        return { type: 'sourcedQuote', attrs: quote ? sourceSnapshot(quote) : { key, kind: 'pdf', bookId: String(ref.bookId || ''), quoteId: String(ref.quoteId || ''), quote: '[Source no longer available]', sourceTitle: 'Missing source', author: '', page: null, note: '', missing: true } };
      });
      content.push({ type: 'paragraph' });
      // Document creation is idempotent even if a tab closes before its marker is written.
      await this.createDocument(project.name, { type: 'doc', content }, project.id);
      await transact('writingMeta', 'readwrite', s => s.put({ id: marker, documentId: project.id }));
    }
  }
}

export function quoteMatches(quote, query, source, tag) {
  const sourceId = quote.kind === 'pdf' ? `pdf:${quote.bookId}` : `manual:${quote.sourceTitle || ''}`;
  return (!source || sourceId === source) && (!tag || (quote.tags || []).includes(tag)) &&
    `${quote.quote} ${quote.note || ''} ${quote.sourceTitle} ${quote.author} ${quote.page || ''} ${(quote.tags || []).join(' ')}`.toLowerCase().includes(query.trim().toLowerCase());
}

export function sourceOptions(records) {
  return [...new Map(records.map(q => [q.kind === 'pdf' ? `pdf:${q.bookId}` : `manual:${q.sourceTitle || ''}`, q.sourceTitle || 'Untitled source'])).entries()]
    .sort((a, b) => a[1].localeCompare(b[1]));
}
