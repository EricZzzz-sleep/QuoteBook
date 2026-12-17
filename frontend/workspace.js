import { WritingStore, normalizeQuotes, quoteKey, citation, sourceSnapshot, documentText, documentMarkdown, transact, quoteMatches, sourceOptions, buildCitationIndex, buildBookCitationMap, searchPageText, excerpt } from './writing-store.js';
import { openPdfDocument, renderPdfPage } from './pdf-view.js';
import { escapeHtml as html, safeFileName as fileName } from './lib/util.js';

const $ = selector => document.querySelector(selector);
let bridge, store, quotes = [], books = [], sources = [], clusters = [], documentsCache = [], citationIndex = new Map(), bookCitationMap = new Map(), editorController;
let resolveReady;
const readyPromise = new Promise(resolve => { resolveReady = resolve; });

export function getCitationIndex() { return citationIndex; }
export function getBookCitationMap() { return bookCitationMap; }
export function getDocumentsCache() { return documentsCache; }
export function getAllNormalizedQuotes() { return quotes; }
export function getSourcesCache() { return sources; }
export function getClustersCache() { return clusters; }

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
      getClusters: () => clusters,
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
  renderSynthesisPage();
  resolveReady();
  // Imported projects also get their durable backend copies without waiting for an editor visit.
  for (const document of await transact('documents', 'readonly', s => s.getAll())) {
    if (document.dirty && document.id !== editorController?.id) store.flushDocument(document.id).catch(() => {});
  }
}

async function loadQuotes(loadedBooks) {
  books = loadedBooks || await bridge.getSavedBooks();
  sources = await store.listSources();
  clusters = await store.listClusters();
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
  renderSynthesisPage();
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
          <div><h2>${html(doc.title)}</h2><p>${html(excerpt(documentText(doc.content), 140) || 'A blank page, ready for your thoughts.')}</p>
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
  old.synthesisClusters = await store.listClusters();
  old.note = 'Contains documents, quote snapshots, captures, manual quotes, sources, synthesis cards, and reading metadata. PDF files are not included.';
  download('quotebook-backup.json', JSON.stringify(old, null, 2), 'application/json');
}

// ---------- Phase 3: The Synthesis Table (Themes x Sources Matrix & Synthesis Cards) ----------
const synthesisState = {
  view: 'matrix',
  selectedTags: new Set(),
  tagLogic: 'or',
  sort: 'quotes',
  selectedQuoteKeys: new Set(),
  bound: false,
};

function quoteSourceColumn(quote) {
  if (quote.kind === 'pdf') return { id: `pdf:${quote.bookId}`, title: quote.sourceTitle || 'Untitled book', author: quote.author || '', color: quote.color || 'cover-teal' };
  return { id: `manual:${quote.sourceTitle || 'Untitled source'}`, title: quote.sourceTitle || 'Untitled source', author: quote.author || '', color: quote.color || 'cover-teal' };
}

function buildMatrixData() {
  const colMap = new Map();
  const tagMap = new Map();
  for (const q of quotes) {
    const col = quoteSourceColumn(q);
    if (!colMap.has(col.id)) colMap.set(col.id, col);
    const qTags = (q.tags || []).length ? q.tags : ['untagged'];
    for (const t of qTags) {
      const key = t.toLowerCase();
      if (!tagMap.has(key)) tagMap.set(key, { key, label: t, quotes: [] });
      tagMap.get(key).quotes.push(q);
    }
  }
  const columns = [...colMap.values()].sort((a, b) => a.title.localeCompare(b.title));
  const allTags = [...tagMap.values()].filter(t => t.key !== 'untagged').sort((a, b) => b.quotes.length - a.quotes.length || a.label.localeCompare(b.label));

  let rows;
  if (synthesisState.selectedTags.size === 0) {
    rows = [...tagMap.values()];
  } else if (synthesisState.tagLogic === 'or') {
    rows = [...tagMap.values()].filter(r => synthesisState.selectedTags.has(r.key));
  } else {
    // AND mode: show a single combined intersection row of quotes having ALL selected tags
    const required = [...synthesisState.selectedTags];
    const matched = quotes.filter(q => {
      const lower = new Set((q.tags || []).map(t => t.toLowerCase()));
      return required.every(req => lower.has(req));
    });
    rows = [{
      key: required.join('+'),
      label: required.map(r => `#${r}`).join(' + '),
      quotes: matched,
    }];
  }

  rows.forEach(row => {
    row.sourceCount = new Set(row.quotes.map(q => quoteSourceColumn(q).id)).size;
  });

  if (synthesisState.sort === 'alpha') rows.sort((a, b) => a.label.localeCompare(b.label));
  else if (synthesisState.sort === 'sources') rows.sort((a, b) => b.sourceCount - a.sourceCount || b.quotes.length - a.quotes.length);
  else rows.sort((a, b) => b.quotes.length - a.quotes.length || a.label.localeCompare(b.label));

  return { columns, allTags, rows };
}

