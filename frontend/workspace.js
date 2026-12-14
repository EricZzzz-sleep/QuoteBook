import { WritingStore, normalizeQuotes, quoteKey, citation, sourceSnapshot, documentText, documentMarkdown, transact, quoteMatches, sourceOptions, buildCitationIndex, buildBookCitationMap } from './writing-store.js';
import { openPdfDocument, renderPdfPage } from './pdf-view.js';
import { escapeHtml as html, safeFileName as fileName } from './lib/util.js';

const $ = selector => document.querySelector(selector);
let bridge, store, quotes = [], books = [], sources = [], documentsCache = [], citationIndex = new Map(), bookCitationMap = new Map(), editorController;
let resolveReady;
const readyPromise = new Promise(resolve => { resolveReady = resolve; });

export function getCitationIndex() { return citationIndex; }
export function getBookCitationMap() { return bookCitationMap; }
export function getDocumentsCache() { return documentsCache; }
export function getAllNormalizedQuotes() { return quotes; }
export function getSourcesCache() { return sources; }

function download(name, text, type = 'text/markdown') { bridge.downloadTextFile(name, text, type); }
function status(error) { bridge.showStatus(error.message || 'Please try again.', 'error'); }

export async function initializeWorkspace(context, loadedBooks) {
  bridge = context;
  store = new WritingStore(context.apiBase);
  documentsCache = await store.initialize();
  citationIndex = buildCitationIndex(documentsCache);
  bookCitationMap = buildBookCitationMap(documentsCache);
  await loadQuotes(loadedBooks);
  await store.migrateProjects(quotes);
  if (document.body.dataset.page === 'editor') {
    const { mountEditor } = await import('./assets/editor.bundle.js');
    editorController = await mountEditor({
      store,
      getQuotes: () => quotes,
      getBooks: () => books,
      getSources: () => sources,
      reloadQuotes: loadQuotes,
      editQuote: openQuoteDialog,
      pdfView: { openPdfDocument, renderPdfPage },
      download,
      html,
      fileName,
      showStatus: bridge.showStatus,
    });
  }
  await renderDesk();
  renderLibrary();
  resolveReady();
  // Imported projects also get their durable backend copies without waiting for an editor visit.
  for (const document of await transact('documents', 'readonly', s => s.getAll())) {
    if (document.dirty && document.id !== editorController?.id) store.flushDocument(document.id).catch(() => {});
  }
}

async function loadQuotes(loadedBooks) {
  books = loadedBooks || await bridge.getSavedBooks();
  sources = await store.listSources();
  quotes = normalizeQuotes(books, await store.listManualQuotes());
  return quotes;
}

export async function refreshWorkspace(loadedBooks) {
  if (!store) return;
  documentsCache = await store.listDocuments();
  citationIndex = buildCitationIndex(documentsCache);
  bookCitationMap = buildBookCitationMap(documentsCache);
  await loadQuotes(loadedBooks);
  await renderDesk();
  renderLibrary();
  editorController?.refreshSources();
}

