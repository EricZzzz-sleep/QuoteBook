const DATABASE = 'reading-tracker';
const VERSION = 5;
const STORES = ['books', 'documents', 'manualQuotes', 'writingMeta', 'ocrCache', 'sources', 'synthesisClusters', 'pageText'];
const OCR_CACHE_LIMIT = 200;
let databasePromise;

export const SOURCE_COLORS = ['cover-teal', 'cover-gold', 'cover-coral', 'cover-plum', 'cover-slate'];

const positiveInt = (value, fallback = 1) => {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
// Backups are untrusted input: whitelist the fields that reach markup.
function sanitizeRestoredBook(book) {
  const totalPages = positiveInt(book.totalPages);
  const coverImage = typeof book.coverImage === 'string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(book.coverImage) ? book.coverImage : '';
  return {
    ...book,
    id: String(book.id),
    title: String(book.title).slice(0, 160),
    author: typeof book.author === 'string' ? book.author.slice(0, 120) : '',
    color: SOURCE_COLORS.includes(book.color) ? book.color : 'cover-teal',
    cover: typeof book.cover === 'string' ? book.cover.slice(0, 12) : 'PDF',
    coverImage,
    totalPages,
    currentPage: Math.min(positiveInt(book.currentPage), totalPages),
    notes: Array.isArray(book.notes) ? book.notes.filter(n => n && typeof n === 'object' && typeof n.quote === 'string') : [],
    hasPdf: false,
    pdfUrl: '',
    storageMode: 'browser',
  };
}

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

export async function savePageText(bookId, pageNumber, text) {
  const cleaned = String(text || '').replace(/\s+/g, ' ').trim();
  if (!bookId || !cleaned) return;
  const id = `${bookId}:${pageNumber}`;
  try {
    await transact('pageText', 'readwrite', s => s.put({ id, bookId: String(bookId), page: Number(pageNumber), text: cleaned, updatedAt: Date.now() }));
  } catch {
    // Ignore storage quota issues for page text cache
  }
}

export async function searchPageText(query, bookId = null) {
  const needle = String(query || '').trim().toLowerCase();
  if (!needle) return [];
  try {
    const all = await transact('pageText', 'readonly', s => s.getAll());
    return all
      .filter(entry => (!bookId || String(entry.bookId) === String(bookId)) && String(entry.text || '').toLowerCase().includes(needle))
      .slice(0, 30)
      .map(entry => {
        const lower = entry.text.toLowerCase();
        const idx = lower.indexOf(needle);
        const start = Math.max(0, idx - 40);
        const end = Math.min(entry.text.length, idx + needle.length + 60);
        return { bookId: entry.bookId, page: entry.page, snippet: entry.text.slice(start, end) };
      });
  } catch {
    return [];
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

export function hasInlineCitation(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.type === 'inlineCitation') return true;
  return Array.isArray(node.content) && node.content.some(hasInlineCitation);
}

export function buildCitationIndex(documents) {
  const index = new Map();
  for (const doc of documents || []) {
    if (!doc?.id || !doc?.content) continue;
    // One backlink per quote per document; a block quote wins over an inline cite.
    const seen = new Map();
    const walk = (node) => {
      if (!node || typeof node !== 'object') return;
      if (node.type === 'sourcedQuote' && node.attrs?.key) {
        seen.set(node.attrs.key, 'block');
      } else if (node.type === 'inlineCitation' && Array.isArray(node.attrs?.items)) {
        for (const item of node.attrs.items) {
          if (item?.key && !seen.has(item.key)) seen.set(item.key, 'inline');
        }
      }
      if (Array.isArray(node.content)) node.content.forEach(walk);
    };
    walk(doc.content);
    for (const [key, type] of [...seen].sort(([a], [b]) => a.localeCompare(b))) {
      if (!index.has(key)) index.set(key, []);
      index.get(key).push({ documentId: String(doc.id), title: doc.title || 'Untitled document', type });
    }
  }
  return index;
}

export function buildBookCitationMap(documents) {
  const map = new Map();
  for (const doc of documents || []) {
    if (!doc?.id || !doc?.content) continue;
    const bookIds = new Set();
    const walk = (node) => {
      if (!node || typeof node !== 'object') return;
      if (node.type === 'sourcedQuote' && node.attrs?.bookId) bookIds.add(String(node.attrs.bookId));
      else if (node.type === 'inlineCitation' && Array.isArray(node.attrs?.items)) {
        for (const item of node.attrs.items) {
          if (item?.bookId) bookIds.add(String(item.bookId));
        }
      }
      if (Array.isArray(node.content)) node.content.forEach(walk);
    };
    walk(doc.content);
    for (const bid of bookIds) {
      if (!map.has(bid)) map.set(bid, []);
      map.get(bid).push({ documentId: String(doc.id), title: doc.title || 'Untitled document' });
    }
  }
  return map;
}

function shortAuthor(author, sourceTitle) {
  const clean = String(author || '').trim();
  if (clean) {
    const parts = clean.split(/\s+/);
    return parts.length > 1 ? parts[parts.length - 1] : clean;
  }
  const title = String(sourceTitle || 'Source').trim();
  return title.length > 22 ? `${title.slice(0, 20).trimEnd()}…` : title;
}

export function formatInlinePillLabel(items) {
  const parts = (items || []).map(item => {
    const who = shortAuthor(item.author, item.sourceTitle);
    const pagePart = item.page ? `, p. ${item.page}` : '';
    return `${who}${pagePart}`;
  });
  return `[${parts.join('; ')}]`;
}

function collectCitedSources(content, books = [], sources = []) {
  const bookById = new Map((books || []).map(b => [String(b.id), b]));
  const sourceByKey = new Map((sources || []).map(s => [`${s.title}||${s.author || ''}`, s]));
  const cited = new Map();

  const addItem = (item) => {
    if (!item) return;
    const sid = item.bookId ? `pdf:${item.bookId}` : `manual:${item.sourceTitle || ''}||${item.author || ''}`;
    if (cited.has(sid)) return;
    const book = item.bookId ? bookById.get(String(item.bookId)) : null;
    const src = !book ? sourceByKey.get(`${item.sourceTitle || ''}||${item.author || ''}`) : null;
    const meta = book || src || {};
    cited.set(sid, {
      id: sid,
      title: meta.title || item.sourceTitle || 'Untitled source',
      author: meta.author || item.author || '',
      year: meta.year || item.year || '',
      publisher: meta.publisher || '',
      place: meta.place || '',
      edition: meta.edition || '',
      translator: meta.translator || '',
      containerTitle: meta.containerTitle || '',
      url: meta.url || '',
      doi: meta.doi || '',
    });
  };

  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'sourcedQuote') addItem(node.attrs);
    else if (node.type === 'inlineCitation' && Array.isArray(node.attrs?.items)) {
      node.attrs.items.forEach(addItem);
    }
    if (Array.isArray(node.content)) node.content.forEach(walk);
  };
  walk(content);
  return [...cited.values()].sort((a, b) => (a.author || a.title).localeCompare(b.author || b.title));
}

