import { defineConfig, devices } from '@playwright/test';

const PORT = 4173;
/** Specs with latency gates (the screener's < 50 ms scan). */
const TIMED = /screener\.spec\.ts$/;
// Uses the installed Google Chrome; set PLAYWRIGHT_CHANNEL=chromium after
// `pnpm exec playwright install chromium` on machines without Chrome.
// The fake microphone lets the multiplayer spec run a voice huddle between two pages.
const chrome = {
  ...devices['Desktop Chrome'],
  channel: process.env.PLAYWRIGHT_CHANNEL ?? 'chrome',
  launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] },
};

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  reporter: 'list',
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    trace: 'retain-on-failure',
  },
  projects: [
    {
      name: 'chrome',
      testIgnore: TIMED,
      use: chrome,
    },
    {
      // Specs that gate latency run after every other spec, alone, so that parallel specs
      // (backtests, the OMS, Python subprocesses) do not skew their timings.
      name: 'chrome-timed',
      testMatch: TIMED,
      dependencies: ['chrome'],
      use: chrome,
    },
  ],
  webServer: {
    command: `pnpm run build && pnpm exec vite preview --host 127.0.0.1 --port ${PORT} --strictPort`,
    url: `http://127.0.0.1:${PORT}`,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