function updateSelectionBar() {
  const bar = $('[data-selection-bar]');
  if (!bar) return;
  const count = synthesisState.selectedQuoteKeys.size;
  bar.hidden = count === 0;
  const label = $('[data-selection-count]');
  if (label) label.textContent = `${count} ${count === 1 ? 'passage' : 'passages'} selected (pick 2–5 to create a card)`;
  const createBtn = $('[data-create-from-selection]');
  if (createBtn) createBtn.disabled = count < 2 || count > 5;
}

function openSynthesisCardDialog(existing = null, preselectedKeys = []) {
  const dialog = document.createElement('dialog');
  dialog.className = 'writing-dialog synthesis-dialog';
  dialog.setAttribute('aria-labelledby', 'synthesis-dialog-title');

  const initialItems = existing
    ? (existing.items || []).map(it => ({ quoteKey: it.quoteKey, relation: it.relation || 'theme', snapshot: it.snapshot }))
    : preselectedKeys.map(k => {
        const found = quotes.find(q => quoteKey(q) === k);
        return found ? { quoteKey: k, relation: 'supports', snapshot: sourceSnapshot(found) } : null;
      }).filter(Boolean);

  const selectedMap = new Map(initialItems.map(it => [it.quoteKey, it]));

  dialog.innerHTML = `<form class="synthesis-card-form">
    <div class="section-header">
      <div><p class="eyebrow">Cross-text synthesis</p><h2 id="synthesis-dialog-title">${existing ? 'Edit synthesis card' : 'New synthesis card'}</h2></div>
      <button class="dialog-close" type="button" aria-label="Close synthesis editor" data-cancel>×</button>
    </div>
    <label class="field-label"><span>Claim or question title</span><input class="field-input" name="title" maxlength="160" required placeholder="e.g., Memory as institutional control"></label>
    <label class="field-label"><span>Bridge note (your connecting analysis)</span><textarea class="field-input" name="claimNote" rows="3" placeholder="How do these passages speak to or challenge each other?"></textarea></label>
    <label class="field-label"><span>Tags <small>(comma separated)</small></span><input class="field-input" name="tags" placeholder="memory, power"></label>
    <div class="synthesis-picker-section">
      <span class="eyebrow">Linked passages (choose 2–5)</span>
      <div class="synthesis-picker-list" data-cluster-items></div>
    </div>
    <p class="form-error" role="alert" hidden></p>
    <div class="modal-actions">
      <button class="ghost-action" type="button" data-cancel>Cancel</button>
      <button class="primary-action" type="submit">Save synthesis card</button>
    </div>
  </form>`;
  document.body.append(dialog);

  const form = dialog.querySelector('form');
  const itemsSlot = dialog.querySelector('[data-cluster-items]');
  const errorSlot = dialog.querySelector('.form-error');
  form.elements.title.value = existing?.title || '';
  form.elements.claimNote.value = existing?.claimNote || '';
  form.elements.tags.value = (existing?.tags || []).join(', ');

  const allCandidates = [...quotes];
  // Include any missing snapshots from existing cluster so editing preserves them
  for (const it of initialItems) {
    if (!allCandidates.some(q => quoteKey(q) === it.quoteKey)) {
      allCandidates.unshift({ ...it.snapshot, id: it.snapshot.quoteId, kind: it.snapshot.kind || 'manual' });
    }
  }

  const renderPicker = () => {
    itemsSlot.innerHTML = allCandidates.map(q => {
      const k = quoteKey(q);
      const sel = selectedMap.get(k);
      const rel = sel?.relation || 'supports';
      return `<div class="synthesis-picker-row">
        <label class="synthesis-picker-check">
          <input type="checkbox" data-pick-key="${html(k)}" ${sel ? 'checked' : ''}>
          <span class="swatch-dot ${html(q.color || 'cover-teal')}" aria-hidden="true"></span>
          <span><strong>${html(citation(q))}</strong> — ${html(excerpt(q.quote, 110))}</span>
        </label>
        <select class="field-input relation-select" data-pick-rel="${html(k)}" aria-label="Relationship for ${html(q.sourceTitle || 'passage')}" ${sel ? '' : 'disabled'}>
          <option value="supports" ${rel === 'supports' ? 'selected' : ''}>Supports</option>
          <option value="contrasts" ${rel === 'contrasts' ? 'selected' : ''}>Contrasts</option>
          <option value="nuances" ${rel === 'nuances' ? 'selected' : ''}>Nuances</option>
          <option value="theme" ${rel === 'theme' ? 'selected' : ''}>Same theme</option>
        </select>
      </div>`;
    }).join('');
  };

  itemsSlot.onchange = (event) => {
    const cb = event.target.closest('[data-pick-key]');
    if (cb) {
      const k = cb.dataset.pickKey;
      const relSelect = itemsSlot.querySelector(`[data-pick-rel="${CSS.escape(k)}"]`);
      if (cb.checked) {
        const found = allCandidates.find(q => quoteKey(q) === k);
        selectedMap.set(k, { quoteKey: k, relation: relSelect?.value || 'supports', snapshot: sourceSnapshot(found) });
        if (relSelect) relSelect.disabled = false;
      } else {
        selectedMap.delete(k);
        if (relSelect) relSelect.disabled = true;
      }
      return;
    }
    const sel = event.target.closest('[data-pick-rel]');
    if (sel) {
      const entry = selectedMap.get(sel.dataset.pickRel);
      if (entry) entry.relation = sel.value;
    }
  };

  dialog.querySelectorAll('[data-cancel]').forEach(btn => { btn.onclick = () => dialog.close(); });
  dialog.addEventListener('close', () => dialog.remove(), { once: true });

  form.onsubmit = async (event) => {
    event.preventDefault();
    errorSlot.hidden = true;
    const items = [...selectedMap.values()];
    if (items.length < 2 || items.length > 5) {
      errorSlot.textContent = 'Select between 2 and 5 passages for a synthesis card.';
      errorSlot.hidden = false;
      return;
    }
    const payload = {
      title: form.elements.title.value.trim(),
      claimNote: form.elements.claimNote.value.trim(),
      tags: [...new Set(form.elements.tags.value.split(',').map(t => t.trim().slice(0, 32)).filter(Boolean))].slice(0, 8),
      items,
    };
    try {
      await store.saveCluster(payload, existing);
      synthesisState.selectedQuoteKeys.clear();
      synthesisState.view = 'cards';
      await refreshWorkspace();
      bridge.showStatus('Synthesis card saved.');
      dialog.close();
    } catch (err) {
      errorSlot.textContent = err.message || 'Could not save synthesis card.';
      errorSlot.hidden = false;
    }
  };

  renderPicker();
  dialog.showModal();
  form.elements.title.focus();
}