// Unique BibTeX keys: smith2010, smith2010a, smith2010b … (also used for APA-style disambiguation).
function bibtexKeys(citedSources) {
  const counts = new Map();
  const base = citedSources.map(src => `${shortAuthor(src.author, src.title).toLowerCase().replace(/[^a-z0-9]/g, '') || 'source'}${src.year || 'nd'}`);
  base.forEach(key => counts.set(key, (counts.get(key) || 0) + 1));
  const seen = new Map();
  return base.map(key => {
    if (counts.get(key) === 1) return key;
    const index = seen.get(key) || 0;
    seen.set(key, index + 1);
    return `${key}${String.fromCharCode(97 + (index % 26))}${index >= 26 ? Math.floor(index / 26) : ''}`;
  });
}

function formatReferenceEntry(src, style, key = '') {
  const author = src.author || 'Unknown author';
  const year = src.year || 'n.d.';
  const pub = [src.place, src.publisher].filter(Boolean).join(': ');
  if (style === 'apa') {
    return `- ${author} (${year}). *${src.title}*.${src.publisher ? ` ${src.publisher}.` : ''}${src.doi ? ` https://doi.org/${src.doi}` : src.url ? ` ${src.url}` : ''}`;
  }
  if (style === 'mla') {
    return `- ${author}. *${src.title}*.${src.publisher ? ` ${src.publisher},` : ''} ${year}.`;
  }
  if (style === 'chicago') {
    return `- ${author}. ${year}. *${src.title}*.${pub ? ` ${pub}.` : ''}`;
  }
  if (style === 'bibtex') {
    const fields = [
      `  title = {${src.title}}`,
      src.author ? `  author = {${src.author}}` : '',
      src.year ? `  year = {${src.year}}` : '',
      src.publisher ? `  publisher = {${src.publisher}}` : '',
      src.url ? `  url = {${src.url}}` : '',
      src.doi ? `  doi = {${src.doi}}` : '',
    ].filter(Boolean).join(',\n');
    return `@book{${key},\n${fields}\n}`;
  }
  return `- ${[src.title, src.author, src.year ? `(${src.year})` : '', src.publisher].filter(Boolean).join(' · ')}`;
}

