const { test, expect } = require('@playwright/test');
const fs = require('node:fs/promises');
const { gotoReady, pdfBuffer, clearBackend } = require('./helpers.cjs');

async function seedSources(request) {
  const sources = [];
  for (const [title, quote, tags] of [['On Attention', 'Attention gives ordinary things a second life.', ['attention', 'reading']], ['On Memory', 'Memory is a conversation with an earlier self.', ['memory', 'reading']]]) {
    const response = await request.post('/api/books/', { multipart: { pdf: { name: title + '.pdf', mimeType: 'application/pdf', buffer: pdfBuffer(title) }, title, author: 'Reading sample', totalPages: '4' } });
    expect(response.ok()).toBeTruthy();
    const book = (await response.json()).book;
    const capture = await request.post(`/api/books/${book.id}/captures/`, { data: { type: 'notes', quote, note: 'My margin note.', tags, page: 2 } });
    sources.push({ ...book, capture: (await capture.json()).capture });
  }
  const manual = await request.post('/api/manual-quotes/', { data: { quote: 'A notebook brings distant voices together.', sourceTitle: 'Notebook fragments', author: 'A writer', tags: ['writing'], page: 12 } });
  return { books: sources, manual: (await manual.json()).quote };
}
async function newDocument(page, title = 'Across texts') {
  await gotoReady(page, '/');
  await page.locator('[data-new-document]').first().click();
  await page.waitForURL('**/editor.html?id=*');
  await page.waitForSelector('html[data-ready="true"]');
  await expect(page.locator('.ProseMirror')).toBeVisible();
  await page.locator('[data-document-title]').fill(title);
  return new URL(page.url()).searchParams.get('id');
}
async function waitSaved(page) { await expect(page.locator('[data-save-status]')).toHaveText('Saved'); }
async function offline(page) {
  await page.route('**/api/**', route => route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"Test offline mode"}' }));
}
async function fillQuote(page, values) {
  for (const [name, value] of Object.entries(values)) await page.locator(`dialog [name="${name}"]`).fill(value);
  await page.locator('dialog [type=submit]').click();
  await expect(page.locator('dialog')).toHaveCount(0);
}

test.beforeEach(async ({ request }) => {
  await clearBackend(request);
});

test('write formatted prose with two PDFs and a manual quote, export, and return from a source', async ({ page, request }, testInfo) => {
  const sources = await seedSources(request);
  const id = await newDocument(page);
  const body = page.locator('.ProseMirror');
  await body.click();
  await page.locator('[data-format=h2]').click();
  await page.keyboard.type('A shared idea');
  await page.keyboard.press('Enter');
  await page.locator('[data-format=bold]').click();
  await page.keyboard.type('My own argument.');
  await page.locator('[data-format=bold]').click();
  await page.keyboard.press('Enter');
  for (const word of ['Attention gives', 'Memory is', 'A notebook brings']) {
    await page.locator('[data-source-search]').fill(word);
    // Wait until the list shows only the matching quote, so the click can't
    // land on a stale result.
    await expect(page.locator('.source-result blockquote')).toHaveText([new RegExp(`^${word}`)]);
    await page.locator('[data-insert-quote]').click();
    // Inserting hands focus back to the editor a frame later. Typing the next
    // search before that happens sends the keystrokes into the document.
    await expect(body).toBeFocused();
  }
  await expect(body.locator('.sourced-quote')).toHaveCount(3);
  await expect(body.locator('h2')).toHaveText('A shared idea');
  await expect(body.locator('strong')).toHaveText('My own argument.');
  await waitSaved(page);
  const saved = (await (await request.get(`/api/documents/${id}/`)).json()).document;
  expect(JSON.stringify(saved.content)).toContain(sources.books[0].id);
  expect(JSON.stringify(saved.content)).toContain(sources.books[1].id);
  expect(JSON.stringify(saved.content)).toContain(sources.manual.id);
  const downloadPromise = page.waitForEvent('download');
  await page.locator('[data-export-document]').click();
  const file = await downloadPromise;
  const markdown = await fs.readFile(await file.path(), 'utf8');
  expect(markdown).toContain('## A shared idea');
  expect(markdown).toContain('**My own argument.**');
  expect(markdown).toContain('On Attention');
  expect(markdown).toContain('p. 12');
  await body.locator('.sourced-quote').first().getByRole('button', { name: 'Open source' }).click();
  await page.waitForURL('**/reader.html?*');
  await page.waitForSelector('html[data-ready="true"]');
  await expect(page.locator('#pageTotal')).toHaveText('4');
  await expect(page.locator('#pageJumpInput')).toHaveValue('2');
  await page.locator('[data-back-to-draft]').click();
  await page.waitForSelector('html[data-ready="true"]');
  await expect(body.locator('.sourced-quote')).toHaveCount(3);
  await expect(body.locator('strong')).toHaveText('My own argument.');
  await page.reload();
  await page.waitForSelector('html[data-ready="true"]');
  await expect(body.locator('.sourced-quote')).toHaveCount(3);
});