function renderSynthesisPage() {
  const matrixSection = $('[data-synthesis-matrix-section]');
  const cardsSection = $('[data-synthesis-cards-section]');
  if (!matrixSection || !cardsSection) return;

  if (!synthesisState.bound) {
    synthesisState.bound = true;
    document.querySelectorAll('[data-synthesis-view]').forEach(btn => {
      btn.onclick = () => {
        synthesisState.view = btn.dataset.synthesisView;
        renderSynthesisPage();
      };
    });
    document.querySelectorAll('[data-tag-logic]').forEach(btn => {
      btn.onclick = () => {
        synthesisState.tagLogic = btn.dataset.tagLogic;
        renderSynthesisPage();
      };
    });
    $('[data-matrix-sort]')?.addEventListener('change', (e) => {
      synthesisState.sort = e.target.value;
      renderSynthesisPage();
    });
    $('[data-clear-selection]')?.addEventListener('click', () => {
      synthesisState.selectedQuoteKeys.clear();
      renderSynthesisPage();
    });
    $('[data-create-from-selection]')?.addEventListener('click', () => {
      openSynthesisCardDialog(null, [...synthesisState.selectedQuoteKeys]);
    });
    // Delegated: the cards empty state renders its own "New synthesis card" button.
    document.addEventListener('click', (event) => {
      if (!event.target.closest('[data-new-synthesis-card]')) return;
      openSynthesisCardDialog(null, [...synthesisState.selectedQuoteKeys]);
    });
  }

  document.querySelectorAll('[data-synthesis-view]').forEach(btn => {
    btn.setAttribute('aria-pressed', String(btn.dataset.synthesisView === synthesisState.view));
  });
  document.querySelectorAll('[data-tag-logic]').forEach(btn => {
    btn.setAttribute('aria-pressed', String(btn.dataset.tagLogic === synthesisState.tagLogic));
  });
  matrixSection.hidden = synthesisState.view !== 'matrix';
  cardsSection.hidden = synthesisState.view !== 'cards';

  const { columns, allTags, rows } = buildMatrixData();

  const tagsSlot = $('[data-matrix-tags]');
  if (tagsSlot) {
    tagsSlot.innerHTML = allTags.length
      ? allTags.map(t => `<button class="keyword-chip ${synthesisState.selectedTags.has(t.key) ? 'active' : ''}" type="button" data-toggle-matrix-tag="${html(t.key)}" aria-pressed="${synthesisState.selectedTags.has(t.key)}">#${html(t.label)} <strong>${t.quotes.length}</strong></button>`).join('')
      : '<span class="muted-hint">Add keywords to your quotes to populate theme rows.</span>';
    tagsSlot.onclick = (event) => {
      const btn = event.target.closest('[data-toggle-matrix-tag]');
      if (!btn) return;
      const k = btn.dataset.toggleMatrixTag;
      if (synthesisState.selectedTags.has(k)) synthesisState.selectedTags.delete(k);
      else synthesisState.selectedTags.add(k);
      renderSynthesisPage();
    };
  }

  const desktopSlot = $('[data-matrix-desktop]');
  const mobileSlot = $('[data-matrix-mobile]');
  if (!quotes.length) {
    const empty = `<div class="writing-empty"><span class="writing-empty-mark" aria-hidden="true">❖</span><h2>Put your texts in conversation.</h2><p>Save quotes from two or more readings to compare themes across sources here.</p><a class="primary-action link-action" href="notes.html">Open quote library</a></div>`;
    desktopSlot.innerHTML = empty;
    mobileSlot.innerHTML = empty;
  } else if (!rows.length || (rows.length === 1 && !rows[0].quotes.length)) {
    const empty = `<div class="writing-empty"><h2>No passages match this tag combination.</h2><p>Switch from AND to OR or clear a tag filter.</p></div>`;
    desktopSlot.innerHTML = empty;
    mobileSlot.innerHTML = empty;
  } else {
    // Desktop matrix table inside horizontal scroll wrapper
    desktopSlot.innerHTML = `<table class="synthesis-matrix">
      <thead>
        <tr>
          <th scope="col" class="matrix-theme-head">Theme</th>
          ${columns.map(col => `<th scope="col" class="matrix-col-head"><span class="matrix-color-bar ${html(col.color)}" aria-hidden="true"></span><strong>${html(col.title)}</strong>${col.author ? `<small>${html(col.author)}</small>` : ''}</th>`).join('')}
        </tr>
      </thead>
      <tbody>
        ${rows.map(row => `<tr>
          <th scope="row" class="matrix-row-head">
            <div class="matrix-theme-title">#${html(row.label.replace(/^#/, ''))}</div>
            <div class="matrix-theme-meta">${row.quotes.length} ${row.quotes.length === 1 ? 'quote' : 'quotes'} · ${row.sourceCount} ${row.sourceCount === 1 ? 'source' : 'sources'}</div>
            <button class="text-button" type="button" data-send-theme="${html(row.key)}">Send to draft ↗</button>
          </th>
          ${columns.map(col => {
            const cellQuotes = row.quotes.filter(q => quoteSourceColumn(q).id === col.id);
            if (!cellQuotes.length) {
              return `<td class="matrix-cell matrix-cell-empty"><span class="gap-label">Gap</span></td>`;
            }
            return `<td class="matrix-cell"><details open><summary>${cellQuotes.length} ${cellQuotes.length === 1 ? 'passage' : 'passages'}</summary><div class="matrix-cell-quotes">${cellQuotes.map(q => {
              const k = quoteKey(q);
              const checked = synthesisState.selectedQuoteKeys.has(k) ? 'checked' : '';
              return `<label class="matrix-quote-item"><input type="checkbox" data-select-matrix-quote="${html(k)}" ${checked}><span>${html(excerpt(q.quote, 120))}${q.page ? ` <small>p. ${q.page}</small>` : ''}</span></label>`;
            }).join('')}</div></details></td>`;
          }).join('')}
        </tr>`).join('')}
      </tbody>
    </table>`;

    // Mobile grouped list view (<= 767px) — guaranteed zero horizontal overflow at 320px
    mobileSlot.innerHTML = rows.map(row => `<details class="mobile-theme-group" open>
      <summary><strong>#${html(row.label.replace(/^#/, ''))}</strong><span>${row.quotes.length} quotes · ${row.sourceCount} sources</span></summary>
      <div class="mobile-theme-actions"><button class="text-button" type="button" data-send-theme="${html(row.key)}">Send theme to draft ↗</button></div>
      <div class="mobile-theme-sources">
        ${columns.map(col => {
          const cellQuotes = row.quotes.filter(q => quoteSourceColumn(q).id === col.id);
          if (!cellQuotes.length) return '';
          return `<div class="mobile-source-block">
            <div class="mobile-source-header"><span class="swatch-dot ${html(col.color)}" aria-hidden="true"></span><strong>${html(col.title)}</strong></div>
            ${cellQuotes.map(q => {
              const k = quoteKey(q);
              const checked = synthesisState.selectedQuoteKeys.has(k) ? 'checked' : '';
              return `<label class="matrix-quote-item"><input type="checkbox" data-select-matrix-quote="${html(k)}" ${checked}><span>${html(excerpt(q.quote, 140))}</span></label>`;
            }).join('')}
          </div>`;
        }).join('')}
      </div>
    </details>`).join('');

    const onMatrixInteraction = async (event) => {
      const cb = event.target.closest('[data-select-matrix-quote]');
      if (cb) {
        const k = cb.dataset.selectMatrixQuote;
        if (cb.checked) synthesisState.selectedQuoteKeys.add(k);
        else synthesisState.selectedQuoteKeys.delete(k);
        updateSelectionBar();
        return;
      }
      const sendBtn = event.target.closest('[data-send-theme]');
      if (sendBtn) {
        const targetRow = rows.find(r => r.key === sendBtn.dataset.sendTheme);
        if (!targetRow || !targetRow.quotes.length) return;
        const nodes = [
          { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: `Theme: ${targetRow.label}` }] },
          ...targetRow.quotes.map(q => ({ type: 'sourcedQuote', attrs: sourceSnapshot(q) })),
          { type: 'paragraph' },
        ];
        const doc = await store.createDocument(`Synthesis: ${targetRow.label}`, { type: 'doc', content: nodes });
        await store.flushDocument(doc.id).catch(() => {});
        location.href = `editor.html?id=${encodeURIComponent(doc.id)}`;
      }
    };
    desktopSlot.onclick = onMatrixInteraction;
    mobileSlot.onclick = onMatrixInteraction;
  }
  updateSelectionBar();

  // Render Synthesis Cards view
  const cardsSlot = $('[data-synthesis-cards]');
  if (cardsSlot) {
    cardsSlot.innerHTML = clusters.length ? clusters.map(c => `
      <article class="synthesis-card" data-cluster-id="${html(c.id)}">
        <div class="quote-card-topline">
          <div><span class="note-type">Synthesis card</span><h2>${html(c.title)}</h2></div>
          <div class="quote-actions">
            <button class="ghost-action" type="button" data-cluster-to-draft="${html(c.id)}">Open in draft ↗</button>
            <button class="ghost-action" type="button" data-edit-cluster="${html(c.id)}">Edit</button>
            <button class="ghost-action" type="button" data-delete-cluster="${html(c.id)}">Delete</button>
          </div>
        </div>
        ${c.claimNote ? `<p class="synthesis-bridge-note">${html(c.claimNote)}</p>` : ''}
        <div class="synthesis-card-items">
          ${(c.items || []).map(it => `<div class="synthesis-linked-quote">
            <div class="synthesis-linked-head">
              <span class="swatch-dot ${html(it.snapshot?.color || 'cover-teal')}" aria-hidden="true"></span>
              <span class="relation-pill relation-${html(it.relation)}">${html(it.relation)}</span>
              <strong>${html(citation(it.snapshot || {}))}</strong>
              ${it.snapshot?.missing ? '<span class="missing-badge">Source deleted (snapshot kept)</span>' : ''}
            </div>
            <blockquote>${html(it.snapshot?.quote || '')}</blockquote>
          </div>`).join('')}
        </div>
      </article>
    `).join('') : `<div class="writing-empty"><span class="writing-empty-mark" aria-hidden="true">❖</span><h2>No synthesis cards yet.</h2><p>Link 2–5 passages across different texts with a bridge note to capture an insight.</p><button class="primary-action" type="button" data-new-synthesis-card>+ New synthesis card</button></div>`;

    cardsSlot.onclick = async (event) => {
      const editBtn = event.target.closest('[data-edit-cluster]');
      if (editBtn) {
        const found = clusters.find(c => String(c.id) === editBtn.dataset.editCluster);
        if (found) openSynthesisCardDialog(found);
        return;
      }
      const delBtn = event.target.closest('[data-delete-cluster]');
      if (delBtn) {
        const found = clusters.find(c => String(c.id) === delBtn.dataset.deleteCluster);
        if (!found || !confirm('Delete this synthesis card? Your quotes remain in the library.')) return;
        await store.deleteCluster(found);
        await refreshWorkspace();
        return;
      }
      const draftBtn = event.target.closest('[data-cluster-to-draft]');
      if (draftBtn) {
        const found = clusters.find(c => String(c.id) === draftBtn.dataset.clusterToDraft);
        if (!found) return;
        const nodes = [{ type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: found.title }] }];
        if (found.claimNote) nodes.push({ type: 'paragraph', content: [{ type: 'text', text: found.claimNote }] });
        for (const it of found.items || []) {
          if (it.snapshot) nodes.push({ type: 'sourcedQuote', attrs: it.snapshot });
        }
        nodes.push({ type: 'paragraph' });
        const doc = await store.createDocument(found.title, { type: 'doc', content: nodes });
        await store.flushDocument(doc.id).catch(() => {});
        location.href = `editor.html?id=${encodeURIComponent(doc.id)}`;
      }
    };
  }
}