export function formatDocumentWithBibliography(document, books = [], sources = [], style = 'markdown') {
  const citedSources = collectCitedSources(document.content, books, sources);
  const missingYearSources = citedSources.filter(s => !s.year).map(s => s.title);

  if (style === 'bibtex') {
    const keys = bibtexKeys(citedSources);
    const bib = citedSources.map((s, i) => formatReferenceEntry(s, 'bibtex', keys[i])).join('\n\n');
    return { text: bib ? `${bib}\n` : '% No cited sources in this document.\n', missingYearSources, citedSources };
  }

  const inlineFormatter = (items) => escapeMarkdown(formatInline(items));
  const formatInline = (items) => {
    if (style === 'apa' || style === 'chicago') {
      return `(${items.map(item => {
        const who = shortAuthor(item.author, item.sourceTitle);
        const yr = item.year || citedSources.find(s => s.title === item.sourceTitle)?.year || 'n.d.';
        return `${who}, ${yr}${item.page ? `, p. ${item.page}` : ''}`;
      }).join('; ')})`;
    }
    if (style === 'mla') {
      return `(${items.map(item => `${shortAuthor(item.author, item.sourceTitle)}${item.page ? ` ${item.page}` : ''}`).join('; ')})`;
    }
    return `(${items.map(item => citation(item)).join('; ')})`;
  };

  let md = documentMarkdown(document, { inlineFormatter });
  if (citedSources.length) {
    const heading = style === 'mla' ? 'Works Cited' : 'References';
    const safe = citedSources.map(src => Object.fromEntries(Object.entries(src).map(([k, v]) => [k, k === 'url' || k === 'doi' ? v : escapeMarkdown(v)])));
    md += `\n## ${heading}\n\n${safe.map(s => formatReferenceEntry(s, style)).join('\n')}\n`;
  }
  return { text: md, missingYearSources, citedSources };
}

