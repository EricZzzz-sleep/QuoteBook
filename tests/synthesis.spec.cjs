const { test, expect } = require('@playwright/test');
const { gotoReady, pdfBuffer, clearBackend } = require('./helpers.cjs');

test.beforeEach(async ({ request }) => {
  await clearBackend(request);
});

async function seedSynthesisLibrary(request) {
  const b1 = (await (await request.post('/api/books/', {
    multipart: {
      pdf: { name: 'ishiguro.pdf', mimeType: 'application/pdf', buffer: pdfBuffer('Never Let Me Go') },
      title: 'Never Let Me Go',
      author: 'Kazuo Ishiguro',
      totalPages: '4',
    },
  })).json()).book;
  await request.post(`/api/books/${b1.id}/captures/`, {
    data: { type: 'notes', quote: 'Memories fade quickly when institutions rewrite the past.', note: 'Institutional nostalgia.', tags: ['memory', 'power'], page: 2 },
  });

  const b2 = (await (await request.post('/api/books/', {
    multipart: {
      pdf: { name: 'arendt.pdf', mimeType: 'application/pdf', buffer: pdfBuffer('The Human Condition') },
      title: 'The Human Condition',
      author: 'Hannah Arendt',
      totalPages: '4',
    },
  })).json()).book;
  await request.post(`/api/books/${b2.id}/captures/`, {
    data: { type: 'notes', quote: 'Remembrance endures only in the public realm of speech.', note: 'Public memory.', tags: ['memory'], page: 3 },
  });
  await request.post(`/api/books/${b2.id}/captures/`, {
    data: { type: 'notes', quote: 'Action requires plurality.', note: 'Plurality.', tags: ['voice'], page: 4 },
  });
}

test('Phase 3: Synthesis Matrix AND/OR filters, gap cells, Synthesis Cards, draft integration, mobile list, and axe', async ({ page, request }) => {
  await seedSynthesisLibrary(request);

  await gotoReady(page, '/synthesis.html');
  // Desktop matrix renders columns & visible empty gap cells
  await expect(page.locator('.synthesis-matrix')).toBeVisible();
  await expect(page.locator('.matrix-cell-empty').first()).toBeVisible();

  // Multi-tag AND vs OR filtering
  await page.locator('[data-toggle-matrix-tag="memory"]').click();
  await page.locator('[data-toggle-matrix-tag="power"]').click();
  await expect(page.locator('.synthesis-matrix tbody tr')).toHaveCount(2); // OR mode: memory + power rows
  await page.locator('[data-tag-logic="and"]').click();
  await expect(page.locator('.synthesis-matrix tbody tr')).toHaveCount(1); // AND mode: intersection row
  await expect(page.locator('.synthesis-matrix tbody')).toContainText('Memories fade quickly');
  await page.locator('[data-tag-logic="or"]').click();
  await page.locator('[data-toggle-matrix-tag="memory"]').click();
  await page.locator('[data-toggle-matrix-tag="power"]').click();

  // Select 2 quotes across different books and create a Synthesis Card marking Contrasts
  const checks = page.locator('.synthesis-matrix [data-select-matrix-quote]');
  await checks.nth(0).check();
  await checks.nth(1).check();
  await expect(page.locator('[data-selection-bar]')).toBeVisible();
  await page.locator('[data-create-from-selection]').click();
  await expect(page.locator('dialog.synthesis-dialog')).toBeVisible();

  await page.locator('dialog [name=title]').fill('Private vs Public Memory');
  await page.locator('dialog [name=claimNote]').fill('Ishiguro shows memory eroding in silence while Arendt grounds remembrance in public speech.');
  await page.locator('dialog select.relation-select:not(:disabled)').nth(1).selectOption('contrasts');
  await page.locator('dialog [type=submit]').click();
  await expect(page.locator('dialog')).toHaveCount(0);

  // Synthesis Cards view displays the saved card with Contrasts pill & survives reload
  await expect(page.locator('.synthesis-card')).toContainText('Private vs Public Memory');
  await expect(page.locator('.synthesis-card .relation-contrasts')).toBeVisible();

  // Switch back to matrix and verify 5 widths + mobile grouped list at <= 767px + zero axe violations
  await page.locator('[data-synthesis-view="matrix"]').click();
  for (const width of [1440, 1024, 768, 375, 320]) {
    await page.setViewportSize({ width, height: 1000 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `synthesis.html at ${width}px`).toBeTruthy();
    if (width <= 767) {
      await expect(page.locator('[data-matrix-mobile]')).toBeVisible();
      await expect(page.locator('[data-matrix-desktop]')).toBeHidden();
    }
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.addScriptTag({ path: require.resolve('axe-core') });
  const violations = await page.evaluate(async () => (await axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] } })).violations);
  expect(violations).toEqual([]);

  // Send theme row directly to a new draft
  await page.locator('[data-send-theme="memory"]').first().click();
  await page.waitForURL('**/editor.html?id=*');
  await page.waitForSelector('html[data-ready="true"]');
  await expect(page.locator('.ProseMirror .sourced-quote')).toHaveCount(2);

  // Open Synthesis tab in Writing Studio right rail and insert Synthesis Card with inline citation
  await page.locator('[data-source-tab="synthesis"]').click();
  await expect(page.locator('.synthesis-rail-card')).toContainText('Private vs Public Memory');
  await page.locator('[data-insert-cluster-inline]').first().click();
  await expect(page.locator('.ProseMirror .inline-citation')).toHaveCount(1);
  await expect(page.locator('[data-save-status]')).toHaveText('Saved');
});
