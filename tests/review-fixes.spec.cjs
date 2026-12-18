// Regressions for issues found while reviewing afbe7dc (QuoteBook 2.0 merge).
const { test, expect } = require('@playwright/test');
const { gotoReady, pdfBuffer, clearBackend } = require('./helpers.cjs');

test.beforeEach(async ({ request }) => { await clearBackend(request); });

test('browser-mode restore sanitises untrusted book fields and previews new/same/conflict', async ({ page }) => {
  await page.route('**/api/**', route => route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"offline"}' }));
  await gotoReady(page, '/');
  const payload = { version: 3, books: [{ id: 'evil-1', title: 'Evil', color: 'x"><img src=x onerror="window.__pwned=1">', totalPages: '4"><img src=x onerror="window.__pwned=2">', currentPage: 2, notes: [] }] };
  await page.locator('[data-restore-writing]').click();
  await page.locator('input[name=backupFile]').setInputFiles({ name: 'b.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(payload)) });
  const preview = page.locator('[data-restore-preview]');
  await expect(preview).toContainText('New');
  await expect(preview).toContainText('Same');
  await expect(preview).toContainText('Conflict');
  await page.getByRole('button', { name: 'Restore notebook' }).click();
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await gotoReady(page, '/shelf.html');
  await expect(page.locator('body')).toContainText('Evil');
  expect(await page.evaluate(() => window.__pwned)).toBeUndefined();
  await expect(page.locator('.cover-teal').first()).toBeVisible();
});

test('command palette finds older quotes and keeps focus inside', async ({ page, request }) => {
  await request.post('/api/manual-quotes/', { data: { quote: 'zzunique oldest passage', sourceTitle: 'Old' } });
  for (let i = 0; i < 64; i++) await request.post('/api/manual-quotes/', { data: { quote: `Filler passage ${i}`, sourceTitle: 'Filler' } });
  await gotoReady(page, '/');
  await page.keyboard.press('Control+k');
  await page.locator('[data-palette-input]').fill('zzunique');
  await expect(page.locator('.palette-row')).toContainText('zzunique oldest passage');
  for (let i = 0; i < 4; i++) {
    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => Boolean(document.activeElement?.closest('[data-command-palette]')))).toBe(true);
  }
});

test('command palette never shows or opens rows from the previous query while page text is still searching', async ({ page, request }) => {
  await request.post('/api/manual-quotes/', { data: { quote: 'Filler passage', sourceTitle: 'Filler' } });
  const doc = (await (await request.post('/api/documents/', { data: { title: 'Zzunique draft', content: { type: 'doc', content: [{ type: 'paragraph' }] } } })).json()).document;
  await gotoReady(page, '/');
  await page.keyboard.press('Control+k');
  await expect(page.locator('.palette-row').filter({ hasText: 'Filler passage' })).toHaveCount(1);

  // Hold a write lock on the pageText store so every page-text search stays pending.
  await page.evaluate(async () => {
    const { openNotebookDatabase } = await import('/writing-store.js');
    const store = (await openNotebookDatabase()).transaction('pageText', 'readwrite').objectStore('pageText');
    const hold = () => { if (!window.__releasePageText) store.get('none').onsuccess = hold; };
    hold();
  });
  await page.locator('[data-palette-input]').fill('nothing matches this');
  await expect(page.locator('.palette-row')).toHaveCount(0);
  await expect(page.locator('[data-palette-results]')).toContainText('Searching PDF text');
  await page.locator('[data-palette-input]').fill('zzunique');
  await expect(page.locator('.palette-row')).toHaveCount(1);
  await expect(page.locator('.palette-row')).toContainText('Zzunique draft');

  // The superseded search finishing must not replace the newer results.
  await page.evaluate(async () => {
    window.__releasePageText = true;
    await (await import('/writing-store.js')).searchPageText('flush');
  });
  await expect(page.locator('.palette-row')).toContainText('Zzunique draft');
  await page.locator('[data-palette-input]').press('Enter');
  await page.waitForURL(`**/editor.html?id=${doc.id}`);
});

test('the empty-state "New synthesis card" button opens the card dialog', async ({ page }) => {
  await gotoReady(page, '/synthesis.html');
  await page.locator('[data-synthesis-view=cards]').click();
  await page.locator('[data-synthesis-cards-section] [data-new-synthesis-card]').click();
  await expect(page.locator('dialog[open]')).toBeVisible();
});

test('saving a quote from the reader keeps its anchor and offers the next step', async ({ page, request }) => {
  const book = (await (await request.post('/api/books/', { multipart: { pdf: { name: 'a.pdf', mimeType: 'application/pdf', buffer: pdfBuffer('Anchor test') }, title: 'Anchor test', totalPages: '4' } })).json()).book;
  await gotoReady(page, `/reader.html?id=${book.id}&page=2`);
  const span = page.locator('#textLayer span', { hasText: 'A passage worth keeping' }).first();
  await span.waitFor();
  await span.selectText();
  await expect(page.locator('[data-note-form] textarea[name=quote]')).not.toHaveValue('');
  await page.locator('[data-note-form] textarea[name=note]').fill('Why it matters.');
  await page.locator('[data-note-form] button[type=submit]').click();
  await expect(page.locator('[data-capture-next]')).toBeVisible();
  await expect(page.locator('[data-capture-use]')).toHaveAttribute('href', 'index.html');
  const notes = (await (await request.get(`/api/books/${book.id}/`)).json()).book.notes;
  expect(notes).toHaveLength(1);
  expect(notes[0].anchor?.rects?.length).toBeGreaterThan(0);
});

async function axeViolations(page) {
  await page.addScriptTag({ path: require.resolve('axe-core') });
  return page.evaluate(async () => (await axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] } })).violations.map(v => v.id));
}