const escapeMarkdown = value => String(value || '').replace(/([\\`*_{}\[\]<>#!|])/g, '\\$1');
export function documentMarkdown(document, options = {}) {
  const inlineFormatter = options.inlineFormatter || ((items) => `(${items.map(item => escapeMarkdown(citation(item))).join('; ')})`);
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
      return inlineFormatter(node.attrs?.items || []);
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
    const { timeout = 8000, ...fetchOptions } = options;
    const response = await fetch(this.apiBase + path, { ...fetchOptions, headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(timeout) });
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
  listClusters() { return this.listRecords('synthesisClusters', '/api/clusters/', 'clusters'); }
  getCluster(id) { return transact('synthesisClusters', 'readonly', s => s.get(id)); }
  async saveCluster(value, existing = null) {
    const now = new Date().toISOString();
    const id = existing?.id || crypto.randomUUID();
    const record = {
      ...existing,
      ...value,
      id,
      storageMode: existing?.storageMode || this.mode,
      remoteRevision: existing?.remoteRevision ?? existing?.revision ?? 0,
      localVersion: (existing?.localVersion || 0) + 1,
      dirty: (existing?.storageMode || this.mode) === 'backend',
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };
    await transact('synthesisClusters', 'readwrite', s => s.put(record));
    if (record.storageMode === 'backend') {
      return this.flushCluster(id);
    }
    return record;
  }
  flushCluster(id) {
    const key = `cluster:${id}`;
    if (this.flushes.has(key)) return this.flushes.get(key);
    const promise = this.flushClusterLoop(id).finally(() => this.flushes.delete(key));
    this.flushes.set(key, promise);
    return promise;
  }
  async flushClusterLoop(id) {
    let current;
    while ((current = await this.getCluster(id))?.dirty) {
      const creating = !current.remoteRevision;
      const data = await this.request(`/api/clusters/${creating ? '' : `${encodeURIComponent(id)}/`}`, {
        method: creating ? 'POST' : 'PATCH',
        body: JSON.stringify({
          id,
          title: current.title,
          claimNote: current.claimNote || '',
          tags: current.tags || [],
          items: current.items || [],
          revision: current.remoteRevision,
        }),
      });
      const remote = data.cluster;
      await update('synthesisClusters', id, latest => latest && ({
        ...latest,
        ...remote,
        storageMode: 'backend',
        remoteRevision: remote.revision,
        dirty: latest.localVersion !== current.localVersion,
      }));
    }
    return current;
  }
  async deleteCluster(cluster) {
    if (cluster.storageMode === 'backend' && (cluster.remoteRevision || cluster.revision)) {
      await this.request(`/api/clusters/${encodeURIComponent(cluster.id)}/`, { method: 'DELETE' });
    }
    await transact('synthesisClusters', 'readwrite', s => s.delete(cluster.id));
  }
  getDocument(id) { return transact('documents', 'readonly', s => s.get(id)); }
  async createDocument(title = 'Untitled document', content = emptyContent(), id = crypto.randomUUID()) {
    const now = new Date().toISOString();
    return update('documents', id, current => current || ({ id, title, content, schemaVersion: 1, createdAt: now, updatedAt: now,
      storageMode: this.mode, remoteRevision: 0, localVersion: 1, dirty: this.mode === 'backend' }));
  }
  stageDocument(id, changes) {
    return update('documents', id, current => {
      if (!current) return null;
      const nextContent = changes.content || current.content;
      const schemaVersion = hasInlineCitation(nextContent) ? 2 : 1;
      return { ...current, ...changes, schemaVersion, updatedAt: new Date().toISOString(), localVersion: (current.localVersion || 0) + 1, dirty: current.storageMode === 'backend' };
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
          timeout: 180000,
        });
        if (!dryRun) {
          await this.listDocuments();
          await this.listManualQuotes();
          await this.listSources();
          await this.listClusters();
        }
        return res.summary;
      } catch (error) {
        if (error.status && error.status >= 400 && error.status < 500) throw error;
        // A timeout means the server may still be applying the restore; writing the
        // same backup into the browser as well would create duplicate copies.
        if (error.name === 'TimeoutError' || error.name === 'AbortError') {
          throw new Error('The restore is taking longer than expected. Wait a minute, then reload before trying again.');
        }
        // Fallback to browser restore only when backend is unreachable
      }
    }
    return this.restoreBackupBrowser(payload, dryRun);
  }
  async restoreBackupZip(file, dryRun = false) {
    if (this.mode !== 'backend') throw new Error('Full ZIP backups (with PDFs) can be restored in the desktop app or when QuoteBook runs with its local server.');
    const body = new FormData();
    body.append('archive', file);
    let response;
    try {
      response = await fetch(`${this.apiBase}/api/backup/restore-zip/${dryRun ? '?dry_run=1' : ''}`, { method: 'POST', body, signal: AbortSignal.timeout(15 * 60 * 1000) });
    } catch (error) {
      if (error.name === 'TimeoutError') throw new Error('The restore is taking longer than expected. Wait a minute, then reload before trying again.');
      throw new Error('The notebook server is unavailable.');
    }
    let data;
    try { data = await response.json(); } catch { throw new Error('The notebook server is unavailable.'); }
    if (!response.ok) { const error = new Error(data.error || 'The backup could not be restored.'); error.status = response.status; throw error; }
    if (!dryRun) {
      await this.listDocuments();
      await this.listManualQuotes();
      await this.listSources();
      await this.listClusters();
    }
    return data.summary;
  }
  async restoreBackupBrowser(payload, dryRun = false) {
    if (!payload || typeof payload !== 'object' || ![1, 2, 3].includes(payload.version)) {
      throw new Error('Unsupported backup format.');
    }
    const summary = {
      added: { books: 0, captures: 0, sources: 0, manualQuotes: 0, documents: 0, synthesisClusters: 0 },
      unchanged: { books: 0, captures: 0, sources: 0, manualQuotes: 0, documents: 0, synthesisClusters: 0 },
      conflicts: { captures: 0, manualQuotes: 0, documents: 0, synthesisClusters: 0 },
    };
    const sameText = (a, b) => (a || '') === (b || '');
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
      const prevBook = existingBooks.get(String(book.id));
      if (prevBook) {
        summary.unchanged.books++;
        // Merge captures into the existing book: new ids are added, same id with
        // different text is kept as a second capture rather than dropped.
        const prevNotes = Array.isArray(prevBook.notes) ? prevBook.notes : [];
        const byId = new Map(prevNotes.map(n => [String(n.id), n]));
        const additions = [];
        for (const note of sanitizeRestoredBook(book).notes) {
          const prev = byId.get(String(note.id));
          const same = n => n.quote === note.quote && sameText(n.note, note.note) && Number(n.page) === Number(note.page);
          if (prev && same(prev)) summary.unchanged.captures++;
          else if (prev && prevNotes.some(same)) summary.unchanged.captures++;
          else if (prev) { summary.conflicts.captures++; additions.push({ ...note, id: crypto.randomUUID() }); }
          else { summary.added.captures++; additions.push(note); }
        }
        if (!dryRun && additions.length) await transact('books', 'readwrite', s => s.put({ ...prevBook, notes: [...prevNotes, ...additions] }));
      } else {
        summary.added.books++;
        summary.added.captures += Array.isArray(book.notes) ? book.notes.length : 0;
        if (!dryRun) await transact('books', 'readwrite', s => s.put(sanitizeRestoredBook(book)));
      }
    }
    for (const mq of payload.manualQuotes || []) {
      if (!mq?.id || !mq?.quote) continue;
      const prevQuote = existingQuotes.get(String(mq.id));
      const sameQuote = q => q.quote === mq.quote && sameText(q.note, mq.note) && sameText(q.sourceTitle, mq.sourceTitle) && sameText(q.author, mq.author);
      if (prevQuote && sameQuote(prevQuote)) summary.unchanged.manualQuotes++;
      else if (prevQuote && [...existingQuotes.values()].some(sameQuote)) summary.unchanged.manualQuotes++;
      else if (prevQuote) {
        summary.conflicts.manualQuotes++;
        if (!dryRun) await transact('manualQuotes', 'readwrite', s => s.put({ ...mq, id: crypto.randomUUID(), storageMode: 'browser' }));
      } else {
        summary.added.manualQuotes++;
        if (!dryRun) await transact('manualQuotes', 'readwrite', s => s.put({ ...mq, storageMode: 'browser' }));
      }
    }
    // v1/v2 backups carry legacy assignment projects; convert them to documents
    // exactly like migrateProjects() does for localStorage.
    const docsToRestore = [...(payload.documents || [])];
    const restoredQuotes = normalizeQuotes((payload.books || []).filter(b => b?.id).map(sanitizeRestoredBook), payload.manualQuotes || []);
    for (const project of Array.isArray(payload.projects) ? payload.projects : []) {
      if (!project?.id || !project?.name || docsToRestore.some(d => String(d?.id) === String(project.id))) continue;
      docsToRestore.push({ id: String(project.id), title: String(project.name).slice(0, 160), content: projectContent(project, restoredQuotes) });
    }
    for (const doc of docsToRestore) {
      if (!doc?.id || !doc?.content) continue;
      const prev = existingDocs.get(String(doc.id));
      if (!prev) {
        summary.added.documents++;
        if (!dryRun) await transact('documents', 'readwrite', s => s.put({ ...doc, storageMode: 'browser', dirty: false }));
      } else if (prev.title === doc.title && JSON.stringify(prev.content) === JSON.stringify(doc.content)) {
        summary.unchanged.documents++;
      } else if ([...existingDocs.values()].some(d => d.title === `${doc.title || 'Untitled document'} (restored copy)` && JSON.stringify(d.content) === JSON.stringify(doc.content))) {
        summary.unchanged.documents++;
      } else {
        summary.conflicts.documents++;
        if (!dryRun) {
          const copyId = crypto.randomUUID();
          await transact('documents', 'readwrite', s => s.put({ ...doc, id: copyId, title: `${doc.title || 'Untitled document'} (restored copy)`, storageMode: 'browser', dirty: false }));
        }
      }
    }
    const existingClusters = new Map((await transact('synthesisClusters', 'readonly', s => s.getAll())).map(c => [String(c.id), c]));
    for (const cluster of payload.synthesisClusters || []) {
      if (!cluster?.id || !cluster?.title || !Array.isArray(cluster.items)) continue;
      if (!existingClusters.has(String(cluster.id))) {
        summary.added.synthesisClusters++;
        if (!dryRun) await transact('synthesisClusters', 'readwrite', s => s.put({ ...cluster, storageMode: 'browser', dirty: false }));
      } else {
        summary.unchanged.synthesisClusters++;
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
      // Document creation is idempotent even if a tab closes before its marker is written.
      await this.createDocument(project.name, projectContent(project, quotes, quoteMap), project.id);
      await transact('writingMeta', 'readwrite', s => s.put({ id: marker, documentId: project.id }));
    }
  }
}

function projectContent(project, quotes, quoteMap = new Map(quotes.map(q => [quoteKey(q), q]))) {
  const content = (Array.isArray(project.quoteRefs) ? project.quoteRefs : []).map(value => {
    const ref = value || {};
    const key = `pdf:${ref.bookId}:${ref.quoteId}`;
    const quote = quoteMap.get(key);
    return { type: 'sourcedQuote', attrs: quote ? sourceSnapshot(quote) : { key, kind: 'pdf', bookId: String(ref.bookId || ''), quoteId: String(ref.quoteId || ''), quote: '[Source no longer available]', sourceTitle: 'Missing source', author: '', page: null, note: '', missing: true } };
  });
  content.push({ type: 'paragraph' });
  return { type: 'doc', content };
}

const SEARCH_STOP_WORDS = new Set('a an and are as at be before but by did do does for from had has have in is it its more of on or out than that the their them they this to was were which who why will with you your'.split(' '));
const SEARCH_TOKEN_CACHE = new WeakMap();

function stemSearchWord(word) {
  const stemmed = word.length > 4 ? word.replace(/(?:ing|ed|es|ly|s)$/, '') : word.replace(/s$/, '');
  return stemmed.length > 3 ? stemmed.replace(/([b-df-hj-np-tv-z])\1$/, '$1') : stemmed;
}

function tokenizeSearchText(text) {
  const matches = String(text || '').toLowerCase().match(/[\p{L}\p{N}]+/gu);
  if (!matches) return [];
  const hasHan = /\p{Script=Han}/u.test(text);
  const out = [];
  if (!hasHan) {
    for (const word of matches) {
      if (!SEARCH_STOP_WORDS.has(word)) out.push(stemSearchWord(word));
    }
    return out;
  }
  for (const token of matches) {
    if (!/\p{Script=Han}/u.test(token)) {
      if (!SEARCH_STOP_WORDS.has(token)) out.push(stemSearchWord(token));
      continue;
    }
    for (const part of token.split(/(\p{Script=Han}+)/u)) {
      if (!part) continue;
      if (/\p{Script=Han}/u.test(part)) {
        const chars = Array.from(part);
        if (chars.length === 1) out.push(chars[0]);
        else for (let i = 0; i < chars.length - 1; i++) out.push(chars[i] + chars[i + 1]);
      } else if (!SEARCH_STOP_WORDS.has(part)) {
        out.push(stemSearchWord(part));
      }
    }
  }
  return out;
}

function passesQuoteFilters(quote, source, tag) {
  const sourceId = quote.kind === 'pdf' ? `pdf:${quote.bookId}` : `manual:${quote.sourceTitle || ''}`;
  return (!source || sourceId === source) && (!tag || (quote.tags || []).includes(tag));
}

function quoteSearchIndexEntry(quote) {
  const text = `${quote.quote || ''} ${quote.note || ''} ${quote.sourceTitle || ''} ${quote.author || ''} ${Array.isArray(quote.tags) ? quote.tags.join(' ') : ''}`;
  const cached = SEARCH_TOKEN_CACHE.get(quote);
  if (cached && cached.text === text) return cached;
  const terms = tokenizeSearchText(text);
  const tf = new Map();
  for (const term of terms) tf.set(term, (tf.get(term) || 0) + 1);
  const entry = { text, len: terms.length, tf };
  SEARCH_TOKEN_CACHE.set(quote, entry);
  return entry;
}

export function quoteMatches(quote, query, source, tag) {
  const sourceId = quote.kind === 'pdf' ? `pdf:${quote.bookId}` : `manual:${quote.sourceTitle || ''}`;
  return (!source || sourceId === source) && (!tag || (quote.tags || []).includes(tag)) &&
    `${quote.quote || ''} ${quote.note || ''} ${quote.sourceTitle || ''} ${quote.author || ''} ${quote.page || ''} ${(quote.tags || []).join(' ')}`.toLowerCase().includes(query.trim().toLowerCase());
}

export function rankQuotes(quotes, query = '', source = '', tag = '') {
  if (!Array.isArray(quotes) || !quotes.length) return [];
  const rawQuery = String(query ?? '');
  const trimmed = rawQuery.trim();
  if (!trimmed) return quotes.filter(item => passesQuoteFilters(item, source, tag));

  const exactHits = [];
  const remaining = [];
  for (const item of quotes) {
    if (!passesQuoteFilters(item, source, tag)) continue;
    if (quoteMatches(item, rawQuery, source, tag)) exactHits.push(item);
    else remaining.push(item);
  }

  const queryTerms = [...new Set(tokenizeSearchText(trimmed))];
  if (!queryTerms.length || !remaining.length) return exactHits;

  const totalDocs = exactHits.length + remaining.length;
  const df = new Int32Array(queryTerms.length);
  let totalLen = 0;

  for (const item of exactHits) {
    const doc = quoteSearchIndexEntry(item);
    totalLen += doc.len;
    for (let j = 0; j < queryTerms.length; j++) {
      if (doc.tf.has(queryTerms[j])) df[j]++;
    }
  }

  const candidates = [];
  for (let i = 0; i < remaining.length; i++) {
    const item = remaining[i];
    const doc = quoteSearchIndexEntry(item);
    totalLen += doc.len;
    let matched = 0;
    for (let j = 0; j < queryTerms.length; j++) {
      if (doc.tf.has(queryTerms[j])) {
        df[j]++;
        matched++;
      }
    }
    if (matched * 2 > queryTerms.length) candidates.push({ item, doc, index: i, score: 0 });
  }

  if (!candidates.length) return exactHits;

  const avgLen = totalLen / totalDocs || 1;
  const k1 = 1.2;
  const b = 0.75;
  const idf = new Float64Array(queryTerms.length);
  for (let j = 0; j < queryTerms.length; j++) {
    idf[j] = Math.log(1 + (totalDocs - df[j] + 0.5) / (df[j] + 0.5));
  }

  for (const candidate of candidates) {
    let score = 0;
    const norm = k1 * (1 - b + b * candidate.doc.len / avgLen);
    for (let j = 0; j < queryTerms.length; j++) {
      const tf = candidate.doc.tf.get(queryTerms[j]);
      if (tf) score += idf[j] * (tf * (k1 + 1)) / (tf + norm);
    }
    candidate.score = score;
  }

  candidates.sort((a, b) => b.score - a.score || a.index - b.index);
  return [...exactHits, ...candidates.map(c => c.item)];
}

export function sourceOptions(records) {
  return [...new Map(records.map(q => [q.kind === 'pdf' ? `pdf:${q.bookId}` : `manual:${q.sourceTitle || ''}`, q.sourceTitle || 'Untitled source'])).entries()]
    .sort((a, b) => a[1].localeCompare(b[1]));
}

/** Shorten a passage for a list or card, cutting at a word boundary and marking the cut. */
export function excerpt(text, max = 140) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  if (value.length <= max) return value;
  const cut = value.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:—–-]+$/, '')}…`;
}
