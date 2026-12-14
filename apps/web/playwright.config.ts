import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defineConfig, devices } from '@playwright/test';

/*
 * Runs the built host (`pnpm build` first) in dev mode with the scripted fake agent, a fresh
 * data directory and the built dashboard, then drives the dashboard in Chromium.
 */
const port = 7450;
if (!process.env.EVERLIT_E2E_DIR) {
  process.env.EVERLIT_E2E_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'everlit-web-e2e-'));
}
const dir = process.env.EVERLIT_E2E_DIR;

export default defineConfig({
  testDir: 'e2e',
  timeout: 60_000,
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: `http://localhost:${port}`,
    trace: 'retain-on-failure',
  },
  // Full Chromium (not the headless shell): it supports notification permissions and WebAuthn.
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'], channel: 'chromium' } }],
  webServer: {
    command: `node ../host/dist/main.js --dev`,
    url: `http://localhost:${port}/v1/health`,
    reuseExistingServer: false,
    timeout: 30_000,
    env: {
      EVERLIT_DEV_DIR: dir,
      EVERLIT_PORT: String(port),
      EVERLIT_PUBLIC_URL: `http://localhost:${port}`,
      EVERLIT_WEB_DIR: path.resolve('dist'),
      ANTHROPIC_API_KEY: '',
    },
  },
});
