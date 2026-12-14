const { test, expect } = require('@playwright/test');
const { gotoReady, pdfBuffer, clearBackend } = require('./helpers.cjs');

test.beforeEach(async ({ request }) => {
  await clearBackend(request);
});

test('Phase 4: persistent PDF highlight anchors across reload & zoom, click focus, Compare split view, in-book search, and Cmd/Ctrl+K palette', async ({ page, request }) => {
  const b1 = (await (await request.post('/api/books/', {
    multipart: {
      pdf: { name: 'first.pdf', mimeType: 'application/pdf', buffer: pdfBuffer('First Reading') },
      title: 'First Reading',
      author: 'Author One',
      totalPages: '4',
    },
  })).json()).book;

  const b2 = (await (await request.post('/api/books/', {
    multipart: {
      pdf: { name: 'second.pdf', mimeType: 'application/pdf', buffer: pdfBuffer('Second Reading') },
      title: 'Second Reading',
      author: 'Author Two',
      totalPages: '4',
    },
  })).json()).book;

  const doc = (await (await request.post('/api/documents/', {
    data: { title: 'Target Draft For Jump', content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Draft body' }] }] } },
  })).json()).document;

  await gotoReady(page, `/reader.html?id=${b1.id}`);
  await expect(page.locator('#textLayerStatus')).toContainText('Selectable text ready');

  // Programmatically select a span in #textLayer to produce a real DOM Range & anchor rects
  await page.evaluate(() => {
    const spans = [...document.querySelectorAll('#textLayer span')];
    const target = spans.find(s => s.textContent.includes('passage')) || spans[0];
    const range = document.createRange();
    range.selectNodeContents(target);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
  });
  await expect(page.locator('#saveSelectedQuote')).toBeVisible();
  await page.locator('#saveSelectedQuote').click();

  // Persistent highlight appears on the PDF page
  const highlight = page.locator('#pdfHighlightLayer .pdf-anchor-highlight').first();
  await expect(highlight).toBeVisible();

  const measureRelative = async () => page.evaluate(() => {
    const canvas = document.getElementById('pdfCanvas').getBoundingClientRect();
    const hl = document.querySelector('#pdfHighlightLayer .pdf-anchor-highlight').getBoundingClientRect();
    return {
      rx: (hl.left - canvas.left) / canvas.width,
      ry: (hl.top - canvas.top) / canvas.height,
      rw: hl.width / canvas.width,
      rh: hl.height / canvas.height,
      cw: canvas.width,
      ch: canvas.height,
    };
  });

  const beforeReload = await measureRelative();

  // Reload page: highlight persists at the same normalized position
  await gotoReady(page, `/reader.html?id=${b1.id}`);
  await expect(highlight).toBeVisible();
  const afterReload = await measureRelative();
  expect(Math.abs((afterReload.rx - beforeReload.rx) * afterReload.cw)).toBeLessThanOrEqual(2);
  expect(Math.abs((afterReload.ry - beforeReload.ry) * afterReload.ch)).toBeLessThanOrEqual(2);

  // Zoom out (0.85x) and zoom in (1.45x): highlight rect deviation stays <= 2px
  await page.locator('#zoomOut').click();
  await expect(page.locator('#zoomStatus')).toHaveText('85%');
  const at85 = await measureRelative();
  expect(Math.abs((at85.rx - beforeReload.rx) * at85.cw)).toBeLessThanOrEqual(2);
  expect(Math.abs((at85.ry - beforeReload.ry) * at85.ch)).toBeLessThanOrEqual(2);

  for (let i = 0; i < 4; i++) await page.locator('#zoomIn').click();
  await expect(page.locator('#zoomStatus')).toHaveText('145%');
  const at145 = await measureRelative();
  expect(Math.abs((at145.rx - beforeReload.rx) * at145.cw)).toBeLessThanOrEqual(2);
  expect(Math.abs((at145.ry - beforeReload.ry) * at145.ch)).toBeLessThanOrEqual(2);

  // Click highlight focuses corresponding quote card in Page quotes mode
  await highlight.click();
  await expect(page.locator('[data-page-quotes-panel]')).toBeVisible();
  await expect(page.locator('[data-reader-page-quotes] .quote-card.is-focused')).toHaveCount(1);

  // In-book search finds "Page 3" and jumps directly to page 3
  await page.locator('[data-reader-search]').fill('Page 3');
  await page.locator('[data-reader-search-btn]').click();
  await expect(page.locator('[data-jump-search-page="3"]')).toBeVisible();
  await page.locator('[data-jump-search-page="3"]').click();
  await expect(page.locator('#pageJumpInput')).toHaveValue('3');

  // Compare split view opens second book and flips its page independently
  await page.locator('[data-toggle-compare]').click();
  await expect(page.locator('[data-compare-pane]')).toBeVisible();
  await expect(page.locator('[data-compare-page-label]')).toHaveText('Page 1 of 4');
  await page.locator('[data-compare-next]').click();
  await expect(page.locator('[data-compare-page-label]')).toHaveText('Page 2 of 4');
  // Main reader stays on page 3
  await expect(page.locator('#pageJumpInput')).toHaveValue('3');
  await page.locator('[data-close-compare]').click();
  await expect(page.locator('[data-compare-pane]')).toBeHidden();

  // Ctrl+K Command Palette opens with dialog semantics, passes axe-core, and jumps to document
  await page.keyboard.press('Control+k');
  await expect(page.locator('[data-command-palette]')).toBeVisible();
  await page.addScriptTag({ path: require.resolve('axe-core') });
  const violations = await page.evaluate(async () => (await axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] } })).violations);
  expect(violations).toEqual([]);

  await page.locator('[data-palette-input]').fill('Target Draft');
  await expect(page.locator('.palette-row')).toContainText('Target Draft For Jump');
  await page.locator('.palette-row').first().click();
  await page.waitForURL(`**/editor.html?id=${doc.id}`);
  expect(b2.id).toBeTruthy();
});