function humanDate(date) {
  return new Date(date).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

async function renderDesk() {
  const list = $('[data-documents]');
  if (!list) return;
  const documents = await store.listDocuments();
  const search = $('[data-document-search]');
  const render = () => {
    const query = (search?.value || '').trim().toLowerCase();
    const matches = documents.filter(doc => `${doc.title} ${documentText(doc.content)}`.toLowerCase().includes(query));
    $('[data-document-count]').textContent = `${documents.length} ${documents.length === 1 ? 'document' : 'documents'}`;
    list.innerHTML = matches.length ? matches.map(doc => `
      <article class="document-row">
        <a class="document-open" href="editor.html?id=${encodeURIComponent(doc.id)}">
          <span class="document-mark" aria-hidden="true">¶</span>
          <div><h2>${html(doc.title)}</h2><p>${html(documentText(doc.content).slice(0, 140) || 'A blank page, ready for your thoughts.')}</p>
          <span class="document-meta">Edited ${html(humanDate(doc.updatedAt))}${doc.dirty ? ' · Saved on this device; server sync pending' : ''}</span></div>
          <span class="document-arrow" aria-hidden="true">↗</span>
        </a>
        <button class="ghost-action" data-rename-document="${html(doc.id)}" aria-label="Rename ${html(doc.title)}">Rename</button>
        <button class="ghost-action" data-delete-document="${html(doc.id)}" aria-label="Delete ${html(doc.title)}">Delete</button>
      </article>`).join('') : `<div class="writing-empty"><span class="writing-empty-mark" aria-hidden="true">¶</span><h2>${query ? 'No matching documents.' : 'A thought is a place to start.'}</h2><p>${query ? 'Try a different word or title.' : 'Write a note, gather a few passages, or begin a draft. Your sources can join you along the way.'}</p>${query ? '' : '<button class="primary-action" data-new-document>Write your first note <span aria-hidden="true">↗</span></button>'}</div>`;
  };
  search.oninput = render;
  render();
}

function renderLibrary() {
  const list = $('[data-quote-library]');
  if (!list) return;
  const search = $('[data-library-search]'), source = $('[data-library-source]'), tag = $('[data-library-tag]');
  const oldSource = source.value, oldTag = tag.value || new URLSearchParams(location.search).get('keyword') || '';
  source.innerHTML = '<option value="">All sources</option>' + sourceOptions(quotes).map(([id, title]) => `<option value="${html(id)}">${html(title)}</option>`).join('');
  tag.innerHTML = '<option value="">All keywords</option>' + [...new Set(quotes.flatMap(q => q.tags || []))].sort().map(t => `<option>${html(t)}</option>`).join('');
  source.value = oldSource; tag.value = oldTag;
  if (source.selectedIndex < 0) source.value = '';
  if (tag.selectedIndex < 0) tag.value = '';
  const render = () => {
    const visible = quotes.filter(q => quoteMatches(q, search.value, source.value, tag.value));
    $('[data-library-count]').textContent = `${visible.length} ${visible.length === 1 ? 'quote' : 'quotes'}`;
    list.innerHTML = visible.length ? visible.map(q => {
      const refs = citationIndex.get(quoteKey(q)) || [];
      const citedInHtml = refs.length
        ? `<div class="cited-in-list" data-cited-in><span class="cited-in-label">Cited in:</span> ${refs.map(r => `<a class="cited-in-link" href="editor.html?id=${encodeURIComponent(r.documentId)}">${html(r.title)}</a>`).join(' ')}</div>`
        : '';
      return `
      <article class="library-quote">
        <div class="quote-card-topline"><span class="source-citation"><span class="swatch-dot ${html(q.color || 'cover-teal')}" aria-hidden="true"></span>${html(citation(q))}</span><span class="note-type">${q.kind === 'pdf' ? 'PDF passage' : 'Pasted passage'}</span></div>
        <blockquote>${html(q.quote)}</blockquote>
        ${q.note ? `<p class="quote-annotation">${html(q.note)}</p>` : ''}
        ${citedInHtml}
        <div class="quote-footer"><div class="quote-keywords">${(q.tags || []).map(tag => `<button class="keyword-chip" data-filter-library-tag="${html(tag)}">#${html(tag)}</button>`).join('')}</div>
        <div class="quote-actions">${q.kind === 'pdf' ? `<a class="text-link" href="reader.html?id=${encodeURIComponent(q.bookId)}&page=${encodeURIComponent(q.page || 1)}&mode=quotes">Open page ↗</a>` : ''}
        <button class="ghost-action" data-edit-quote-key="${html(quoteKey(q))}">Edit</button><button class="ghost-action" data-delete-library-quote="${html(quoteKey(q))}">Delete</button></div></div>
      </article>`;
    }).join('') : `<div class="writing-empty"><span class="writing-empty-mark" aria-hidden="true">“</span><h2>${quotes.length ? 'No matching passages.' : 'Words worth keeping.'}</h2><p>${quotes.length ? 'Try another keyword or source.' : 'Paste a quote from anywhere, or select a passage in a PDF. Add a thought of your own and bring it into your next draft.'}</p>${quotes.length ? '' : '<button class="primary-action" data-new-quote>Add your first quote</button>'}</div>`;
  };
  search.oninput = render; source.onchange = render; tag.onchange = render;
  list.onclick = event => { const button = event.target.closest('[data-filter-library-tag]'); if (button) { tag.value = button.dataset.filterLibraryTag; render(); } };
  render();
}

export function openQuoteDialog(existing = null) {
  return new Promise(resolve => {
    const previousFocus = document.activeElement;
    const dialog = document.createElement('dialog');
    dialog.className = 'writing-dialog';
    dialog.setAttribute('aria-labelledby', 'quote-dialog-title');
    dialog.innerHTML = `<form class="quote-edit-form">
      <div class="section-header"><div><p class="eyebrow">Your quote library</p><h2 id="quote-dialog-title">${existing ? 'Edit passage' : 'Keep a passage'}</h2></div><button class="dialog-close" type="button" aria-label="Close quote editor" data-cancel>×</button></div>
      <label class="field-label"><span>Quote</span><textarea class="field-input quote-input" name="quote" rows="4" required></textarea></label>
      <label class="field-label"><span>Your note <small>(optional)</small></span><textarea class="field-input" name="note" rows="3" placeholder="What does this make you think of?"></textarea></label>
      <div class="quote-source-fields"><label class="field-label"><span>Source title <small>(optional)</small></span><input class="field-input" name="sourceTitle" maxlength="160" ${existing?.kind === 'pdf' ? 'readonly' : ''}></label>
      <label class="field-label"><span>Author <small>(optional)</small></span><input class="field-input" name="author" maxlength="120" ${existing?.kind === 'pdf' ? 'readonly' : ''}></label></div>
      <div class="quote-source-fields"><label class="field-label"><span>Keywords <small>(comma separated)</small></span><input class="field-input" name="tags" placeholder="memory, language, place"></label>
      <label class="field-label"><span>Page ${existing?.kind === 'pdf' ? '' : '<small>(optional)</small>'}</span><input class="field-input" type="number" name="page" min="1" step="1" ${existing?.kind === 'pdf' ? `required max="${existing.totalPages}"` : ''}></label></div>
      <p class="form-error" role="alert" hidden></p><p class="dialog-help">Quotes already in your drafts keep their text until you choose to update them.</p>
      <div class="modal-actions"><button class="ghost-action" type="button" data-cancel>Cancel</button><button class="primary-action" type="submit">Save quote</button></div></form>`;
    document.body.append(dialog);
    const form = dialog.querySelector('form');
    for (const key of ['quote', 'note', 'sourceTitle', 'author', 'page']) form.elements[key].value = existing?.[key] || '';
    form.elements.tags.value = (existing?.tags || []).join(', ');
    let result = null;
    dialog.querySelectorAll('[data-cancel]').forEach(button => button.onclick = () => dialog.close());
    dialog.addEventListener('close', () => {
      dialog.remove();
      const focusTarget = previousFocus?.isConnected ? previousFocus : $('[data-source-pane].is-open [data-source-search]') || $('[data-new-quote]') || $('.ProseMirror');
      focusTarget?.focus();
      resolve(result);
    }, { once: true });
    form.onsubmit = async event => {
      event.preventDefault();
      const submit = form.querySelector('[type=submit]');
      submit.disabled = true;
      const errorSlot = form.querySelector('.form-error'); errorSlot.hidden = true;
      const value = Object.fromEntries(['quote', 'note', 'sourceTitle', 'author'].map(key => [key, form.elements[key].value.trim()]));
      value.tags = [...new Set(form.elements.tags.value.split(',').map(t => t.trim().slice(0, 32)).filter(Boolean))].slice(0, 8);
      value.page = form.elements.page.value ? Number(form.elements.page.value) : null;
      try {
        if (!value.quote) throw new Error('Enter a passage to keep.');
        if (existing?.kind === 'pdf') {
          const book = await bridge.getBook(existing.bookId);
          if (!book) throw new Error('This PDF is no longer on your shelf.');
          const changes = { quote: value.quote, note: value.note, page: value.page, tags: value.tags };
          let updated;
          if (existing.storageMode === 'backend') {
            const response = await store.request(`/api/books/${encodeURIComponent(existing.bookId)}/captures/${encodeURIComponent(existing.id)}/`, { method: 'PATCH', body: JSON.stringify(changes) });
            updated = response.book;
          } else {
            if (!book.notes.some(q => q.id === existing.id)) throw new Error('This quote has been removed.');
            book.notes = book.notes.map(q => q.id === existing.id ? { ...q, ...changes, updatedAt: new Date().toISOString() } : q);
            book.updatedAt = new Date().toISOString();
            await bridge.saveBook(book); updated = book;
          }
          window.dispatchEvent(new CustomEvent('reading-tracker:quote-updated', { detail: { bookId: existing.bookId, book: updated } }));
          result = { ...existing, ...changes };
        } else result = { ...await store.saveManualQuote(value, existing), kind: 'manual' };
        await refreshWorkspace();
        if (document.body.dataset.page === 'quotes') await bridge.refreshCurrentPage();
        dialog.close();
      } catch (error) { errorSlot.textContent = error.message; errorSlot.hidden = false; submit.disabled = false; }
    };
    dialog.showModal(); form.elements.quote.focus();
  });
}

async function exportBackup() {
  const old = JSON.parse(bridge.getNotebookBackupJson(await bridge.getSavedBooks()));
  old.version = 3;
  old.sources = await store.listSources();
  old.documents = await transact('documents', 'readonly', s => s.getAll());
  old.manualQuotes = await store.listManualQuotes();
  old.note = 'Contains documents, quote snapshots, captures, manual quotes, sources, and reading metadata. PDF files are not included.';
  download('quotebook-backup.json', JSON.stringify(old, null, 2), 'application/json');
}

function openRestoreDialog() {
  const dialog = document.createElement('dialog');
  dialog.className = 'writing-dialog';
  dialog.setAttribute('aria-labelledby', 'restore-dialog-title');
  dialog.innerHTML = `<form class="restore-form">
    <div class="section-header"><div><p class="eyebrow">Notebook backup</p><h2 id="restore-dialog-title">Restore backup</h2></div><button class="dialog-close" type="button" aria-label="Close restore dialog" data-cancel>×</button></div>
    <p class="dialog-help">Choose a QuoteBook backup file (.json). Existing documents with different content are never overwritten—both versions are kept.</p>
    <label class="field-label"><span>Backup JSON file</span><input class="field-input" type="file" name="backupFile" accept="application/json,.json" required></label>
    <div class="restore-preview" data-restore-preview hidden></div>
    <p class="form-error" role="alert" hidden></p>
    <div class="modal-actions">
      <a class="ghost-action link-action" href="api/backup/full.zip" download="quotebook-full-backup.zip">Download full ZIP</a>
      <button class="ghost-action" type="button" data-cancel>Cancel</button>
      <button class="primary-action" type="submit" disabled>Restore notebook</button>
    </div>
  </form>`;
  document.body.append(dialog);
  const fileInput = dialog.querySelector('input[type=file]');
  const previewSlot = dialog.querySelector('[data-restore-preview]');
  const errorSlot = dialog.querySelector('.form-error');
  const submitBtn = dialog.querySelector('[type=submit]');
  let parsedPayload = null;

  dialog.querySelectorAll('[data-cancel]').forEach(btn => { btn.onclick = () => dialog.close(); });
  dialog.addEventListener('close', () => dialog.remove(), { once: true });

  fileInput.onchange = async () => {
    errorSlot.hidden = true;
    previewSlot.hidden = true;
    submitBtn.disabled = true;
    parsedPayload = null;
    const file = fileInput.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      parsedPayload = JSON.parse(text);
      const summary = await store.restoreBackup(parsedPayload, true);
      const added = summary.added || {};
      const conflicts = summary.conflicts?.documents || 0;
      previewSlot.innerHTML = `<p><strong>Ready to restore:</strong> ${added.documents || 0} documents, ${added.books || 0} books, ${added.captures || 0} PDF quotes, ${added.manualQuotes || 0} manual quotes.${conflicts ? ` <strong>${conflicts} document conflict(s)</strong> will be saved as restored copies.` : ''}</p>`;
      previewSlot.hidden = false;
      submitBtn.disabled = false;
    } catch (error) {
      errorSlot.textContent = error.message || 'Invalid backup file.';
      errorSlot.hidden = false;
    }
  };

  dialog.querySelector('form').onsubmit = async event => {
    event.preventDefault();
    if (!parsedPayload) return;
    submitBtn.disabled = true;
    errorSlot.hidden = true;
    try {
      await store.restoreBackup(parsedPayload, false);
      await bridge.refreshCurrentPage();
      bridge.showStatus('Backup restored.');
      dialog.close();
    } catch (error) {
      errorSlot.textContent = error.message || 'Restore failed.';
      errorSlot.hidden = false;
      submitBtn.disabled = false;
    }
  };

  dialog.showModal();
}

function renameDocument(id) {
  const dialog = document.createElement('dialog'); dialog.className = 'writing-dialog small-dialog';
  dialog.setAttribute('aria-labelledby', 'rename-title');
  dialog.innerHTML = '<form><h2 id="rename-title">Name this document</h2><label class="field-label"><span>Title</span><input class="field-input" name="title" maxlength="160" required></label><p class="form-error" role="alert" hidden></p><div class="modal-actions"><button class="ghost-action" type="button">Cancel</button><button class="primary-action" type="submit">Save title</button></div></form>';
  document.body.append(dialog);
  store.getDocument(id).then(doc => {
    if (!doc) { dialog.remove(); return; }
    dialog.querySelector('input').value = doc.title;
    dialog.showModal();
    dialog.querySelector('input').select();
  });
  dialog.querySelector('[type=button]').onclick = () => dialog.close();
  dialog.onclose = () => dialog.remove();
  dialog.querySelector('form').onsubmit = async event => {
    event.preventDefault();
    try { await store.stageDocument(id, { title: dialog.querySelector('input').value.trim() || 'Untitled document' });
      store.flushDocument(id).catch(() => {}); dialog.close(); await renderDesk();
    } catch (error) { const slot = dialog.querySelector('.form-error'); slot.hidden = false; slot.textContent = error.message; }
  };
}

// Synchronously bind delegated actions on module load so early clicks before init() completes are never dropped.
document.addEventListener('click', async event => {
  const button = event.target.closest('[data-new-document], [data-new-quote], [data-edit-quote-key], [data-delete-library-quote], [data-delete-document], [data-rename-document], [data-backup-writing], [data-restore-writing], [data-export-library]');
  if (!button) return;
  event.preventDefault();
  await readyPromise;
  try {
    if (button.matches('[data-new-document]')) {
      button.disabled = true;
      const doc = await store.createDocument();
      if (editorController) await editorController.navigate(`editor.html?id=${encodeURIComponent(doc.id)}`);
      else location.href = `editor.html?id=${encodeURIComponent(doc.id)}`;
    } else if (button.matches('[data-new-quote]')) await openQuoteDialog();
    else if (button.dataset.editQuoteKey) {
      await loadQuotes();
      const quote = quotes.find(q => quoteKey(q) === button.dataset.editQuoteKey);
      if (!quote) throw new Error('This quote is no longer available.');
      await openQuoteDialog(quote);
    } else if (button.dataset.deleteLibraryQuote) {
      const quote = quotes.find(q => quoteKey(q) === button.dataset.deleteLibraryQuote);
      if (!quote || !confirm('Delete this library quote? Copies already in your drafts will be kept.')) return;
      if (quote.kind === 'manual') await store.deleteManualQuote(quote);
      else if (quote.storageMode === 'backend') await store.request(`/api/books/${encodeURIComponent(quote.bookId)}/captures/${encodeURIComponent(quote.id)}/`, { method: 'DELETE' });
      else {
        const book = await bridge.getBook(quote.bookId);
        book.notes = book.notes.filter(q => q.id !== quote.id);
        book.updatedAt = new Date().toISOString();
        await bridge.saveBook(book);
      }
      await refreshWorkspace();
    } else if (button.dataset.deleteDocument) {
      if (!confirm('Delete this document? Your library quotes will be kept.')) return;
      await store.deleteDocument(button.dataset.deleteDocument); await renderDesk();
    } else if (button.dataset.renameDocument) renameDocument(button.dataset.renameDocument);
    else if (button.matches('[data-backup-writing]')) await exportBackup();
    else if (button.matches('[data-restore-writing]')) openRestoreDialog();
    else if (button.matches('[data-export-library]')) {
      const content = { type: 'doc', content: quotes.flatMap(q => [
        { type: 'sourcedQuote', attrs: sourceSnapshot(q) },
        ...(q.note ? [{ type: 'paragraph', content: [{ type: 'text', text: `Note: ${q.note}` }] }] : []),
        ...((q.tags || []).length ? [{ type: 'paragraph', content: [{ type: 'text', text: `Keywords: ${q.tags.join(', ')}` }] }] : []),
      ]) };
      download('quotebook-quotes.md', documentMarkdown({ title: 'Quote library', content }));
    }
  } catch (error) { button.disabled = false; status(error); }
});
