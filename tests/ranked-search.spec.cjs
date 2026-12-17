const { test, expect } = require('@playwright/test');
const { gotoReady, clearBackend } = require('./helpers.cjs');

test.beforeEach(async ({ request }) => {
  await clearBackend(request);
});

test('quote library finds quotes when query words appear out of order or inflected', async ({ page, request }) => {
  const firstQuote = 'Students who took notes by hand remembered more than those typing on laptops.';
  const secondQuote = 'Dense street tree canopies keep summer sidewalks noticeably cooler.';

  const firstRes = await request.post('/api/manual-quotes/', {
    data: { quote: firstQuote, sourceTitle: 'Learning in Lectures', author: 'Ada Fenwick', tags: ['notes', 'memory'] },
  });
  expect(firstRes.ok()).toBeTruthy();

  const secondRes = await request.post('/api/manual-quotes/', {
    data: { quote: secondQuote, sourceTitle: 'Urban Shade', author: 'Marcus Reed', tags: ['trees', 'heat'] },
  });
  expect(secondRes.ok()).toBeTruthy();

  await gotoReady(page, '/notes.html');
  await expect(page.locator('.library-quote')).toHaveCount(2);

  await page.locator('[data-library-search]').fill('students typed notes');
  await expect(page.locator('.library-quote')).toHaveCount(1);
  await expect(page.locator('.library-quote blockquote')).toHaveText(firstQuote);
});

test('missing quote fields never match the word "undefined"', async ({ page }) => {
  await gotoReady(page, '/notes.html');
  const hits = await page.evaluate(async () => {
    const { rankQuotes } = await import('/writing-store.js');
    const quotes = [{ id: 'bare', kind: 'manual', quote: 'Plain line.' }, { id: 'real', kind: 'manual', quote: 'An undefined term.' }];
    return rankQuotes(quotes, 'undefined', '', '').map(q => q.id);
  });
  expect(hits).toEqual(['real']);
});
