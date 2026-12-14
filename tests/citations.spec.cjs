const { test, expect } = require('@playwright/test');
const fs = require('node:fs/promises');
const { gotoReady, pdfBuffer, clearBackend } = require('./helpers.cjs');

test.beforeEach(async ({ request }) => {
  await clearBackend(request);
});

async function seedCrossTextSources(request) {
  const b1Res = await request.post('/api/books/', {
    multipart: {
      pdf: { name: 'ishiguro.pdf', mimeType: 'application/pdf', buffer: pdfBuffer('Never Let Me Go') },
      title: 'Never Let Me Go',
      author: 'Kazuo Ishiguro',
      year: '2005',
      totalPages: '4',
    },
  });
  const book1 = (await b1Res.json()).book;
  await request.post(`/api/books/${book1.id}/captures/`, {
    data: { type: 'notes', quote: 'A passage worth keeping and thinking about.', note: 'Memory institutionalizes nostalgia.', tags: ['memory'], page: 2 },
  });

  // Second source intentionally omits publication year to test APA/MLA graceful degradation & warning
  const mqRes = await request.post('/api/manual-quotes/', {
    data: {
      quote: 'Action is never possible in isolation.',
      note: 'Public memory requires plurality.',
      sourceTitle: 'The Human Condition',
      author: 'Hannah Arendt',
      tags: ['memory', 'plurality'],
      page: 118,
    },
  });
  const manual = (await mqRes.json()).quote;
  return { book1, manual };
}

test('Phase 2: @ multi-source inline citation, keyboard focus popover, Live Source Peek, backlinks, and bibliography', async ({ page, request }) => {
  const { book1 } = await seedCrossTextSources(request);

  await gotoReady(page, '/');
  await page.locator('[data-new-document]').first().click();
  await page.waitForURL('**/editor.html?id=*');
  await page.waitForSelector('html[data-ready="true"]');
  await page.locator('[data-document-title]').fill('Memory Synthesis');

  const body = page.locator('.ProseMirror');
  await body.click();
  await page.keyboard.type('Both authors treat memory as institutional ');
  // Type @ to trigger multi-source citation picker
  await page.keyboard.type('@');
  await expect(page.locator('dialog.citation-picker-dialog')).toBeVisible();

  // Select both cross-text sources
  const checkboxes = page.locator('dialog.citation-picker-dialog input[type=checkbox]');
  await expect(checkboxes).toHaveCount(2);
  await checkboxes.nth(0).check();
  await checkboxes.nth(1).check();
  await page.locator('dialog.citation-picker-dialog [type=submit]').click();
  await expect(page.locator('dialog.citation-picker-dialog')).toHaveCount(0);

  // Verify inline citation pill rendered and saved with schemaVersion 2
  const pill = body.locator('.inline-citation');
  await expect(pill).toHaveCount(1);
  await expect(pill).toContainText('Ishiguro, p. 2');
  await expect(pill).toContainText('Arendt, p. 118');
  await expect(page.locator('[data-save-status]')).toHaveText('Saved');

  const docId = new URL(page.url()).searchParams.get('id');
  const savedDoc = (await (await request.get(`/api/documents/${docId}/`)).json()).document;
  expect(savedDoc.schemaVersion).toBe(2);

  // Keyboard focus opens preview popover; axe-core passes with popover open; Escape closes
  await pill.focus();
  await expect(page.locator('[data-citation-popover]')).toBeVisible();
  await expect(page.locator('[data-citation-popover]')).toContainText('Memory institutionalizes nostalgia.');
  await page.addScriptTag({ path: require.resolve('axe-core') });
  const popViolations = await page.evaluate(async () => (await axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] } })).violations);
  expect(popViolations).toEqual([]);
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-citation-popover]')).toHaveCount(0);

  // Clicking the pill opens Live Source Peek in right rail without leaving editor.html and highlights matching text
  await pill.click();
  await expect(page).toHaveURL(/editor\.html\?id=/);
  await expect(page.locator('[data-source-peek]')).toBeVisible();
  await expect(page.locator('[data-peek-page-label]')).toHaveText('Page 2 of 4');
  await expect(page.locator('[data-peek-text-layer] .text-match-highlight').first()).toBeVisible();

  // axe-core passes with Live Source Peek open
  const peekViolations = await page.evaluate(async () => (await axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] } })).violations);
  expect(peekViolations).toEqual([]);
  await page.locator('[data-peek-close]').click();
  await expect(page.locator('[data-source-peek]')).toBeHidden();

  // Used here tab shows evidence coverage across both sources
  await page.locator('[data-source-tab=used]').click();
  await expect(page.locator('[data-source-coverage]')).toBeVisible();
  await expect(page.locator('[data-source-coverage]')).toContainText('Never Let Me Go');
  await expect(page.locator('[data-source-coverage]')).toContainText('The Human Condition');

  // Markdown export includes deduplicated References
  const dlPromise = page.waitForEvent('download');
  await page.locator('[data-export-document]').click();
  const md = await fs.readFile(await (await dlPromise).path(), 'utf8');
  expect(md).toContain('## References');
  expect(md).toContain('Never Let Me Go');
  expect(md).toContain('The Human Condition');

  // Styled bibliography dialog shows APA degradation + missing-year warning for The Human Condition
  await page.locator('[data-export-styled]').click();
  await page.locator('dialog select[name=style]').selectOption('apa');
  await expect(page.locator('[data-biblio-warning]')).toBeVisible();
  await expect(page.locator('[data-biblio-warning]')).toContainText('The Human Condition');
  await expect(page.locator('[data-biblio-preview]')).toContainText('(2005)');
  await expect(page.locator('[data-biblio-preview]')).toContainText('(n.d.)');
  await page.locator('dialog [data-cancel]').first().click();

  // Verify bidirectional "Cited in" backlinks on Quote Library & Shelf
  await gotoReady(page, '/notes.html');
  await expect(page.locator('[data-cited-in]').first()).toContainText('Memory Synthesis');

  await gotoReady(page, '/shelf.html');
  await expect(page.locator(`[data-book-grid] [data-cited-in]`)).toContainText('Memory Synthesis');
  expect(book1.id).toBeTruthy();
});