function openRestoreDialog() {
  const canRestoreZip = store.mode === 'backend';
  const dialog = document.createElement('dialog');
  dialog.className = 'writing-dialog';
  dialog.setAttribute('aria-labelledby', 'restore-dialog-title');
  dialog.innerHTML = `<form class="restore-form">
    <div class="section-header"><div><p class="eyebrow">Notebook backup</p><h2 id="restore-dialog-title">Restore backup</h2></div><button class="dialog-close" type="button" aria-label="Close restore dialog" data-cancel>×</button></div>
    <p class="dialog-help">${canRestoreZip
      ? 'Choose a QuoteBook backup: the notebook file (.json), or a full backup (.zip) that also brings back your PDFs.'
      : 'Choose a QuoteBook backup file (.json).'} Nothing on this device is overwritten: if an item differs, both versions are kept.</p>
    <label class="field-label"><span>Backup file</span><input class="field-input" type="file" name="backupFile" accept="${canRestoreZip ? 'application/json,.json,application/zip,.zip' : 'application/json,.json'}" required></label>
    <div class="restore-preview" data-restore-preview hidden aria-live="polite"></div>
    <p class="form-error" role="alert" hidden></p>
    <div class="modal-actions">
      ${canRestoreZip ? '<a class="ghost-action link-action" href="api/backup/full.zip" download="quotebook-full-backup.zip">Download full backup (.zip)</a>' : ''}
      <button class="ghost-action" type="button" data-cancel>Cancel</button>
      <button class="primary-action" type="submit" disabled>Restore notebook</button>
    </div>
  </form>`;
  document.body.append(dialog);
  const fileInput = dialog.querySelector('input[type=file]');
  const previewSlot = dialog.querySelector('[data-restore-preview]');
  const errorSlot = dialog.querySelector('.form-error');
  const submitBtn = dialog.querySelector('[type=submit]');
  let pending = null; // { kind: 'json', payload } | { kind: 'zip', file }

  dialog.querySelectorAll('[data-cancel]').forEach(btn => { btn.onclick = () => dialog.close(); });
  dialog.addEventListener('close', () => dialog.remove(), { once: true });

  const isZip = file => /\.zip$/i.test(file.name) || file.type === 'application/zip' || file.type === 'application/x-zip-compressed';
  const runRestore = (dryRun) => pending.kind === 'zip'
    ? store.restoreBackupZip(pending.file, dryRun)
    : store.restoreBackup(pending.payload, dryRun);

  fileInput.onchange = async () => {
    errorSlot.hidden = true;
    previewSlot.hidden = true;
    submitBtn.disabled = true;
    pending = null;
    const file = fileInput.files?.[0];
    if (!file) return;
    try {
      if (isZip(file)) {
        if (!canRestoreZip) throw new Error('Full ZIP backups can only be restored when QuoteBook runs with its local server (desktop app or make run).');
        pending = { kind: 'zip', file };
      } else {
        pending = { kind: 'json', payload: JSON.parse(await file.text()) };
      }
      previewSlot.textContent = 'Checking backup…';
      previewSlot.hidden = false;
      const summary = await runRestore(true);
      const added = summary.added || {};
      const same = summary.unchanged || {};
      const sum = group => Object.values(group || {}).reduce((total, n) => total + (Number(n) || 0), 0);
      const conflicts = sum(summary.conflicts);
      const row = (label, key) => `<tr><th scope="row">${label}</th><td>${added[key] || 0}</td><td>${same[key] || 0}</td><td>${summary.conflicts?.[key] || 0}</td></tr>`;
      const pdfs = summary.pdfs;
      const pdfRow = pdfs ? `<tr><th scope="row">PDF files</th><td>${pdfs.attached || 0}</td><td>${pdfs.alreadyPresent || 0}</td><td>${pdfs.invalid ? `${pdfs.invalid} unreadable` : 0}</td></tr>` : '';
      previewSlot.innerHTML = `<table class="restore-table"><caption class="sr-only">What this backup adds</caption><thead><tr><th scope="col">Item</th><th scope="col">New</th><th scope="col">Same</th><th scope="col">Conflict</th></tr></thead><tbody>${row('Documents', 'documents')}${row('Books', 'books')}${row('PDF quotes', 'captures')}${pdfRow}${row('Manual quotes', 'manualQuotes')}${row('Synthesis cards', 'synthesisClusters')}</tbody></table>${conflicts ? `<p><strong>${conflicts} conflict${conflicts === 1 ? '' : 's'}</strong> will be kept as “restored copy” items; nothing on this device is overwritten.</p>` : `<p>Nothing on this device will be overwritten.</p>`}`;
      submitBtn.disabled = false;
    } catch (error) {
      previewSlot.hidden = true;
      pending = null;
      errorSlot.textContent = error instanceof SyntaxError ? 'This file is not a valid QuoteBook backup.' : (error.message || 'Invalid backup file.');
      errorSlot.hidden = false;
    }
  };

  dialog.querySelector('form').onsubmit = async event => {
    event.preventDefault();
    if (!pending) return;
    submitBtn.disabled = true;
    submitBtn.textContent = 'Restoring…';
    errorSlot.hidden = true;
    try {
      await runRestore(false);
      await bridge.refreshCurrentPage();
      bridge.showStatus('Backup restored.');
      dialog.close();
    } catch (error) {
      errorSlot.textContent = error.message || 'Restore failed.';
      errorSlot.hidden = false;
      submitBtn.disabled = false;
      submitBtn.textContent = 'Restore notebook';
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

// ---------- Phase 4: Global Cmd/Ctrl+K Command Palette ----------
function openCommandPalette() {
  if (document.querySelector('[data-command-palette]')) return;
  const dialog = document.createElement('dialog');
  dialog.className = 'writing-dialog command-palette';
  dialog.dataset.commandPalette = '';
  dialog.setAttribute('aria-labelledby', 'command-palette-title');
  dialog.innerHTML = `<div class="command-palette-shell">
    <div class="section-header">
      <h2 id="command-palette-title">Quick jump</h2>
      <button class="dialog-close" type="button" aria-label="Close quick jump" data-close-palette>×</button>
    </div>
    <label class="field-label"><span class="sr-only">Search documents, quotes, synthesis cards, and books</span>
      <input class="field-input" type="search" data-palette-input placeholder="Jump to a document, quote, synthesis card, or PDF…">
    </label>
    <div class="palette-results" data-palette-results role="list"></div>
  </div>`;
  document.body.append(dialog);

  const input = dialog.querySelector('[data-palette-input]');
  const resultsSlot = dialog.querySelector('[data-palette-results]');

  const MAX_ROWS = 18;
  const rowsHtml = list => list.map(it => `<a class="palette-row" role="listitem" href="${it.href}"><span class="note-type">${html(it.kind)}</span><div><strong>${html(it.title)}</strong><small>${html(it.meta)}</small></div></a>`).join('');
  const emptyHtml = '<p class="empty-state">No matching documents, quotes, or books.</p>';
  let renderSeq = 0;

  const render = async () => {
    const seq = ++renderSeq;
    const q = (input.value || '').trim().toLowerCase();
    const items = [];

    for (const doc of documentsCache || []) {
      if (!q || `${doc.title} ${documentText(doc.content)}`.toLowerCase().includes(q)) {
        items.push({ kind: 'Document', title: doc.title, meta: 'Writing desk', href: `editor.html?id=${encodeURIComponent(doc.id)}` });
      }
    }
    for (const c of clusters || []) {
      if (!q || `${c.title} ${c.claimNote || ''}`.toLowerCase().includes(q)) {
        items.push({ kind: 'Synthesis', title: c.title, meta: `${(c.items || []).length} passages`, href: 'synthesis.html' });
      }
    }
    for (const b of books || []) {
      if (!q || `${b.title} ${b.author || ''}`.toLowerCase().includes(q)) {
        items.push({ kind: 'Book', title: b.title, meta: b.author || `Page ${b.currentPage || 1}`, href: `reader.html?id=${encodeURIComponent(b.id)}` });
      }
    }
    // Filter the whole library first, then cap, so older quotes stay findable.
    const matchingQuotes = (quotes || []).filter(quote => !q || `${quote.quote} ${quote.note || ''} ${quote.sourceTitle || ''} ${quote.author || ''}`.toLowerCase().includes(q));
    for (const quote of matchingQuotes.slice(0, 60)) {
      {
        const href = quote.kind === 'pdf'
          ? `reader.html?id=${encodeURIComponent(quote.bookId)}&page=${encodeURIComponent(quote.page || 1)}&mode=quotes`
          : 'notes.html';
        items.push({ kind: 'Quote', title: excerpt(quote.quote, 90), meta: citation(quote), href });
      }
    }
    // Show local matches right away: rows for the previous query must not stay
    // visible (or be what Enter opens) while the page-text search is in flight.
    const visible = items.slice(0, MAX_ROWS);
    const searchPages = q.length >= 2 && visible.length < MAX_ROWS;
    resultsSlot.innerHTML = rowsHtml(visible)
      || (searchPages ? '<p class="empty-state">Searching PDF text…</p>' : emptyHtml);
    if (!searchPages) return;

    const pageHits = await searchPageText(q);
    if (seq !== renderSeq) return; // A newer query has taken over.

    const hitItems = pageHits.slice(0, Math.min(8, MAX_ROWS - visible.length)).map(hit => {
      const b = books.find(bk => String(bk.id) === String(hit.bookId));
      return {
        kind: 'PDF text',
        title: hit.snippet,
        meta: `${b?.title || 'Book'} · p. ${hit.page}`,
        href: `reader.html?id=${encodeURIComponent(hit.bookId)}&page=${encodeURIComponent(hit.page)}`,
      };
    });
    // Append instead of re-rendering so a focused row keeps keyboard focus.
    if (visible.length) resultsSlot.insertAdjacentHTML('beforeend', rowsHtml(hitItems));
    else resultsSlot.innerHTML = rowsHtml(hitItems) || emptyHtml;
  };

  input.oninput = render;
  input.onkeydown = (event) => {
    if (event.key === 'Enter') {
      const firstLink = resultsSlot.querySelector('a.palette-row');
      if (firstLink) {
        event.preventDefault();
        dialog.close();
        location.href = firstLink.href;
      }
    }
  };
  // Keep keyboard focus inside the modal palette.
  dialog.addEventListener('keydown', (event) => {
    if (event.key !== 'Tab') return;
    const focusable = [...dialog.querySelectorAll('a[href], button:not(:disabled), input')].filter(el => el.getClientRects().length);
    if (!focusable.length) return;
    const first = focusable[0], last = focusable.at(-1);
    if (event.shiftKey && (document.activeElement === first || !dialog.contains(document.activeElement))) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && (document.activeElement === last || !dialog.contains(document.activeElement))) { event.preventDefault(); first.focus(); }
  });
  dialog.querySelector('[data-close-palette]').onclick = () => dialog.close();
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  render();
  dialog.showModal();
  input.focus();
}

document.addEventListener('keydown', (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    readyPromise.then(() => openCommandPalette());
  }
});