test('new review UI states pass axe: restore preview table and reader next-step', async ({ page, request }) => {
  await gotoReady(page, '/');
  await page.locator('[data-restore-writing]').click();
  await page.locator('input[name=backupFile]').setInputFiles({ name: 'b.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ version: 3, manualQuotes: [{ id: 'f3b0b1b2-0000-4000-8000-000000000001', quote: 'Q' }] })) });
  await expect(page.locator('[data-restore-preview] table')).toBeVisible();
  expect(await axeViolations(page)).toEqual([]);
  const book = (await (await request.post('/api/books/', { multipart: { pdf: { name: 'a.pdf', mimeType: 'application/pdf', buffer: pdfBuffer('Axe') }, title: 'Axe', totalPages: '4' } })).json()).book;
  await gotoReady(page, `/reader.html?id=${book.id}`);
  await page.locator('[data-note-form] textarea[name=quote]').fill('A passage worth keeping and thinking about.');
  await page.locator('[data-note-form] button[type=submit]').click();
  await expect(page.locator('[data-capture-next]')).toBeVisible();
  expect(await axeViolations(page)).toEqual([]);
});

test('synthesis page fits every width and passes axe', async ({ page }) => {
  for (const width of [1440, 1024, 768, 375, 320]) {
    await page.setViewportSize({ width, height: 900 });
    await gotoReady(page, '/synthesis.html');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  expect(await axeViolations(page)).toEqual([]);
});

test('a full ZIP backup brings books, quotes and their PDFs back after a total loss', async ({ page, request }) => {
  const upload = await request.post('/api/books/', { multipart: { title: 'Zip Restore Book', author: 'A. Author', totalPages: '2', pdf: { name: 'zip-restore.pdf', mimeType: 'application/pdf', buffer: pdfBuffer() } } });
  expect(upload.status()).toBe(201);
  const bookId = (await upload.json()).book.id;
  await request.post(`/api/books/${bookId}/captures/`, { data: { type: 'notes', quote: 'A passage that must survive.', page: 1 } });
  const zip = await (await request.get('/api/backup/full.zip')).body();
  await clearBackend(request);

  await gotoReady(page, '/');
  await page.locator('[data-restore-writing]').click();
  await expect(page.getByRole('link', { name: 'Download full backup (.zip)' })).toBeVisible();
  await page.locator('input[name=backupFile]').setInputFiles({ name: 'quotebook-full-backup.zip', mimeType: 'application/zip', buffer: zip });
  const pdfRow = page.locator('[data-restore-preview] tr', { hasText: 'PDF files' });
  await expect(pdfRow.locator('td').first()).toHaveText('1');
  await page.getByRole('button', { name: 'Restore notebook' }).click();
  await expect(page.locator('dialog[open]')).toHaveCount(0);

  const book = (await (await request.get(`/api/books/${bookId}/`)).json()).book;
  expect(book.hasPdf).toBe(true);
  expect(book.notes.map(n => n.quote)).toContain('A passage that must survive.');
  const pdf = await (await request.get(book.pdfUrl)).body();
  expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
});

test('browser-only mode hides ZIP restore and explains why', async ({ page }) => {
  await page.route('**/api/**', route => route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"offline"}' }));
  await gotoReady(page, '/');
  await page.locator('[data-restore-writing]').click();
  await expect(page.getByRole('link', { name: /full backup/ })).toHaveCount(0);
  await page.locator('input[name=backupFile]').setInputFiles({ name: 'b.zip', mimeType: 'application/zip', buffer: Buffer.from('PK') });
  await expect(page.locator('dialog .form-error')).toContainText('local server');
});

test('pressing Enter between keywords in the reader keeps them as separate tags', async ({ page, request }) => {
  const upload = await request.post('/api/books/', { multipart: { title: 'Keyword Book', author: 'A. Author', totalPages: '2', pdf: { name: 'keywords.pdf', mimeType: 'application/pdf', buffer: pdfBuffer() } } });
  const bookId = (await upload.json()).book.id;
  await gotoReady(page, `/reader.html?id=${bookId}`);
  const form = page.locator('[data-note-form]');
  await form.locator('[name="quote"]').fill('A passage worth keeping.');
  const tags = form.locator('[name="tags"]');
  await tags.click();
  await page.keyboard.type('attention');
  await page.keyboard.press('Enter');
  await page.keyboard.type('simplicity');
  await page.keyboard.press(',');
  await page.keyboard.type('focus');
  await expect.poll(() => page.locator('[data-keyword-chips] [data-remove-keyword]').evaluateAll(els => els.map(e => e.dataset.removeKeyword)))
    .toEqual(['attention', 'simplicity', 'focus']);
  await form.locator('button[type="submit"]').click();
  await expect(page.locator('[data-capture-next]')).toBeVisible();
  const book = (await (await request.get(`/api/books/${bookId}/`)).json()).book;
  expect(book.notes[0].tags).toEqual(['attention', 'simplicity', 'focus']);
});

test('a quote used twice in one document gets a single "Cited in" backlink', async ({ page }) => {
  await gotoReady(page, '/');
  const refs = await page.evaluate(async () => {
    const { buildCitationIndex } = await import('/writing-store.js');
    const content = { type: 'doc', content: [
      { type: 'paragraph', content: [{ type: 'inlineCitation', attrs: { items: [{ key: 'q1' }] } }] },
      { type: 'sourcedQuote', attrs: { key: 'q1' } },
    ] };
    return buildCitationIndex([{ id: 'd1', title: 'Draft', content }, { id: 'd2', title: 'Other', content }]).get('q1');
  });
  expect(refs.map(r => r.documentId)).toEqual(['d1', 'd2']);
});