test('manual quotes and standalone writing work with no PDFs', async ({ page, request }) => {
  await gotoReady(page, '/notes.html');
  await page.locator('[data-new-quote]').first().click();
  await fillQuote(page, { quote: 'A passage from anywhere.', note: 'My own note.', sourceTitle: 'An essay', author: 'A writer', tags: 'essay, idea' });
  await expect(page.locator('.library-quote')).toHaveCount(1);
  await page.locator('[data-edit-quote-key]').click();
  await page.locator('dialog [name=quote]').fill('A cancelled edit');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.locator('.library-quote blockquote')).toHaveText('A passage from anywhere.');
  await page.locator('[data-edit-quote-key]').click();
  await fillQuote(page, { quote: 'A revised passage.', note: 'A revised annotation.' });
  await page.locator('[data-library-search]').fill('revised annotation');
  await expect(page.locator('.library-quote')).toHaveCount(1);
  await newDocument(page, 'An independent note');
  await page.locator('.ProseMirror').fill('I can write without uploading anything.');
  await waitSaved(page);
  expect((await (await request.get('/api/books/')).json()).books).toHaveLength(0);
});

test('library edits never replace a snapshot until explicitly updated; deletion keeps it', async ({ page, request }) => {
  const { manual } = await seedSources(request);
  await newDocument(page);
  await page.locator('[data-source-search]').fill('notebook brings');
  await expect(page.locator('.source-result blockquote')).toHaveText([/notebook brings/]);
  await page.locator('[data-insert-quote]').click();
  await page.locator('[data-source-edit]').click();
  await fillQuote(page, { quote: 'New library text.', sourceTitle: 'A renamed source' });
  await expect(page.locator('.sourced-quote blockquote')).toHaveText(manual.quote);
  await page.locator('.sourced-quote').getByRole('button', { name: 'Update from source' }).click();
  await expect(page.locator('.sourced-quote blockquote')).toHaveText('New library text.');
  await expect(page.locator('.sourced-quote figcaption')).toContainText('A renamed source');
  await waitSaved(page);
  await request.delete(`/api/manual-quotes/${manual.id}/`);
  await page.reload();
  await page.waitForSelector('html[data-ready="true"]');
  await expect(page.locator('.sourced-quote blockquote')).toHaveText('New library text.');
  await expect(page.locator('.sourced-quote').getByRole('button', { name: 'Update from source' })).toBeDisabled();
});

test('edit existing PDF capture text, annotation and page from the quote library', async ({ page, request }) => {
  const { books } = await seedSources(request);
  await gotoReady(page, '/notes.html');
  await page.locator('[data-library-search]').fill('Attention gives');
  await page.locator('[data-edit-quote-key]').click();
  await fillQuote(page, { quote: 'An edited PDF passage.', note: 'A changed margin note.', tags: 'revised', page: '3' });
  const book = (await (await request.get(`/api/books/${books[0].id}/`)).json()).book;
  expect(book.notes[0].id).toBe(books[0].capture.id);
  expect(book.notes[0].quote).toBe('An edited PDF passage.');
  expect(book.notes[0].page).toBe(3);
  await page.locator('[data-library-search]').fill('changed margin');
  await expect(page.locator('.library-quote')).toHaveCount(1);
});

test('recover backend-bound drafts after save failure and reload, then retry the same ID', async ({ page, request }) => {
  const id = await newDocument(page, 'Recovery');
  await page.locator('.ProseMirror').fill('Initial version.'); await waitSaved(page);
  const fail = route => route.request().method() === 'PATCH' ? route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"Unavailable"}' }) : route.continue();
  await page.route('**/api/documents/**', fail);
  await page.locator('.ProseMirror').fill('The newest words must survive.');
  await expect(page.locator('[data-retry-save]')).toBeVisible();
  await page.reload();
  await page.waitForSelector('html[data-ready="true"]');
  await expect(page.locator('.ProseMirror')).toContainText('The newest words must survive.');
  await page.unroute('**/api/documents/**', fail);
  await page.locator('[data-retry-save]').click(); await waitSaved(page);
  const documents = (await (await request.get('/api/documents/')).json()).documents;
  expect(documents).toHaveLength(1); expect(documents[0].id).toBe(id);
  expect(JSON.stringify(documents[0].content)).toContain('The newest words must survive.');
});

