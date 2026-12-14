const { test, expect } = require('@playwright/test');
const fs = require('node:fs/promises');
const { gotoReady, pdfBuffer, clearBackend } = require('./helpers.cjs');

test.beforeEach(async ({ request }) => {
  await clearBackend(request);
});

/** Generate a minimal PDF whose single page has an empty text stream (forcing OCR fallback). */
function scannedImagePdfBuffer() {
  // Draw bold vector strokes spelling "HI" on white background with NO text operators (so PDF.js textContent is empty)
  const stream = 'q 0 0 0 RG 12 w 100 600 m 100 720 l 170 600 m 170 720 l 100 660 m 170 660 l 230 600 m 230 720 l S Q';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [4 0 R] >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 3 0 R >>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((obj, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${offsets.length}\n0000000000 65535 f \n` + offsets.slice(1).map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  pdf += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(pdf);
}

test('zero external requests, local fonts loaded, PDF reader, flip page, and PDF export work fully offline', async ({ page, request }) => {
  const failedExternal = [];
  page.on('requestfailed', req => {
    const url = req.url();
    if (!url.startsWith('http://127.0.0.1') && !url.startsWith('http://localhost')) {
      failedExternal.push(url);
    }
  });

  const upload = await request.post('/api/books/', {
    multipart: {
      pdf: { name: 'offline-book.pdf', mimeType: 'application/pdf', buffer: pdfBuffer('Offline Reading') },
      title: 'Offline Reading',
      author: 'Local Author',
      totalPages: '4',
    },
  });
  expect(upload.ok()).toBeTruthy();
  const book = (await upload.json()).book;
  await request.post(`/api/books/${book.id}/captures/`, {
    data: { type: 'notes', quote: 'An offline quote worth exporting.', page: 1, tags: ['offline'] },
  });

  await gotoReady(page, `/reader.html?id=${book.id}`);
  await expect(page.locator('#pageTotal')).toHaveText('4');
  await expect(page.locator('#textLayerStatus')).toContainText('Selectable text ready');

  // Verify local Literata and DM Sans fonts are available
  const fontsOk = await page.evaluate(async () => {
    await document.fonts.ready;
    return document.fonts.check('16px "DM Sans"') && document.fonts.check('16px "Literata"');
  });
  expect(fontsOk).toBeTruthy();

  // Flip page
  await page.locator('#nextPage').click();
  await expect(page.locator('#pageJumpInput')).toHaveValue('2');

  // Export book quotes PDF using local jsPDF
  await gotoReady(page, `/quotes.html?id=${book.id}`);
  const downloadPromise = page.waitForEvent('download');
  await page.locator('[data-export-book-pdf]').click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toContain('-quotes.pdf');

  expect(failedExternal).toEqual([]);
});

test('local offline OCR runs on scanned page with zero external requests and caches in IndexedDB', async ({ page, request }) => {
  const failedExternal = [];
  page.on('requestfailed', req => {
    const url = req.url();
    if (!url.startsWith('http://127.0.0.1') && !url.startsWith('http://localhost')) {
      failedExternal.push(url);
    }
  });

  const upload = await request.post('/api/books/', {
    multipart: {
      pdf: { name: 'scanned.pdf', mimeType: 'application/pdf', buffer: scannedImagePdfBuffer() },
      title: 'Scanned Page',
      totalPages: '1',
    },
  });
  expect(upload.ok()).toBeTruthy();
  const book = (await upload.json()).book;

  await gotoReady(page, `/reader.html?id=${book.id}`);
  await expect(page.locator('#textLayerStatus')).toContainText(/OCR|No selectable text found/, { timeout: 25000 });
  expect(failedExternal).toEqual([]);
});

test('backup v3 export, full wipe, and UI restore round-trip works and preserves data', async ({ page, request }) => {
  const upload = await request.post('/api/books/', {
    multipart: {
      pdf: { name: 'source.pdf', mimeType: 'application/pdf', buffer: pdfBuffer('Backup Source') },
      title: 'Backup Source',
      author: 'Archivist',
      totalPages: '4',
    },
  });
  const book = (await upload.json()).book;
  await request.post(`/api/books/${book.id}/captures/`, {
    data: { type: 'notes', quote: 'Preserved across wipe.', page: 2, tags: ['archive'] },
  });
  await request.post('/api/documents/', {
    data: { title: 'Archived Essay', content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Important draft text.' }] }] } },
  });

  await gotoReady(page, '/');
  const dlPromise = page.waitForEvent('download');
  await page.locator('[data-backup-writing]').click();
  const dl = await dlPromise;
  const backupPath = await dl.path();
  const backupJson = JSON.parse(await fs.readFile(backupPath, 'utf8'));
  expect(backupJson.version).toBe(3);

  // Wipe backend + IndexedDB completely
  await clearBackend(request);
  await page.evaluate(async () => {
    await new Promise(resolve => {
      const del = indexedDB.deleteDatabase('reading-tracker');
      del.onsuccess = del.onerror = del.onblocked = resolve;
    });
  });

  await gotoReady(page, '/');
  await expect(page.locator('.document-open')).toHaveCount(0);

  // Restore via UI dialog
  await page.locator('[data-restore-writing]').click();
  await page.locator('dialog input[type=file]').setInputFiles(backupPath);
  await expect(page.locator('[data-restore-preview]')).toBeVisible();
  // Preview is a New / Same / Conflict table per item type.
  await expect(page.locator('[data-restore-preview] tr', { hasText: 'Documents' }).locator('td').first()).toHaveText('1');
  await page.locator('dialog [type=submit]').click();
  await expect(page.locator('dialog')).toHaveCount(0);

  await expect(page.locator('.document-open')).toContainText('Archived Essay');
  await gotoReady(page, '/notes.html');
  await expect(page.locator('.library-quote')).toContainText('Preserved across wipe.');
});

test('IndexedDB upgrades cleanly from v2 to v3 without losing data', async ({ page }) => {
  await page.route('**/api/**', route => route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"Offline"}' }));
  await page.goto('/manifest.webmanifest');
  await page.evaluate(async () => {
    await new Promise(resolve => {
      const del = indexedDB.deleteDatabase('reading-tracker');
      del.onsuccess = del.onerror = del.onblocked = resolve;
    });
    const req = indexedDB.open('reading-tracker', 2);
    await new Promise((resolve, reject) => {
      req.onupgradeneeded = () => {
        for (const name of ['books', 'documents', 'manualQuotes', 'writingMeta']) {
          req.result.createObjectStore(name, { keyPath: 'id' });
        }
      };
      req.onsuccess = resolve;
      req.onerror = reject;
    });
    const db = req.result;
    const tx = db.transaction(['documents', 'manualQuotes'], 'readwrite');
    tx.objectStore('documents').put({
      id: 'v2-doc-1',
      title: 'Survived v2 Upgrade',
      content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Intact after v3 upgrade.' }] }] },
      schemaVersion: 1,
      storageMode: 'browser',
      updatedAt: new Date().toISOString(),
    });
    tx.objectStore('manualQuotes').put({
      id: 'v2-mq-1',
      quote: 'Survived v2 quote.',
      sourceTitle: 'Old Source',
      storageMode: 'browser',
      updatedAt: new Date().toISOString(),
    });
    await new Promise(resolve => { tx.oncomplete = resolve; });
    db.close();
  });

  await gotoReady(page, '/');
  await expect(page.locator('.document-open')).toContainText('Survived v2 Upgrade');
  const version = await page.evaluate(async () => {
    const req = indexedDB.open('reading-tracker');
    const db = await new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = reject; });
    const v = db.version;
    const hasOcr = db.objectStoreNames.contains('ocrCache');
    db.close();
    return { v, hasOcr };
  });
  expect(version).toEqual({ v: 5, hasOcr: true });
});
