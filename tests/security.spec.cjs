const { test, expect } = require('@playwright/test');
const http = require('node:http');
const { clearBackend } = require('./helpers.cjs');

let attackerServer;
let attackerUrl;

test.beforeAll(async () => {
  attackerServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html>
      <html><body>
      <form id="attack-form" method="POST" action="http://127.0.0.1:8771/api/manual-quotes/" enctype="text/plain" target="sink">
        <input name='{"quote":"form-csrf","ignore":"' value='"}' />
      </form>
      <iframe name="sink"></iframe>
      <script>
        window.runAttacks = async () => {
          await fetch('http://127.0.0.1:8771/api/manual-quotes/', {
            method: 'POST',
            mode: 'no-cors',
            headers: { 'Content-Type': 'text/plain' },
            body: JSON.stringify({ quote: 'no-cors-text-plain' }),
          }).catch(() => {});
          await fetch('http://127.0.0.1:8771/api/documents/', {
            method: 'POST',
            mode: 'no-cors',
            headers: { 'Content-Type': 'text/plain' },
            body: JSON.stringify({ title: 'no-cors-doc' }),
          }).catch(() => {});
          document.getElementById('attack-form').submit();
        };
      </script>
      </body></html>`);
  });
  await new Promise(resolve => attackerServer.listen(8772, '127.0.0.1', resolve));
  attackerUrl = 'http://127.0.0.1:8772/';
});

test.afterAll(async () => {
  await new Promise(resolve => attackerServer.close(resolve));
});

test.beforeEach(async ({ request }) => {
  await clearBackend(request);
});

test('cross-origin page cannot mutate local API via fetch(no-cors) or form POST', async ({ page, request }) => {
  await page.goto(attackerUrl);
  await page.evaluate(() => window.runAttacks());
  await page.waitForTimeout(500);

  const quotes = (await (await request.get('/api/manual-quotes/')).json()).quotes;
  const docs = (await (await request.get('/api/documents/')).json()).documents;
  expect(quotes).toHaveLength(0);
  expect(docs).toHaveLength(0);
});