test('typing during a delayed save is serialized and preserves the latest edits', async ({ page, request }) => {
  const id = await newDocument(page); await waitSaved(page);
  let started = false;
  await page.route('**/api/documents/**', async route => {
    if (route.request().method() === 'PATCH' && !started) { started = true; await new Promise(resolve => setTimeout(resolve, 900)); }
    await route.continue();
  });
  await page.locator('.ProseMirror').fill('First pending edit.');
  await expect.poll(() => started).toBeTruthy();
  await page.locator('.ProseMirror').fill('Second edit wins.');
  await page.locator('[data-document-title]').fill('Latest title'); await waitSaved(page);
  const saved = (await (await request.get(`/api/documents/${id}/`)).json()).document;
  expect(saved.title).toBe('Latest title'); expect(JSON.stringify(saved.content)).toContain('Second edit wins.');
});

test('a conflicting server revision keeps the local draft and offers a recovered copy', async ({ page, request }) => {
  const id = await newDocument(page); await waitSaved(page);
  const doc = (await (await request.get(`/api/documents/${id}/`)).json()).document;
  await request.patch(`/api/documents/${id}/`, { data: { revision: doc.revision, title: 'Changed elsewhere' } });
  await page.locator('.ProseMirror').fill('My unsaved local version.');
  await expect(page.locator('[data-save-status]')).toContainText('Changed in another tab');
  await page.locator('[data-copy-draft]').click();
  await page.waitForURL(url => url.searchParams.get('id') !== id);
  await page.waitForSelector('html[data-ready="true"]');
  await expect(page.locator('.ProseMirror')).toContainText('My unsaved local version.');
  await waitSaved(page);
  expect((await (await request.get('/api/documents/')).json()).documents).toHaveLength(2);
});

test('browser-only documents and manual quotes persist through reload', async ({ page }) => {
  await offline(page);
  await newDocument(page, 'Local notebook');
  await page.locator('.ProseMirror').fill('Entirely on this device.');
  await expect(page.locator('[data-save-status]')).toHaveText('Saved on this device');
  await page.locator('[data-add-source-quote]').click();
  await fillQuote(page, { quote: 'Local passage.', sourceTitle: 'Local source' });
  await page.locator('[data-insert-quote]').click();
  await expect(page.locator('[data-save-status]')).toHaveText('Saved on this device');
  await page.reload();
  await page.waitForSelector('html[data-ready="true"]');
  await expect(page.locator('.ProseMirror')).toContainText('Entirely on this device.');
  await expect(page.locator('.sourced-quote blockquote')).toHaveText('Local passage.');
});

test('legacy IndexedDB upgrades and projects migrate once, preserving quote order and missing references', async ({ page }) => {
  await offline(page);
  await page.goto('/manifest.webmanifest');
  await page.evaluate(async () => {
    const request = indexedDB.open('reading-tracker', 1);
    await new Promise((resolve, reject) => { request.onupgradeneeded = () => request.result.createObjectStore('books', { keyPath: 'id' }); request.onsuccess = resolve; request.onerror = reject; });
    const db = request.result; const tx = db.transaction('books', 'readwrite');
    tx.objectStore('books').put({ id: 'old-book', title: 'My old source', totalPages: 20, currentPage: 3, notes: [{ id: 'old-quote', quote: 'A legacy passage.', page: 3, tags: [] }] });
    await new Promise(resolve => { tx.oncomplete = resolve; }); db.close();
    localStorage.setItem('quotebook-assignment-projects-v1', JSON.stringify([{ id: '92345678-1234-4234-8234-123456789abc', name: 'Existing project', quoteRefs: [{ bookId: 'old-book', quoteId: 'old-quote' }, { bookId: 'removed', quoteId: 'gone' }] }]));
  });
  await gotoReady(page, '/');
  await expect(page.locator('.document-open')).toHaveCount(1);
  await page.locator('.document-open').click();
  await page.waitForSelector('html[data-ready="true"]');
  await expect(page.locator('.sourced-quote').first()).toContainText('A legacy passage.');
  await expect(page.locator('.sourced-quote').nth(1)).toContainText('Source no longer available');
  await page.reload();
  await page.waitForSelector('html[data-ready="true"]');
  await page.locator('.editor-topbar a').click();
  await page.waitForSelector('html[data-ready="true"]');
  await expect(page.locator('.document-open')).toHaveCount(1);
  const downloadPromise = page.waitForEvent('download'); await page.locator('[data-backup-writing]').click();
  const backup = JSON.parse(await fs.readFile(await (await downloadPromise).path(), 'utf8'));
  expect(backup.version).toBe(3); expect(backup.projects).toHaveLength(1); expect(backup.documents).toHaveLength(1); expect(backup.books[0].notes[0].id).toBe('old-quote');
  page.once('dialog', dialog => dialog.accept()); await page.locator('[data-delete-document]').click();
  await expect(page.locator('.document-open')).toHaveCount(0); await page.reload();
  await page.waitForSelector('html[data-ready="true"]');
  await expect(page.locator('.document-open')).toHaveCount(0);
});

