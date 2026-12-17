import { Editor, Extension, Node } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import Suggestion from '@tiptap/suggestion';
import { Selection } from '@tiptap/pm/state';
import {
  citation,
  sourceSnapshot,
  quoteKey,
  rankQuotes,
  sourceOptions,
  formatInlinePillLabel,
  formatDocumentWithBibliography,
  excerpt,
} from './writing-store.js';

export async function mountEditor(context) {
  const { store, getQuotes, getBooks, getSources, getClusters, reloadQuotes, editQuote, pdfView, html, download, fileName, showStatus } = context;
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

  // ---------- Accessible Hover / Focus Citation Preview Popover ----------
  let popoverEl = null;
  let popoverHideTimer = null;

  function closeCitationPopover() {
    window.clearTimeout(popoverHideTimer);
    if (popoverEl) {
      popoverEl.remove();
      popoverEl = null;
    }
  }

  function openCitationPopover(anchorEl, items) {
    window.clearTimeout(popoverHideTimer);
    closeCitationPopover();
    const pop = document.createElement('div');
    pop.className = 'citation-popover';
    pop.dataset.citationPopover = '';
    pop.setAttribute('role', 'region');
    pop.setAttribute('aria-label', 'Citation preview');
    pop.innerHTML = items.map((item, idx) => `
      <div class="citation-popover-item">
        <div class="citation-popover-head">
          <span class="swatch-dot ${html(item.color || 'cover-teal')}" aria-hidden="true"></span>
          <strong>${html(citation(item))}</strong>
          <button class="text-button" type="button" data-peek-item="${idx}">Peek source</button>
        </div>
        <blockquote>${html(item.quote || '')}</blockquote>
        ${item.note ? `<p class="citation-popover-note">${html(item.note)}</p>` : ''}
      </div>
    `).join('');
    document.body.append(pop);
    const rect = anchorEl.getBoundingClientRect();
    const top = Math.min(rect.bottom + 8, window.innerHeight - 240);
    const left = Math.min(Math.max(rect.left, 12), Math.max(12, window.innerWidth - 360));
    pop.style.top = `${Math.max(12, top)}px`;
    pop.style.left = `${left}px`;
    pop.onmouseenter = () => window.clearTimeout(popoverHideTimer);
    pop.onmouseleave = () => { popoverHideTimer = window.setTimeout(closeCitationPopover, 200); };
    pop.onclick = (event) => {
      const btn = event.target.closest('[data-peek-item]');
      if (!btn) return;
      const item = items[Number(btn.dataset.peekItem)];
      closeCitationPopover();
      if (item) openSourcePeek(item);
    };
    popoverEl = pop;
  }

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && popoverEl) {
      event.preventDefault();
      closeCitationPopover();
    }
  });

  // ---------- Live Source Peek Panel (in right rail, preserves editor cursor/scroll) ----------
  const peekPanel = $('[data-source-peek]');
  const peekTitle = $('[data-peek-title]');
  const peekMeta = $('[data-peek-meta]');
  const peekNav = $('[data-peek-nav]');
  const peekPrev = $('[data-peek-prev]');
  const peekNext = $('[data-peek-next]');
  const peekPageLabel = $('[data-peek-page-label]');
  const peekFullReader = $('[data-peek-full-reader]');
  const peekStage = $('[data-peek-stage]');
  const peekCanvas = $('[data-peek-canvas]');
  const peekHighlights = $('[data-peek-highlights]');
  const peekTextLayer = $('[data-peek-text-layer]');
  const peekManual = $('[data-peek-manual]');
  let peekState = null;

  function closeSourcePeek() {
    if (!peekPanel) return;
    peekPanel.hidden = true;
    peekState = null;
    $('[data-source-pane]')?.classList.remove('is-peeking');
    restoreSelection();
    editor?.commands.focus();
  }

  $('[data-peek-close]')?.addEventListener('click', closeSourcePeek);

  async function renderPeekPage(pageNum) {
    if (!peekState || !peekState.pdf) return;
    const stageWidth = Math.max((peekStage?.clientWidth || 340) - 16, 200);
    const liveQuote = getQuotes().find(q => quoteKey(q) === peekState.item.key);
    const anchorItems = liveQuote?.anchor?.rects?.length
      ? [{ quoteId: liveQuote.id, quote: liveQuote.quote, color: liveQuote.color || peekState.book.color || 'cover-teal', rects: liveQuote.anchor.rects }]
      : [];
    const rendered = await pdfView.renderPdfPage({
      pdf: peekState.pdf,
      pageNumber: pageNum,
      canvas: peekCanvas,
      textLayer: peekTextLayer,
      highlightLayer: peekHighlights,
      maxWidth: stageWidth,
      maxHeight: 480,
      zoom: 1,
      anchorItems,
      highlightQuery: peekState.item.quote || '',
      highlightColor: peekState.book.color || peekState.item.color || 'cover-teal',
    });
    peekState.page = rendered.pageNumber;
    const frame = peekCanvas.parentElement;
    if (frame) {
      frame.style.width = `${rendered.width}px`;
      frame.style.height = `${rendered.height}px`;
    }
    peekPageLabel.textContent = `Page ${rendered.pageNumber} of ${peekState.pdf.numPages}`;
    peekPrev.disabled = rendered.pageNumber <= 1;
    peekNext.disabled = rendered.pageNumber >= peekState.pdf.numPages;
    peekFullReader.href = `reader.html?id=${encodeURIComponent(peekState.book.id)}&page=${encodeURIComponent(rendered.pageNumber)}&draft=${encodeURIComponent(id)}`;
  }

  peekPrev?.addEventListener('click', () => peekState && renderPeekPage(peekState.page - 1));
  peekNext?.addEventListener('click', () => peekState && renderPeekPage(peekState.page + 1));

  async function openSourcePeek(item) {
    if (!peekPanel || !item) return;
    const prevScrollY = window.scrollY;
    // On mobile, open the drawer so the peek panel is visible
    if (window.matchMedia('(max-width: 1000px)').matches && !drawerOpen) {
      drawerTrigger?.click();
    }
    peekPanel.hidden = false;
    // The peek takes over the whole "At hand" pane; closing it brings the list back.
    $('[data-source-pane]')?.classList.add('is-peeking');
    peekTitle.textContent = item.sourceTitle || 'Source';
    peekMeta.textContent = citation(item);

    const book = item.bookId ? getBooks().find(b => String(b.id) === String(item.bookId)) : null;
    if (book && (book.pdfUrl || book.pdfBlob) && pdfView) {
      peekManual.hidden = true;
      peekStage.hidden = false;
      peekNav.hidden = false;
      peekFullReader.hidden = false;
      peekPageLabel.textContent = 'Loading PDF…';
      try {
        const pdf = await pdfView.openPdfDocument(book);
        peekState = { book, pdf, item, page: item.page || 1 };
        await renderPeekPage(item.page || 1);
      } catch (err) {
        peekStage.hidden = true;
        peekNav.hidden = true;
        peekManual.hidden = false;
        peekManual.innerHTML = `<p>${html(err.message || 'Could not load PDF preview.')}</p><blockquote>${html(item.quote || '')}</blockquote>`;
      }
    } else {
      peekStage.hidden = true;
      peekNav.hidden = true;
      peekFullReader.hidden = true;
      peekManual.hidden = false;
      peekManual.innerHTML = `<blockquote>${html(item.quote || '')}</blockquote>${item.note ? `<p class="quote-annotation">${html(item.note)}</p>` : ''}`;
    }
    window.scrollTo({ top: prevScrollY });
  }

  // ---------- Multi-source Inline Citation Picker Dialog ----------
  function openCitationPicker(replaceRange = null) {
    const dialog = document.createElement('dialog');
    dialog.className = 'writing-dialog citation-picker-dialog';
    dialog.setAttribute('aria-labelledby', 'cite-picker-title');
    dialog.innerHTML = `<form class="citation-picker-form">
      <div class="section-header">
        <div><p class="eyebrow">Cross-text citation</p><h2 id="cite-picker-title">Cite passages</h2></div>
        <button class="dialog-close" type="button" aria-label="Close citation picker" data-cancel>×</button>
      </div>
      <label class="field-label"><span class="sr-only">Filter passages to cite</span><input class="field-input" type="search" data-cite-search placeholder="Search across all books and quotes…"></label>
      <div class="citation-picker-list" data-cite-list></div>
      <p class="form-error" role="alert" hidden></p>
      <div class="modal-actions">
        <span class="citation-picker-count" data-cite-count>0 selected (1–8)</span>
        <button class="ghost-action" type="button" data-cancel>Cancel</button>
        <button class="primary-action" type="submit" disabled>Insert citation</button>
      </div>
    </form>`;
    document.body.append(dialog);

    const searchInput = dialog.querySelector('[data-cite-search]');
    const listSlot = dialog.querySelector('[data-cite-list]');
    const countSlot = dialog.querySelector('[data-cite-count]');
    const submitBtn = dialog.querySelector('[type=submit]');
    const errorSlot = dialog.querySelector('.form-error');
    const selectedKeys = new Set();

    const renderList = () => {
      const matches = rankQuotes(getQuotes(), searchInput.value, '', '');
      listSlot.innerHTML = matches.length ? matches.map(q => {
        const key = quoteKey(q);
        const checked = selectedKeys.has(key) ? 'checked' : '';
        return `<label class="citation-picker-row">
          <input type="checkbox" value="${html(key)}" ${checked}>
          <span class="swatch-dot ${html(q.color || 'cover-teal')}" aria-hidden="true"></span>
          <div class="citation-picker-body">
            <strong>${html(citation(q))}</strong>
            <span>${html(excerpt(q.quote, 140))}</span>
          </div>
        </label>`;
      }).join('') : '<p class="empty-state">No quotes found. Add a quote in your library first.</p>';
      countSlot.textContent = `${selectedKeys.size} selected (1–8)`;
      submitBtn.disabled = selectedKeys.size < 1 || selectedKeys.size > 8;
    };

    searchInput.oninput = renderList;
    listSlot.onchange = (event) => {
      const cb = event.target.closest('input[type=checkbox]');
      if (!cb) return;
      if (cb.checked) {
        if (selectedKeys.size >= 8) {
          cb.checked = false;
          errorSlot.textContent = 'Select at most 8 passages per citation.';
          errorSlot.hidden = false;
          return;
        }
        selectedKeys.add(cb.value);
      } else {
        selectedKeys.delete(cb.value);
      }
      errorSlot.hidden = true;
      countSlot.textContent = `${selectedKeys.size} selected (1–8)`;
      submitBtn.disabled = selectedKeys.size < 1 || selectedKeys.size > 8;
    };

    dialog.querySelectorAll('[data-cancel]').forEach(btn => { btn.onclick = () => dialog.close(); });
    dialog.addEventListener('close', () => {
      dialog.remove();
      restoreSelection();
      editor.commands.focus();
    }, { once: true });

    dialog.querySelector('form').onsubmit = (event) => {
      event.preventDefault();
      const all = getQuotes();
      const items = [...selectedKeys].map(k => all.find(q => quoteKey(q) === k)).filter(Boolean).map(sourceSnapshot);
      if (!items.length) return;
      dialog.close();
      const chain = editor.chain().focus();
      if (replaceRange) {
        chain.deleteRange(replaceRange);
      } else {
        restoreSelection();
      }
      chain.insertContent([{ type: 'inlineCitation', attrs: { items } }, { type: 'text', text: ' ' }]).run();
      renderSourceResults();
    };

    renderList();
    dialog.showModal();
    searchInput.focus();
  }

  // ---------- Custom Tiptap Nodes ----------
  const InlineCitation = Node.create({
    name: 'inlineCitation',
    group: 'inline',
    inline: true,
    atom: true,
    selectable: true,
    addAttributes() {
      return {
        items: {
          default: [],
          parseHTML: el => {
            try { return JSON.parse(el.dataset.inlineCitation || '[]'); } catch { return []; }
          },
          renderHTML: attrs => ({ 'data-inline-citation': JSON.stringify(attrs.items || []) }),
        },
      };
    },
    parseHTML() {
      return [{ tag: 'span[data-inline-citation]' }];
    },
    renderHTML({ node }) {
      const items = node.attrs.items || [];
      return ['span', { class: 'inline-citation', 'data-inline-citation': JSON.stringify(items) }, formatInlinePillLabel(items)];
    },
    addNodeView() {
      return ({ node }) => {
        let current = node;
        const dom = document.createElement('span');
        dom.className = 'inline-citation';
        dom.tabIndex = 0;
        dom.setAttribute('role', 'button');
        dom.contentEditable = 'false';

        const redraw = () => {
          const items = current.attrs.items || [];
          const label = formatInlinePillLabel(items);
          const fullCitations = items.map(citation).join('; ');
          dom.dataset.inlineCitation = JSON.stringify(items);
          dom.setAttribute('aria-label', `Citation: ${fullCitations}. Press Enter or click to peek source.`);
          const dots = items.slice(0, 3).map(it => `<span class="inline-dot ${html(it.color || 'cover-teal')}" aria-hidden="true"></span>`).join('');
          dom.innerHTML = `${dots}<span class="inline-citation-label">${html(label)}</span>`;
        };

        dom.addEventListener('mouseenter', () => openCitationPopover(dom, current.attrs.items || []));
        dom.addEventListener('mouseleave', () => { popoverHideTimer = window.setTimeout(closeCitationPopover, 250); });
        dom.addEventListener('focus', () => openCitationPopover(dom, current.attrs.items || []));
        dom.addEventListener('blur', (event) => {
          if (!popoverEl || !popoverEl.contains(event.relatedTarget)) {
            popoverHideTimer = window.setTimeout(closeCitationPopover, 150);
          }
        });
        dom.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopPropagation();
          closeCitationPopover();
          const list = current.attrs.items || [];
          const preferred = list.find(it => it.kind === 'pdf' && it.bookId) || list[0];
          if (preferred) openSourcePeek(preferred);
        });
        dom.addEventListener('keydown', (event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            closeCitationPopover();
            const list = current.attrs.items || [];
            const preferred = list.find(it => it.kind === 'pdf' && it.bookId) || list[0];
            if (preferred) openSourcePeek(preferred);
          } else if (event.key === 'Escape') {
            event.preventDefault();
            closeCitationPopover();
          }
        });

        redraw();
        return {
          dom,
          update(next) {
            if (next.type.name !== 'inlineCitation') return false;
            current = next;
            redraw();
            return true;
          },
          stopEvent: () => true,
          ignoreMutation: () => true,
        };
      };
    },
  });

  const CitationSuggestion = Extension.create({
    name: 'citationSuggestion',
    addProseMirrorPlugins() {
      return [
        Suggestion({
          editor: this.editor,
          char: '@',
          allowSpaces: false,
          startOfLine: false,
          render: () => ({
            onStart(props) {
              openCitationPicker(props.range);
            },
            onUpdate() {},
            onExit() {},
          }),
        }),
      ];
    },
  });

  const SourcedQuote = Node.create({
    name: 'sourcedQuote', group: 'block', atom: true, selectable: true,
    addAttributes() {
      return Object.fromEntries(Object.entries({ key: '', quoteId: '', bookId: '', kind: 'manual', quote: '', note: '', sourceTitle: '', author: '', page: null, color: 'cover-teal', year: '', missing: false }).map(([name, value]) => [name, { default: value }]));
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
        const peek = document.createElement('button'); peek.type = 'button'; peek.textContent = 'Peek source';
        const open = document.createElement('button'); open.type = 'button'; open.textContent = 'Open source ↗';
        const replace = document.createElement('button'); replace.type = 'button'; replace.textContent = 'Update from source';
        const remove = document.createElement('button'); remove.type = 'button'; remove.textContent = 'Remove';
        actions.append(peek, open, replace, remove); dom.append(label, passage, caption, actions);
        const redraw = () => {
          passage.textContent = current.attrs.quote;
          caption.textContent = citation(current.attrs);
          open.hidden = current.attrs.kind !== 'pdf';
          const hasBook = getBooks().some(book => String(book.id) === current.attrs.bookId);
          open.disabled = !hasBook;
          peek.disabled = current.attrs.kind === 'pdf' && !hasBook;
          replace.disabled = !getQuotes().some(quote => quoteKey(quote) === current.attrs.key);
          replace.title = replace.disabled ? 'This library quote is no longer available. Your copy is kept.' : 'Replace this copy with the current library quote';
          dom.dataset.quoteSnapshot = JSON.stringify(current.attrs);
        };
        peek.onclick = () => openSourcePeek(current.attrs);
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
    extensions: [
      StarterKit.configure({
        heading: { levels: [2, 3] }, code: false, codeBlock: false, horizontalRule: false,
        strike: false, underline: false, link: { openOnClick: false, autolink: false, defaultProtocol: 'https' },
      }),
      SourcedQuote,
      InlineCitation,
      CitationSuggestion,
    ],
    content: documentRecord.content,
    editorProps: { attributes: { role: 'textbox', 'aria-multiline': 'true', 'aria-label': 'Document body', spellcheck: 'true', 'data-placeholder': 'Start with a thought. Type @ to cite across texts, or insert a quote block.' } },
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
      if (command === 'cite') continue;
      const active = command === 'h2' || command === 'h3' ? editor.isActive('heading', { level: Number(command[1]) }) : editor.isActive(command);
      if (!['undo', 'redo'].includes(command)) button.setAttribute('aria-pressed', String(active));
      if (command === 'undo') button.disabled = !editor.can().undo();
      if (command === 'redo') button.disabled = !editor.can().redo();
    }
  }
  document.querySelectorAll('[data-format]').forEach(button => {
    button.onmousedown = event => event.preventDefault();
    button.onclick = () => {
      if (button.dataset.format === 'cite') { openCitationPicker(); return; }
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

  function usedCitationStats() {
    const keys = new Set();
    const bySource = new Map();
    const countItem = (attrs) => {
      if (attrs?.key) keys.add(attrs.key);
      const label = attrs?.sourceTitle || 'Untitled source';
      bySource.set(label, (bySource.get(label) || 0) + 1);
    };
    editor.state.doc.descendants(node => {
      if (node.type.name === 'sourcedQuote') countItem(node.attrs);
      else if (node.type.name === 'inlineCitation') (node.attrs.items || []).forEach(countItem);
    });
    return { keys, bySource };
  }

  function renderSourceResults() {
    const { keys: used, bySource } = usedCitationStats();
    const coverageSlot = $('[data-source-coverage]');
    if (coverageSlot) {
      if (sourceTab === 'used' && bySource.size) {
        coverageSlot.hidden = false;
        coverageSlot.innerHTML = `<span class="eyebrow">Evidence coverage</span><div class="coverage-chips">${[...bySource.entries()].map(([name, count]) => `<span class="coverage-chip">${html(name)} <strong>${count}</strong></span>`).join('')}</div>`;
      } else {
        coverageSlot.hidden = true;
      }
    }

    if (sourceTab === 'synthesis') {
      const q = (sourceQuery.value || '').trim().toLowerCase();
      const clusters = (getClusters ? getClusters() : []).filter(c => {
        if (!q) return true;
        const hay = `${c.title} ${c.claimNote || ''} ${(c.tags || []).join(' ')} ${(c.items || []).map(i => i.snapshot?.quote || '').join(' ')}`.toLowerCase();
        return hay.includes(q);
      });
      const list = $('[data-source-results]');
      list.innerHTML = clusters.length ? clusters.map(c => `
        <article class="source-result synthesis-rail-card">
          <div class="quote-card-topline"><strong>${html(c.title)}</strong><span class="note-type">${(c.items || []).length} passages</span></div>
          ${c.claimNote ? `<p>${html(c.claimNote)}</p>` : ''}
          <div class="synthesis-rail-items">${(c.items || []).map(it => `<span class="relation-pill relation-${html(it.relation)}">${html(it.relation)}</span> <small>${html(it.snapshot?.sourceTitle || 'Source')}</small>`).join(' · ')}</div>
          <div class="source-result-actions">
            <button class="ghost-action" data-insert-cluster-blocks="${html(c.id)}">Insert quotes ↙</button>
            <button class="text-button" data-insert-cluster-inline="${html(c.id)}">Insert inline cite</button>
          </div>
        </article>
      `).join('') : `<div class="source-empty"><span aria-hidden="true">❖</span><h3>No synthesis cards yet.</h3><p>Combine passages across books on the <a class="text-link" href="synthesis.html">Synthesis table</a> to insert them here.</p></div>`;
      $('[data-source-count]').textContent = `${clusters.length} ${clusters.length === 1 ? 'card' : 'cards'}`;
      return;
    }

    const pool = sourceTab === 'used' ? getQuotes().filter(q => used.has(quoteKey(q))) : getQuotes();
    const records = rankQuotes(pool, sourceQuery.value, sourceFilter.value, tagFilter.value);
    const list = $('[data-source-results]');
    list.innerHTML = records.length ? records.map(q => `<article class="source-result"><span class="source-citation"><span class="swatch-dot ${html(q.color || 'cover-teal')}" aria-hidden="true"></span>${html(citation(q))}</span><blockquote>${html(q.quote)}</blockquote>${q.note ? `<p>${html(q.note)}</p>` : ''}<div class="source-result-actions"><button class="ghost-action" data-insert-quote="${html(quoteKey(q))}">Insert quote <span aria-hidden="true">↙</span></button><button class="text-button" data-insert-inline="${html(quoteKey(q))}">Cite inline</button><button class="text-button" data-source-edit="${html(quoteKey(q))}">Edit</button>${used.has(quoteKey(q)) ? '<span class="source-used">Used here</span>' : ''}</div></article>`).join('') : `<div class="source-empty"><span aria-hidden="true">“</span><h3>${sourceTab === 'used' ? 'Your sources will gather here.' : 'Find the words you need.'}</h3><p>${sourceTab === 'used' ? 'Insert a quote or inline citation to keep its source alongside your writing.' : 'Search another source or paste a passage into your quote library.'}</p></div>`;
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
    for (const figure of document.querySelectorAll('.sourced-quote')) {
      const attrs = JSON.parse(figure.dataset.quoteSnapshot);
      const buttons = figure.querySelectorAll('button');
      const hasBook = getBooks().some(book => String(book.id) === attrs.bookId);
      if (buttons[0]) buttons[0].disabled = attrs.kind === 'pdf' && !hasBook;
      if (buttons[1]) buttons[1].disabled = !hasBook;
      if (buttons[2]) buttons[2].disabled = !getQuotes().some(q => quoteKey(q) === attrs.key);
    }
  }
  sourceQuery.oninput = renderSourceResults; sourceFilter.onchange = renderSourceResults; tagFilter.onchange = renderSourceResults;
  document.querySelectorAll('[data-source-tab]').forEach(button => button.onclick = () => {
    sourceTab = button.dataset.sourceTab;
    document.querySelectorAll('[data-source-tab]').forEach(b => b.setAttribute('aria-pressed', String(b === button)));
    renderSourceResults();
  });
  $('[data-source-results]').onclick = async event => {
    const clusterBlocks = event.target.closest('[data-insert-cluster-blocks]');
    const clusterInline = event.target.closest('[data-insert-cluster-inline]');
    if (clusterBlocks || clusterInline) {
      const cid = clusterBlocks?.dataset.insertClusterBlocks || clusterInline?.dataset.insertClusterInline;
      const cluster = (getClusters ? getClusters() : []).find(c => String(c.id) === String(cid));
      if (!cluster) return;
      closeDrawer(false); restoreSelection();
      const snapshots = (cluster.items || []).map(it => it.snapshot).filter(Boolean);
      if (clusterInline) {
        const paraContent = [];
        if (cluster.claimNote) paraContent.push({ type: 'text', text: `${cluster.claimNote} ` });
        else paraContent.push({ type: 'text', text: `${cluster.title} ` });
        paraContent.push({ type: 'inlineCitation', attrs: { items: snapshots.slice(0, 8) } });
        paraContent.push({ type: 'text', text: ' ' });
        editor.chain().focus().insertContent([{ type: 'paragraph', content: paraContent }, { type: 'paragraph' }]).run();
      } else {
        const nodes = [{ type: 'heading', attrs: { level: 3 }, content: [{ type: 'text', text: cluster.title }] }];
        if (cluster.claimNote) nodes.push({ type: 'paragraph', content: [{ type: 'text', text: cluster.claimNote }] });
        for (const snap of snapshots) nodes.push({ type: 'sourcedQuote', attrs: snap });
        nodes.push({ type: 'paragraph' });
        editor.chain().focus().insertContent(nodes).run();
      }
      renderSourceResults();
      return;
    }

    const insert = event.target.closest('[data-insert-quote]');
    const inlineBtn = event.target.closest('[data-insert-inline]');
    const edit = event.target.closest('[data-source-edit]');
    const key = insert?.dataset.insertQuote || inlineBtn?.dataset.insertInline || edit?.dataset.sourceEdit;
    if (!key) return;
    const quote = getQuotes().find(q => quoteKey(q) === key);
    if (!quote) return;
    if (edit) { await editQuote(quote); refreshSources(); return; }
    closeDrawer(false); restoreSelection();
    if (inlineBtn) {
      editor.chain().focus().insertContent([{ type: 'inlineCitation', attrs: { items: [sourceSnapshot(quote)] } }, { type: 'text', text: ' ' }]).run();
    } else {
      editor.chain().focus().insertContent([{ type: 'sourcedQuote', attrs: sourceSnapshot(quote) }, { type: 'paragraph' }]).run();
    }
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

  $('[data-export-document]').onclick = () => {
    const result = formatDocumentWithBibliography({ title: title.value, content: editor.getJSON() }, getBooks(), getSources ? getSources() : [], 'markdown');
    download(`${fileName(title.value)}.md`, result.text);
  };

  $('[data-export-styled]')?.addEventListener('click', () => {
    const dialog = document.createElement('dialog');
    dialog.className = 'writing-dialog';
    dialog.setAttribute('aria-labelledby', 'biblio-export-title');
    dialog.innerHTML = `<form>
      <div class="section-header"><div><p class="eyebrow">Citations & References</p><h2 id="biblio-export-title">Export with bibliography</h2></div><button class="dialog-close" type="button" aria-label="Close export dialog" data-cancel>×</button></div>
      <label class="field-label"><span>Citation style</span>
        <select class="field-input" name="style">
          <option value="markdown">Markdown (default)</option>
          <option value="apa">APA 7</option>
          <option value="mla">MLA 9</option>
          <option value="chicago">Chicago (Author-Date)</option>
          <option value="bibtex">BibTeX (.bib)</option>
        </select>
      </label>
      <div class="biblio-warning" data-biblio-warning hidden role="status"></div>
      <pre class="biblio-preview" data-biblio-preview></pre>
      <div class="modal-actions">
        <button class="ghost-action" type="button" data-cancel>Cancel</button>
        <button class="primary-action" type="submit">Download</button>
      </div>
    </form>`;
    document.body.append(dialog);
    const select = dialog.querySelector('select[name=style]');
    const warning = dialog.querySelector('[data-biblio-warning]');
    const preview = dialog.querySelector('[data-biblio-preview]');
    let latest;
    const refresh = () => {
      latest = formatDocumentWithBibliography({ title: title.value, content: editor.getJSON() }, getBooks(), getSources ? getSources() : [], select.value);
      if (latest.missingYearSources.length && select.value !== 'markdown') {
        warning.hidden = false;
        warning.textContent = `Missing publication year (degraded to n.d.): ${latest.missingYearSources.join(', ')}`;
      } else {
        warning.hidden = true;
      }
      preview.textContent = latest.text;
    };
    select.onchange = refresh;
    dialog.querySelectorAll('[data-cancel]').forEach(btn => { btn.onclick = () => dialog.close(); });
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
    dialog.querySelector('form').onsubmit = (event) => {
      event.preventDefault();
      const ext = select.value === 'bibtex' ? 'bib' : 'md';
      download(`${fileName(title.value)}-${select.value}.${ext}`, latest.text, 'text/plain');
      dialog.close();
    };
    refresh();
    dialog.showModal();
  });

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
  window.addEventListener('pagehide', () => { clearTimeout(saveTimer); closeCitationPopover(); editor.destroy(); });
  refreshSources(); updateToolbar();
  setSaveStatus(documentRecord.dirty ? 'Draft recovered on this device · syncing…' : documentRecord.storageMode === 'backend' ? 'Saved' : 'Saved on this device');
  if (documentRecord.dirty) saveRemote();
  return { id, refreshSources, navigate, insertContent: (nodes) => editor.chain().focus().insertContent(nodes).run() };
}
