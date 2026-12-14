const { defineConfig } = require('@playwright/test');
const fs = require('node:fs');
const localPython = process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python';
const python = process.env.QUOTEBOOK_PYTHON
  || (fs.existsSync(localPython) ? localPython : process.platform === 'win32' ? 'python' : 'python3');

module.exports = defineConfig({
  testDir: './tests',
  testMatch: '**/*.spec.cjs',
  workers: 1,
  retries: 0,
  timeout: 45000,
  expect: { timeout: 10000 },
  reporter: 'list',
  use: {
    baseURL: 'http://127.0.0.1:8771',
    viewport: { width: 1440, height: 1000 },
    serviceWorkers: 'block',
    trace: 'retain-on-failure',
    channel: process.env.PLAYWRIGHT_CHANNEL || undefined,
  },
  projects: [
    {
      name: 'local',
      use: {},
    },
    {
      name: 'no-external',
      use: {
        proxy: {
          server: 'http://127.0.0.1:9',
          bypass: '127.0.0.1,localhost',
        },
      },
    },
  ],
  webServer: {
    command: `${python} scripts/test_server.py`,
    url: 'http://127.0.0.1:8771',
    reuseExistingServer: false,
    timeout: 30000,
    stdout: 'ignore',
    stderr: 'ignore',
  },
});