test('mobile sources drawer traps focus, closes with Escape and inserts a quote', async ({ page, request }) => {
  await seedSources(request);
  await page.setViewportSize({ width: 375, height: 812 });
  await newDocument(page);
  await page.locator('[data-open-sources]').click();
  await expect(page.locator('[data-source-pane]')).toHaveAttribute('aria-modal', 'true');
  await page.locator('[data-close-sources]').focus();
  await page.keyboard.press('Shift+Tab');
  expect(await page.evaluate(() => document.activeElement.closest('[data-source-pane]') !== null)).toBeTruthy();
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-open-sources]')).toBeFocused();
  await page.locator('[data-open-sources]').click();
  await page.locator('[data-source-search]').fill('notebook brings');
  await expect(page.locator('.source-result blockquote')).toHaveText([/notebook brings/]);
  await page.locator('[data-insert-quote]').click();
  await expect(page.locator('[data-source-pane]')).not.toBeVisible();
  await expect(page.locator('.sourced-quote')).toHaveCount(1);
  await expect(page.locator('.ProseMirror')).toBeFocused();
});

test('all writing screens fit five widths and pass automated accessibility checks', async ({ page, request }) => {
  const { books } = await seedSources(request);
  const id = await newDocument(page); await waitSaved(page);
  const paths = ['/', '/notes.html', '/shelf.html', `/editor.html?id=${id}`, `/quotes.html?id=${books[0].id}`, `/reader.html?id=${books[0].id}`];
  for (const path of paths) {
    await gotoReady(page, path);
    if (path.startsWith('/editor')) await expect(page.locator('.ProseMirror')).toBeVisible();
    else if (!path.startsWith('/reader')) await expect(page.locator('[data-app-status]')).toHaveCount(0);
    for (const width of [1440, 1024, 768, 375, 320]) {
      await page.setViewportSize({ width, height: 1000 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${path} at ${width}px`).toBeTruthy();
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.addScriptTag({ path: require.resolve('axe-core') });
    const violations = await page.evaluate(async () => (await axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] } })).violations.map(v => ({ id: v.id, nodes: v.nodes.map(n => n.target) })));
    expect(violations, path).toEqual([]);
  }
  await page.goto('/study.html'); await page.waitForURL('**/index.html');
  await page.waitForSelector('html[data-ready="true"]');
  await expect(page.locator('.nav-list')).not.toContainText('Reading plan');
});

test('source filters, remembered insertion position, undo and redo work together', async ({ page, request }) => {
  const { books } = await seedSources(request);
  await newDocument(page);
  const body = page.locator('.ProseMirror');
  // Type through ProseMirror's own key handling: `fill()` inserts via a DOM
  // mutation that ProseMirror reconciles asynchronously, which raced the
  // following Home key and left the caret at the end ~50% of runs.
  await body.click();
  await page.keyboard.type('Before. After.');
  // ProseMirror reads typed text back from the DOM asynchronously; moving the
  // caret before it has done so lets it put the caret back at the end.
  await expect(body.locator('p').first()).toHaveText('Before. After.');
  await expect(async () => {
    await page.keyboard.press('Home');
    for (let i = 0; i < 7; i++) await page.keyboard.press('ArrowRight');
    expect(await page.evaluate(() => getSelection().anchorOffset)).toBe(7);
  }).toPass({ timeout: 5000 });
  await page.locator('[data-source-filter]').selectOption(`pdf:${books[0].id}`);
  await page.locator('[data-source-tag]').selectOption('attention');
  await expect(page.locator('[data-insert-quote]')).toHaveCount(1);
  await page.locator('[data-insert-quote]').click();
  await expect(body.locator('p').first()).toHaveText('Before.');
  await expect(body.locator('.sourced-quote')).toHaveCount(1);
  await expect(body).toContainText('After.');
  await page.locator('[data-format=undo]').click();
  await expect(body.locator('.sourced-quote')).toHaveCount(0);
  await page.locator('[data-format=redo]').click();
  await expect(body.locator('.sourced-quote')).toHaveCount(1);
  await page.locator('[data-source-filter]').selectOption('');
  await page.locator('[data-source-tag]').selectOption('');
  await page.locator('[data-source-tab=used]').click();
  await expect(page.locator('[data-insert-quote]')).toHaveCount(1);
  await body.locator('.sourced-quote').getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(page.locator('[data-insert-quote]')).toHaveCount(0);
});

test('Markdown export retains italic text, links, lists and ordinary blockquotes', async ({ page, request }) => {
  const paragraph = (text, marks = []) => ({ type: 'paragraph', content: [{ type: 'text', text, marks }] });
  const response = await request.post('/api/documents/', { data: { title: 'Formatting', content: { type: 'doc', content: [
    paragraph('An italic thought', [{ type: 'italic' }]),
    paragraph('A linked source', [{ type: 'link', attrs: { href: 'https://example.org/essay_(revised)' } }]),
    { type: 'bulletList', content: [{ type: 'listItem', content: [paragraph('First point')] }] },
    { type: 'orderedList', attrs: { start: 3 }, content: [{ type: 'listItem', content: [paragraph('Third point')] }] },
    { type: 'blockquote', content: [paragraph('An ordinary quotation')] },
  ] } } });
  const { document } = await response.json();
  await gotoReady(page, `/editor.html?id=${document.id}`);
  await expect(page.locator('.ProseMirror em')).toHaveText('An italic thought');
  await expect(page.locator('.ProseMirror a')).toHaveAttribute('href', 'https://example.org/essay_(revised)');
  await expect(page.locator('.ProseMirror ul li')).toHaveText('First point');
  await expect(page.locator('.ProseMirror ol')).toHaveAttribute('start', '3');
  const download = page.waitForEvent('download'); await page.locator('[data-export-document]').click();
  const markdown = await fs.readFile(await (await download).path(), 'utf8');
  for (const value of ['*An italic thought*', '[A linked source](https://example.org/essay_%28revised%29)', '- First point', '3. Third point', '> An ordinary quotation']) expect(markdown).toContain(value);
});

test('failed explicit quote saves retain the form and retry without switching storage', async ({ page, request }) => {
  await gotoReady(page, '/notes.html');
  await page.locator('[data-new-quote]').first().click();
  await page.locator('dialog [name=quote]').fill('Keep this unsaved passage.');
  const fail = route => route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"Please retry"}' });
  await page.route('**/api/manual-quotes/**', fail);
  await page.locator('dialog [type=submit]').click();
  await expect(page.locator('dialog .form-error')).toHaveText('Please retry');
  await expect(page.locator('dialog [name=quote]')).toHaveValue('Keep this unsaved passage.');
  expect((await (await request.get('/api/manual-quotes/')).json()).quotes).toHaveLength(0);
  await page.unroute('**/api/manual-quotes/**', fail);
  await page.locator('dialog [type=submit]').click();
  await expect(page.locator('dialog')).toHaveCount(0);
  expect((await (await request.get('/api/manual-quotes/')).json()).quotes).toHaveLength(1);
});

test('cached editor opens a newly created document URL while fully offline', async ({ browser }) => {
  const context = await browser.newContext({ baseURL: 'http://127.0.0.1:8771', serviceWorkers: 'allow' });
  try {
    const page = await context.newPage();
    await gotoReady(page, '/');
    await page.evaluate(async () => { await navigator.serviceWorker.ready; });
    await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBeTruthy();
    await context.setOffline(true);
    await gotoReady(page, '/');
    await page.locator('[data-new-document]').first().click();
    await page.waitForURL('**/editor.html?id=*');
    await page.waitForSelector('html[data-ready="true"]');
    await expect(page.locator('.ProseMirror')).toBeVisible();
    await page.locator('.ProseMirror').fill('Words written without a connection.');
    await expect(page.locator('[data-retry-save]')).toBeVisible();
    await page.reload();
    await page.waitForSelector('html[data-ready="true"]');
    await expect(page.locator('.ProseMirror')).toContainText('Words written without a connection.');
  } finally { await context.close(); }
});
