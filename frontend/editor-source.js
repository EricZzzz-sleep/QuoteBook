import { Editor, Node } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { Selection } from '@tiptap/pm/state';
import { citation, sourceSnapshot, quoteKey, quoteMatches, sourceOptions, documentMarkdown } from './writing-store.js';

export async function mountEditor(context) {
  const { store, getQuotes, getBooks, reloadQuotes, editQuote, html, download, fileName, showStatus } = context;
  const $ = selector => document.querySelector(selector);
  const id = new URLSearchParams(location.search).get('id');
  let documentRecord = id ? await store.getDocument(id) : null;
  if (!documentRecord) {
    $('.editor-topbar').hidden = true;
    $('[data-editor-layout]').hidden = true;
    $('[data-editor-missing]').hidden = false;
    return null;
  }
  const title = $('[data-document-title]');
  const saveStatus = $('[data-save-status]');
  const sourcePane = $('[data-source-pane]');
  const sourceQuery = $('[data-source-search]');
  const sourceFilter = $('[data-source-filter]');
  const tagFilter = $('[data-source-tag]');
  let editor, generation = 0, pendingLocal = Promise.resolve(), localUnsafe = false, saveTimer;
  let savedSelection = documentRecord.selection || null;
  let sourceTab = 'all', closing = false, drawerOpen = false;
  title.value = documentRecord.title;
  document.title = `${documentRecord.title} | QuoteBook`;

  function setSaveStatus(text, error = false) {
    saveStatus.textContent = text;
    saveStatus.dataset.error = String(error);
    $('[data-retry-save]').hidden = !error;
    $('[data-copy-draft]').hidden = !error;
  }
  async function saveRemote() {
    const expected = generation;
    try {
      await pendingLocal;
      if (localUnsafe) return;
      await store.flushDocument(id);
      if (expected === generation) setSaveStatus(documentRecord.storageMode === 'backend' ? 'Saved' : 'Saved on this device');
    } catch (error) {
      setSaveStatus(`${error.status === 409 ? 'Changed in another tab. ' : ''}Draft kept on this device. ${error.status === 409 ? 'Save a copy to keep both versions.' : 'Server save needs a retry.'}`, true);
    }
  }
  function stage() {
    if (closing) return pendingLocal;
    const currentGeneration = ++generation;
    const changes = { title: title.value.trim().slice(0, 160) || 'Untitled document', content: editor.getJSON(), selection: savedSelection };
    localUnsafe = true;
    setSaveStatus('Saving…');
    clearTimeout(saveTimer);
    pendingLocal = pendingLocal.catch(() => {}).then(async () => {
      const saved = await store.stageDocument(id, changes);
      if (!saved) throw new Error('This document was removed. Export your draft to keep a copy.');
      documentRecord = saved;
      if (currentGeneration === generation) {
        localUnsafe = false;
        setSaveStatus(saved.storageMode === 'backend' ? 'Saved on this device · syncing…' : 'Saved on this device');
      }
    }).catch(error => {
      localUnsafe = true;
      setSaveStatus('Could not save on this device. Keep this page open or export your draft.', true);
      throw error;
    });
    // Attach a rejection handler immediately; navigation and retries still await the original promise.
    pendingLocal.catch(() => {});
    saveTimer = setTimeout(saveRemote, 500);
    return pendingLocal;
  }
  async function navigate(url) {
    try {
      await stage();
      if (!localUnsafe) { closing = true; clearTimeout(saveTimer); location.href = url; }
    } catch { /* The persistent save message explains how to recover. */ }
  }
  function restoreSelection() {
    if (savedSelection) {
      try { editor.view.dispatch(editor.state.tr.setSelection(Selection.fromJSON(editor.state.doc, savedSelection))); }
      catch { editor.commands.focus('end'); }
    }
  }

  const SourcedQuote = Node.create({
    name: 'sourcedQuote', group: 'block', atom: true, selectable: true,
    addAttributes() {
      return Object.fromEntries(Object.entries({ key: '', quoteId: '', bookId: '', kind: 'manual', quote: '', note: '', sourceTitle: '', author: '', page: null, missing: false }).map(([name, value]) => [name, { default: value }]));
    },
    parseHTML() {
      return [{ tag: 'figure[data-quote-snapshot]', getAttrs: element => {
        try {
          const attrs = JSON.parse(element.dataset.quoteSnapshot);
          return attrs && typeof attrs.quote === 'string' && typeof attrs.key === 'string' ? attrs : false;
        } catch { return false; }
      } }];
    },
    renderHTML({ node }) {
      return ['figure', { 'data-quote-snapshot': JSON.stringify(node.attrs) }, ['blockquote', {}, node.attrs.quote], ['figcaption', {}, citation(node.attrs)]];
    },
    addNodeView() {
      return ({ node, getPos, editor: instance }) => {
        let current = node;
        const dom = document.createElement('figure'); dom.className = 'sourced-quote'; dom.contentEditable = 'false';
        const label = document.createElement('span'); label.className = 'note-type'; label.textContent = 'From your sources';
        const passage = document.createElement('blockquote');
        const caption = document.createElement('figcaption');
        const actions = document.createElement('div'); actions.className = 'sourced-quote-actions';
        const open = document.createElement('button'); open.type = 'button'; open.textContent = 'Open source ↗';
        const replace = document.createElement('button'); replace.type = 'button'; replace.textContent = 'Update from source';
        const remove = document.createElement('button'); remove.type = 'button'; remove.textContent = 'Remove';
        actions.append(open, replace, remove); dom.append(label, passage, caption, actions);
        const redraw = () => {
          passage.textContent = current.attrs.quote;
          caption.textContent = citation(current.attrs);
          open.hidden = current.attrs.kind !== 'pdf';
          open.disabled = !getBooks().some(book => String(book.id) === current.attrs.bookId);
          replace.disabled = !getQuotes().some(quote => quoteKey(quote) === current.attrs.key);
          replace.title = replace.disabled ? 'This library quote is no longer available. Your copy is kept.' : 'Replace this copy with the current library quote';
          dom.dataset.quoteSnapshot = JSON.stringify(current.attrs);
        };
        open.onclick = () => navigate(`reader.html?id=${encodeURIComponent(current.attrs.bookId)}&page=${encodeURIComponent(current.attrs.page || 1)}&draft=${encodeURIComponent(id)}`);
        replace.onclick = async () => {
          try {
            await reloadQuotes();
            const quote = getQuotes().find(q => quoteKey(q) === current.attrs.key);
            if (!quote) { redraw(); showStatus('This source was removed. The copy in your document is kept.'); return; }
            const position = getPos();
            if (typeof position === 'number') instance.chain().focus().setNodeSelection(position).updateAttributes('sourcedQuote', sourceSnapshot(quote)).run();
            refreshSources();
          } catch (error) { showStatus(error.message, 'error'); }
        };
        remove.onclick = () => { const pos = getPos(); if (typeof pos === 'number') instance.chain().focus().deleteRange({ from: pos, to: pos + current.nodeSize }).run(); };
        redraw();
        return { dom, update(next) { if (next.type.name !== 'sourcedQuote') return false; current = next; redraw(); return true; },
          stopEvent: event => Boolean(event.target.closest('button')), ignoreMutation: () => true };
      };
    },
  });

  editor = new Editor({
    element: $('[data-rich-editor]'),
    extensions: [StarterKit.configure({ heading: { levels: [2, 3] }, code: false, codeBlock: false, horizontalRule: false,
      strike: false, underline: false, link: { openOnClick: false, autolink: false, defaultProtocol: 'https' } }), SourcedQuote],
    content: documentRecord.content,
    editorProps: { attributes: { role: 'textbox', 'aria-multiline': 'true', 'aria-label': 'Document body', spellcheck: 'true', 'data-placeholder': 'Start with a thought. Bring in a quote when you need one.' } },
    onUpdate: () => { stage(); if (sourceTab === 'used') renderSourceResults(); updateToolbar(); },
    onSelectionUpdate: ({ editor: instance }) => { savedSelection = instance.state.selection.toJSON(); updateToolbar(); },
  });
  restoreSelection();
  title.oninput = () => { document.title = `${title.value || 'Untitled document'} | QuoteBook`; stage(); };
  title.onblur = () => { if (!title.value.trim()) title.value = 'Untitled document'; };
  function updateToolbar() {
    if (!editor) return;
    for (const button of document.querySelectorAll('[data-format]')) {
      const command = button.dataset.format;
      const active = command === 'h2' || command === 'h3' ? editor.isActive('heading', { level: Number(command[1]) }) : editor.isActive(command);
      if (!['undo', 'redo'].includes(command)) button.setAttribute('aria-pressed', String(active));
      if (command === 'undo') button.disabled = !editor.can().undo();
      if (command === 'redo') button.disabled = !editor.can().redo();
    }
  }
  document.querySelectorAll('[data-format]').forEach(button => {
    button.onmousedown = event => event.preventDefault();
    button.onclick = () => {
      restoreSelection();
      const chain = editor.chain().focus();
      const commands = { bold: () => chain.toggleBold(), italic: () => chain.toggleItalic(), h2: () => chain.toggleHeading({ level: 2 }),
        h3: () => chain.toggleHeading({ level: 3 }), bulletList: () => chain.toggleBulletList(), orderedList: () => chain.toggleOrderedList(),
        blockquote: () => chain.toggleBlockquote(), undo: () => chain.undo(), redo: () => chain.redo() };
      if (button.dataset.format === 'link') openLinkDialog();
      else commands[button.dataset.format]?.().run();
    };
  });
  function openLinkDialog() {
    const dialog = document.createElement('dialog'); dialog.className = 'writing-dialog small-dialog'; dialog.setAttribute('aria-labelledby', 'link-title');
    dialog.innerHTML = '<form><h2 id="link-title">Add a link</h2><label class="field-label"><span>Web or email address</span><input class="field-input" name="url" type="url" placeholder="https://…"></label><p class="form-error" role="alert" hidden></p><div class="modal-actions"><button class="ghost-action" type="button" data-remove-link>Remove link</button><button class="ghost-action" type="button" data-cancel-link>Cancel</button><button class="primary-action" type="submit">Apply</button></div></form>';
    document.body.append(dialog); dialog.querySelector('input').value = editor.getAttributes('link').href || '';
    dialog.querySelector('[data-cancel-link]').onclick = () => dialog.close();
    dialog.querySelector('[data-remove-link]').onclick = () => { restoreSelection(); editor.chain().focus().extendMarkRange('link').unsetLink().run(); dialog.close(); };
    dialog.querySelector('form').onsubmit = event => {
      event.preventDefault();
      const href = dialog.querySelector('input').value.trim();
      if (!/^(https?:\/\/|mailto:)/i.test(href)) { const error = dialog.querySelector('.form-error'); error.textContent = 'Use an http, https, or mailto address.'; error.hidden = false; return; }
      restoreSelection();
      editor.chain().focus().extendMarkRange('link').setLink({ href }).run(); dialog.close();
    };
    dialog.onclose = () => { dialog.remove(); editor.commands.focus(); };
    dialog.showModal();
  }

  function usedKeys() {
    const keys = new Set(); editor.state.doc.descendants(node => { if (node.type.name === 'sourcedQuote') keys.add(node.attrs.key); }); return keys;
  }
  function renderSourceResults() {
    const used = usedKeys();
    const records = getQuotes().filter(q => (sourceTab !== 'used' || used.has(quoteKey(q))) && quoteMatches(q, sourceQuery.value, sourceFilter.value, tagFilter.value));
    const list = $('[data-source-results]');
    list.innerHTML = records.length ? records.map(q => `<article class="source-result"><span class="source-citation">${html(citation(q))}</span><blockquote>${html(q.quote)}</blockquote>${q.note ? `<p>${html(q.note)}</p>` : ''}<div class="source-result-actions"><button class="ghost-action" data-insert-quote="${html(quoteKey(q))}">Insert quote <span aria-hidden="true">↙</span></button><button class="text-button" data-source-edit="${html(quoteKey(q))}">Edit</button>${used.has(quoteKey(q)) ? '<span class="source-used">Used here</span>' : ''}</div></article>`).join('') : `<div class="source-empty"><span aria-hidden="true">“</span><h3>${sourceTab === 'used' ? 'Your sources will gather here.' : 'Find the words you need.'}</h3><p>${sourceTab === 'used' ? 'Insert a quote to keep its source alongside your writing. Copies of removed quotes stay in the document.' : 'Search another source or paste a passage into your quote library.'}</p></div>`;
    $('[data-source-count]').textContent = `${records.length} ${records.length === 1 ? 'passage' : 'passages'}`;
  }
  function refreshSources() {
    const source = sourceFilter.value, tag = tagFilter.value;
    sourceFilter.innerHTML = '<option value="">All sources</option>' + sourceOptions(getQuotes()).map(([key, name]) => `<option value="${html(key)}">${html(name)}</option>`).join('');
    tagFilter.innerHTML = '<option value="">All keywords</option>' + [...new Set(getQuotes().flatMap(q => q.tags || []))].sort().map(tag => `<option>${html(tag)}</option>`).join('');
    sourceFilter.value = source; tagFilter.value = tag;
    if (sourceFilter.selectedIndex < 0) sourceFilter.value = '';
    if (tagFilter.selectedIndex < 0) tagFilter.value = '';
    renderSourceResults();
    // Refresh availability controls without changing any quote snapshots or document content.
    for (const figure of document.querySelectorAll('.sourced-quote')) {
      const attrs = JSON.parse(figure.dataset.quoteSnapshot);
      const buttons = figure.querySelectorAll('button');
      buttons[0].disabled = !getBooks().some(book => String(book.id) === attrs.bookId);
      buttons[1].disabled = !getQuotes().some(q => quoteKey(q) === attrs.key);
    }
  }
  sourceQuery.oninput = renderSourceResults; sourceFilter.onchange = renderSourceResults; tagFilter.onchange = renderSourceResults;
  document.querySelectorAll('[data-source-tab]').forEach(button => button.onclick = () => {
    sourceTab = button.dataset.sourceTab;
    document.querySelectorAll('[data-source-tab]').forEach(b => b.setAttribute('aria-pressed', String(b === button)));
    renderSourceResults();
  });
  $('[data-source-results]').onclick = async event => {
    const insert = event.target.closest('[data-insert-quote]');
    const edit = event.target.closest('[data-source-edit]');
    const key = insert?.dataset.insertQuote || edit?.dataset.sourceEdit;
    if (!key) return;
    const quote = getQuotes().find(q => quoteKey(q) === key);
    if (!quote) return;
    if (edit) { await editQuote(quote); refreshSources(); return; }
    closeDrawer(false); restoreSelection();
    editor.chain().focus().insertContent([{ type: 'sourcedQuote', attrs: sourceSnapshot(quote) }, { type: 'paragraph' }]).run();
    renderSourceResults();
  };
  $('[data-add-source-quote]').onclick = async () => { await editQuote(); refreshSources(); };

  const drawerTrigger = $('[data-open-sources]');
  const background = $('[data-source-backdrop]');
  function closeDrawer(restoreFocus = true) {
    drawerOpen = false; sourcePane.classList.remove('is-open'); background.hidden = true;
    sourcePane.removeAttribute('aria-modal'); sourcePane.removeAttribute('role');
    $('[data-writing-canvas]').inert = false; $('.sidebar').inert = false; $('.editor-topbar').inert = false;
    drawerTrigger.setAttribute('aria-expanded', 'false');
    if (restoreFocus) drawerTrigger.focus();
  }
  drawerTrigger.onclick = () => {
    drawerOpen = true; sourcePane.classList.add('is-open'); background.hidden = false;
    sourcePane.setAttribute('role', 'dialog'); sourcePane.setAttribute('aria-modal', 'true');
    $('[data-writing-canvas]').inert = true; $('.sidebar').inert = true; $('.editor-topbar').inert = true;
    drawerTrigger.setAttribute('aria-expanded', 'true'); sourceQuery.focus();
  };
  $('[data-close-sources]').onclick = () => closeDrawer(); background.onclick = () => closeDrawer();
  sourcePane.onkeydown = event => {
    if (!drawerOpen) return;
    if (event.key === 'Escape') { event.preventDefault(); closeDrawer(); }
    if (event.key === 'Tab') {
      const focusable = [...sourcePane.querySelectorAll('button:not(:disabled),input,select,[tabindex="0"]')].filter(e => e.getClientRects().length);
      const first = focusable[0], last = focusable.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }
  };
  matchMedia('(min-width: 1001px)').addEventListener('change', event => { if (event.matches && drawerOpen) closeDrawer(false); });
  $('[data-export-document]').onclick = () => download(`${fileName(title.value)}.md`, documentMarkdown({ title: title.value, content: editor.getJSON() }));
  $('[data-retry-save]').onclick = async () => { try { await stage(); await saveRemote(); } catch {} };
  $('[data-copy-draft]').onclick = async () => {
    try { const copy = await store.createDocument(`${title.value || 'Untitled document'} (recovered copy)`, editor.getJSON()); closing = true; location.href = `editor.html?id=${encodeURIComponent(copy.id)}`; }
    catch (error) { showStatus(error.message, 'error'); }
  };
  $('[data-delete-current-document]').onclick = async () => {
    if (!confirm('Delete this document? Your library quotes will be kept.')) return;
    try { await pendingLocal.catch(() => {}); clearTimeout(saveTimer); await store.deleteDocument(id); closing = true; location.href = 'index.html'; }
    catch (error) { showStatus(error.message, 'error'); }
  };
  document.addEventListener('click', event => {
    const link = event.target.closest('a[href]');
    if (!link || event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || link.target === '_blank' || link.closest('.ProseMirror')) return;
    const url = new URL(link.href, location.href);
    if (url.origin === location.origin && !url.hash && url.pathname.endsWith('.html')) { event.preventDefault(); navigate(link.href); }
  });
  window.addEventListener('beforeunload', event => { if (localUnsafe && !closing) { event.preventDefault(); event.returnValue = ''; } });
  window.addEventListener('online', saveRemote);
  window.addEventListener('pagehide', () => { clearTimeout(saveTimer); editor.destroy(); });
  refreshSources(); updateToolbar();
  setSaveStatus(documentRecord.dirty ? 'Draft recovered on this device · syncing…' : documentRecord.storageMode === 'backend' ? 'Saved' : 'Saved on this device');
  if (documentRecord.dirty) saveRemote();
  return { id, refreshSources, navigate };
}
