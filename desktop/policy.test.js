const test = require("node:test");
const assert = require("node:assert/strict");
const { isAllowedExternalUrl, resolvePort, isAppOrigin, DEFAULT_DESKTOP_PORT } = require("./policy.js");

test("isAllowedExternalUrl allows http, https, mailto and rejects unsafe protocols", () => {
  assert.equal(isAllowedExternalUrl("https://example.org/docs"), true);
  assert.equal(isAllowedExternalUrl("http://example.org"), true);
  assert.equal(isAllowedExternalUrl("mailto:reader@example.org"), true);

  assert.equal(isAllowedExternalUrl("file:///etc/passwd"), false);
  assert.equal(isAllowedExternalUrl("javascript:alert(1)"), false);
  assert.equal(isAllowedExternalUrl("data:text/html,<h1>hi</h1>"), false);
  assert.equal(isAllowedExternalUrl("custom-scheme://launch"), false);
  assert.equal(isAllowedExternalUrl("not a url"), false);
  assert.equal(isAllowedExternalUrl(""), false);
  assert.equal(isAllowedExternalUrl(null), false);
});

test("resolvePort prefers saved port, then preferred port, and never silently switches when busy", async () => {
  // Default preferred port must avoid 8000 (make run)
  assert.notEqual(DEFAULT_DESKTOP_PORT, 8000);

  // Uses saved port when free
  const r1 = await resolvePort({ saved: 47821, preferred: 47821, isFree: async (p) => p === 47821 });
  assert.equal(r1.ok, true);
  assert.equal(r1.port, 47821);

  // Refuses to silently change port when saved port is busy
  const r2 = await resolvePort({ saved: 47821, preferred: 47821, isFree: async () => false });
  assert.equal(r2.ok, false);
  assert.equal(r2.port, 47821);
  assert.match(r2.message, /47821/);

  // Uses preferred port on first run when free
  const r3 = await resolvePort({ saved: null, preferred: 47821, isFree: async (p) => p === 47821 });
  assert.equal(r3.ok, true);
  assert.equal(r3.port, 47821);

  // Refuses to silently pick random port when preferred port is busy
  const r4 = await resolvePort({ saved: null, preferred: 47821, isFree: async () => false });
  assert.equal(r4.ok, false);
  assert.equal(r4.port, 47821);
});

test("isAppOrigin permits only the exact local backend origin", () => {
  assert.equal(isAppOrigin("http://127.0.0.1:47821/", 47821), true);
  assert.equal(isAppOrigin("http://127.0.0.1:47821/editor.html?id=abc", 47821), true);
  assert.equal(isAppOrigin("http://127.0.0.1:8000/", 47821), false);
  assert.equal(isAppOrigin("https://127.0.0.1:47821/", 47821), false);
  assert.equal(isAppOrigin("https://evil.example/", 47821), false);
  assert.equal(isAppOrigin("file:///etc/passwd", 47821), false);
  assert.equal(isAppOrigin("not-a-url", 47821), false);
});
