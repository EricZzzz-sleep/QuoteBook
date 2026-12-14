const { test, expect } = require('@playwright/test');
const { gotoReady, pdfBuffer, clearBackend } = require('./helpers.cjs');

test.beforeEach(async ({ request }) => {
  await clearBackend(request);
});

test('getSavedBooks merges backend and browser-only local books', async ({ page, request }) => {
  const upload = await request.post('/api/books/', {
    multipart: {
      pdf: { name: 'backend-book.pdf', mimeType: 'application/pdf', buffer: pdfBuffer('Backend Book') },
      title: 'Backend Book',
      author: 'Server Author',
      totalPages: '4',
    },
  });
  expect(upload.ok()).toBeTruthy();

  await gotoReady(page, '/shelf.html');
  // Insert a browser-only book into IndexedDB while backend already has a book
  await page.evaluate(async () => {
    const req = indexedDB.open('reading-tracker', 2);
    const db = await new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const tx = db.transaction('books', 'readwrite');
    tx.objectStore('books').put({
      id: 'local-only-book-1',
      title: 'Local Only Book',
      author: 'Offline Author',
      totalPages: 12,
      currentPage: 2,
      notes: [],
      updatedAt: new Date().toISOString(),
      storageMode: 'browser',
    });
    await new Promise(resolve => { tx.oncomplete = resolve; });
    db.close();
  });

  await gotoReady(page, '/shelf.html');
  await expect(page.locator('[data-book-grid]')).toContainText('Backend Book');
  await expect(page.locator('[data-book-grid]')).toContainText('Local Only Book');
});

test('shelf search filters in memory without refetching GET /api/books/ per keystroke', async ({ page, request }) => {
  for (const title of ['Memory and Time', 'Power and Language']) {
    const res = await request.post('/api/books/', {
      multipart: {
        pdf: { name: `${title}.pdf`, mimeType: 'application/pdf', buffer: pdfBuffer(title) },
        title,
        totalPages: '4',
      },
    });
    expect(res.ok()).toBeTruthy();
  }

  await gotoReady(page, '/shelf.html');
  await expect(page.locator('.shelf-book')).toHaveCount(2);

  let bookFetchCount = 0;
  page.on('request', req => {
    if (req.method() === 'GET' && new URL(req.url()).pathname === '/api/books/') {
      bookFetchCount += 1;
    }
  });

  const search = page.locator('[data-shelf-search]');
  await search.pressSequentially('Memory and', { delay: 30 });
  await page.waitForTimeout(350);

  await expect(page.locator('.shelf-book')).toHaveCount(1);
  await expect(page.locator('[data-book-grid]')).toContainText('Memory and Time');
  expect(bookFetchCount).toBeLessThanOrEqual(1);
});

test('service worker does not cache 4xx/5xx error responses', async ({ browser }) => {
  const context = await browser.newContext({ baseURL: 'http://127.0.0.1:8771', serviceWorkers: 'allow' });
  try {
    const page = await context.newPage();
    await gotoReady(page, '/');
    await page.evaluate(async () => { await navigator.serviceWorker.ready; });
    await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBeTruthy();

    const status = await page.evaluate(async () => {
      const resp = await fetch('/this-page-does-not-exist-404.html');
      return resp.status;
    });
    expect(status).toBe(404);

    const cached404 = await page.evaluate(async () => {
      const keys = await caches.keys();
      for (const k of keys) {
        const cache = await caches.open(k);
        const hit = await cache.match('/this-page-does-not-exist-404.html');
        if (hit) return true;
      }
      return false;
    });
    expect(cached404).toBe(false);
  } finally {
    await context.close();
  }
});
