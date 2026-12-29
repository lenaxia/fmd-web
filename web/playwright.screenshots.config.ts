import { defineConfig } from '@playwright/test';

/**
 * README screenshots (e2e/docs-screenshots.spec.ts → docs/screenshots/):
 * the real SPA on the vite dev server, every API call answered by the
 * e2e fixtures — no live-site content. Committed PNGs come from amd64
 * CI only (.github/workflows/screenshots.yml artifact), never from an
 * arm64 sandbox run.
 *
 * FMD_SCREENSHOT_PORT moves the dev server off 5173 for a local check
 * next to other vite servers; CI uses the default.
 */
const port: number = Number(process.env['FMD_SCREENSHOT_PORT'] ?? '5173');

export default defineConfig({
  testDir: './e2e',
  testMatch: /docs-screenshots\.spec\.ts/,
  timeout: 30_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: `http://localhost:${String(port)}`,
    headless: true,
    viewport: { width: 1280, height: 800 },
    trace: 'off',
    screenshot: 'off',
  },
  webServer: {
    command: `npx vite --port ${String(port)} --strictPort`,
    url: `http://localhost:${String(port)}`,
    reuseExistingServer: false,
    timeout: 60_000,
    stdout: 'pipe',
    stderr: 'pipe',
  },
});
