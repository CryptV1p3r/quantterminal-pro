import { readFileSync } from 'node:fs';

import { expect, test, type Page } from '@playwright/test';

import { SCREENSHOT_DIR, market, swingDaily } from './fixtures.ts';
import { mockOmsSignIn, setIndicators, signInOms } from './shell.ts';

async function load(page: Page, rows: unknown[], name: string) {
  await page.getByTestId('file-input').setInputFiles({ name, mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(rows)) });
}

async function hash(page: Page): Promise<string> {
  await expect(page.getByTestId('tester-hash')).toHaveAttribute('title', /^[0-9a-f]{64}$/, { timeout: 60_000 });
  return (await page.getByTestId('tester-hash').getAttribute('title')) ?? '';
}

test('JSON, TypeScript and Python sources compile to the same strategy hash', async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto('/');
  await load(page, swingDaily(400), 'swing.json');
  await page.getByTestId('panel-tester').click();
  await page.getByTestId('tester-sample').selectOption('rsi_reversion');
  await expect(page.getByTestId('tester-editor')).toHaveValue(/RSI Mean Reversion/);
  const json = await hash(page);
  await page.getByTestId('tester-lang-typescript').click();
  await expect(page.getByTestId('tester-editor')).toHaveValue(/from '@quantterminal\/strategy'/);
  await expect(page.getByTestId('tester-hash')).toHaveAttribute('title', json);
  await page.getByTestId('tester-lang-python').click();
  await expect(page.getByTestId('tester-editor')).toHaveValue(/from quantterminal\.strategy import/);
  await expect(page.getByTestId('tester-hash')).toHaveAttribute('title', json, { timeout: 90_000 });

  // Editing the Python changes the strategy and its hash; errors come back as Python messages.
  const python = await page.getByTestId('tester-editor').inputValue();
  await page.getByTestId('tester-editor').fill(python.replace('stop=percent(0.05)', 'stop=percent(0.04)'));
  await expect(page.getByTestId('tester-hash')).not.toHaveAttribute('title', json, { timeout: 30_000 });
  await page.getByTestId('tester-editor').fill('spec = strategy(');
  await expect(page.getByTestId('tester-compile-error')).toContainText('Python', { timeout: 30_000 });
  await page.getByTestId('tester-lang-typescript').click();
  await page.getByTestId('tester-editor').fill("import { strategy } from '@quantterminal/strategy';\nexport default strategy({ name: 'Bad', entry_long: { cross_above: ['nope', 1] } });");
  await expect(page.getByTestId('tester-compile-error')).toBeVisible();
});

test('the code of a strategy has no way to the user’s data or to the network, and is stopped when it never ends', async ({ page }) => {
  test.setTimeout(150_000);
  const asked: string[] = [];
  page.on('request', (request) => request.url().includes('leak') && asked.push(request.url()));
  await page.goto('/');
  await load(page, swingDaily(400), 'swing.json');
  await page.getByTestId('panel-tester').click();
  const json = await hash(page);
  await page.getByTestId('tester-lang-typescript').click();
  await expect(page.getByTestId('tester-hash')).toHaveAttribute('title', json);
  const good = await page.getByTestId('tester-editor').inputValue();
  const error = page.getByTestId('tester-compile-error');

  const probe = `const tries: [string, () => unknown][] = [
  ['origin', () => self.origin],
  ['database', () => indexedDB.open('quantterminal')],
  ['files', () => navigator.storage.getDirectory()],
  ['caches', () => caches.keys()],
  ['page', () => localStorage.length],
  ['net', () => { void fetch('${new URL(page.url()).origin}/leak').catch(() => 0); new WebSocket('${new URL(page.url()).origin.replace('http', 'ws')}/leak'); return 'sent'; }],
];
throw new Error(tries.map(([name, run]) => { try { return name + '=' + String(run()); } catch (e) { return name + '!' + (e as Error).name; } }).join(' '));`;
  await page.getByTestId('tester-editor').fill(probe);
  await expect(error).toContainText('origin=null database!SecurityError files!TypeError caches!ReferenceError page!ReferenceError', { timeout: 30_000 });

  await page.getByTestId('tester-editor').fill('while (true) {}');
  await expect(error).toContainText('ran for more than 10 seconds and was stopped', { timeout: 30_000 });
  // The next version runs as if nothing had happened, and no sandbox is left behind.
  await page.getByTestId('tester-editor').fill(good);
  await expect(page.getByTestId('tester-hash')).toHaveAttribute('title', json, { timeout: 30_000 });
  await expect(page.locator('iframe')).toHaveCount(0);

  await page.getByTestId('tester-lang-python').click();
  await expect(page.getByTestId('tester-hash')).toHaveAttribute('title', json, { timeout: 90_000 });
  await page.getByTestId('tester-editor').fill(`import js\njs.fetch('${new URL(page.url()).origin}/leak')\nraise Exception(f"origin={js.self.origin} caches={hasattr(js, 'caches')}")`);
  await expect(error).toContainText('origin=null caches=False', { timeout: 30_000 });
  expect(asked).toEqual([]);
});

test('backtests on the active chart and runs the six graduation checks', async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1600, height: 1500 });
  await page.goto('/');
  await load(page, swingDaily(1500), 'swing.json');
  await expect(page.getByTestId('status')).toHaveText('1500 bars · SWING@sim 1d · swing.json');
  await setIndicators(page, 'ema');
  await page.getByTestId('panel-tester').click();
  const sampleHash = await hash(page);

  await page.getByTestId('tester-run').click();
  await expect(page.getByTestId('tester-overview')).toBeVisible({ timeout: 60_000 });
  const trades = Number(await page.getByTestId('tester-trades').textContent());
  expect(trades).toBeGreaterThan(5);
  await expect.poll(async () => Number(await page.getByTestId('chart-pane').getAttribute('data-markers'))).toBeGreaterThan(5);
  await page.getByTestId('tester-mode').selectOption('vectorized');
  await page.getByTestId('tester-run').click();
  await expect(page.getByTestId('tester-overview')).toContainText('Vectorized run');

  // Search the parameters near their live values, then validate.
  const spec = JSON.parse(await page.getByTestId('tester-editor').inputValue()) as {
    params: Record<string, { min: number; max: number; step: number }>;
  };
  Object.assign(spec.params.fast ?? {}, { min: 8, max: 16, step: 2 });
  Object.assign(spec.params.slow ?? {}, { min: 20, max: 32, step: 4 });
  Object.assign(spec.params.stop_atr ?? {}, { min: 2.5, max: 3.5, step: 0.5 });
  await page.getByTestId('tester-editor').fill(JSON.stringify(spec, null, 2));
  await expect(page.getByTestId('tester-hash')).not.toHaveAttribute('title', sampleHash);
  await expect(page.getByTestId('tester-hash')).toContainText('61 grid points');
  await page.getByTestId('tester-validate').click();
  await expect(page.getByTestId('tester-diagnostics')).toBeVisible({ timeout: 120_000 });
  const checks = page.getByTestId('tester-check');
  await expect(checks).toHaveCount(6);
  for (const name of ['walk_forward', 'pbo', 'deflated_sharpe', 'cost_stress', 'sensitivity', 'monte_carlo']) {
    await expect(page.locator(`[data-testid="tester-check"][data-check="${name}"]`)).toHaveAttribute('data-passed', 'true');
  }
  await expect(page.getByTestId('tester-verdict')).toHaveAttribute('data-passed', 'true');
  await page.screenshot({ path: `${SCREENSHOT_DIR}/quant-diagnostics.png` });

  // Submitting to the OMS sends the specification and the chart's bars.
  let posted: { spec?: { name?: string }; bars?: { close?: number[] }; venue?: string } = {};
  await page.route('http://127.0.0.1:8710/v1/strategies/graduations', async (route) => {
    posted = route.request().postDataJSON() as typeof posted;
    await route.fulfill({
      status: 201,
      contentType: 'application/json',
      headers: { 'Access-Control-Allow-Origin': '*' },
      body: JSON.stringify({ status: 'PASSED', failed: [], expires_at: '2027-03-10T00:00:00Z' }),
    });
  });
  await expect(page.getByTestId('tester-connect-oms')).toBeVisible();
  await mockOmsSignIn(page);
  await signInOms(page, 'http://127.0.0.1:8710', 'test-token');
  await page.getByTestId('tester-graduate').click();
  await expect(page.getByTestId('tester-graduation')).toContainText('OMS recorded PASSED');
  expect(posted.spec?.name).toBe('EMA Cross');
  expect(posted.bars?.close).toHaveLength(1500);
  expect(posted.venue).toBe('sim');
});

test('fails strategies without an edge', async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto('/');
  await load(page, market(), 'market.json');
  await page.getByTestId('panel-tester').click();
  await hash(page);
  await page.getByTestId('tester-validate').click();
  await expect(page.getByTestId('tester-verdict')).toHaveAttribute('data-passed', 'false', { timeout: 120_000 });
  await expect(page.getByTestId('tester-verdict')).toContainText('Not ready for live trading');
});

test('reports a backtest: capital, periods, sides, and trades that open on the chart', async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1600, height: 1100 });
  await page.goto('/');
  await load(page, swingDaily(1500), 'swing.json');
  await expect(page.getByTestId('status')).toHaveText('1500 bars · SWING@sim 1d · swing.json');
  await page.getByTestId('panel-tester').click();
  await hash(page);

  await page.getByTestId('tester-capital').fill('0');
  await expect(page.getByTestId('tester-run')).toBeDisabled();
  await page.getByTestId('tester-capital').fill('25000');
  await page.getByTestId('tester-run').click();
  const overview = page.getByTestId('tester-overview');
  await expect(overview).toBeVisible({ timeout: 60_000 });
  await expect(overview).toContainText('on 25.0K');
  const trades = Number(await page.getByTestId('tester-trades').textContent());

  // The account beside buying and holding, in money or percent.
  const legend = page.getByTestId('tester-equity-legend');
  await expect(legend).toContainText('Buy and hold');
  await page.getByTestId('tester-hold').click();
  await expect(legend).not.toContainText('Buy and hold');
  await page.getByTestId('tester-unit-percent').click();
  await expect(legend).toContainText('%');

  // 1,500 days from January 2021 are 50 months in 5 years.
  await expect(page.getByTestId('tester-period')).toHaveCount(50);
  await page.getByTestId('tester-by-year').click();
  await expect(page.getByTestId('tester-period')).toHaveCount(5);
  await page.getByTestId('tester-period').first().hover();
  await expect(page.getByTestId('tester-period-detail')).toContainText('2021');
  await expect(page.getByTestId('tester-sides')).toContainText('Average win');
  await expect(page.getByTestId('tester-returns')).toBeVisible();
  await page.screenshot({ path: `${SCREENSHOT_DIR}/strategy-report.png` });

  // A trade in the list brings its bars on the chart.
  await page.getByTestId('tester-view-trades').click();
  const rows = page.getByTestId('tester-trade');
  await expect(rows).toHaveCount(trades);
  await expect(rows.first()).toHaveAttribute('data-number', String(trades));
  await page.getByTestId('tester-sort-number').click();
  await expect(rows.first()).toHaveAttribute('data-number', '1');
  const [entry = ''] = /\d{4}-\d\d-\d\d/.exec((await rows.first().textContent()) ?? '') ?? [];
  await rows.first().click();
  const surface = page.getByTestId('chart-surface');
  await expect.poll(async () => Number(await surface.getAttribute('data-range-from')) <= Date.parse(entry) && Number(await surface.getAttribute('data-range-to')) >= Date.parse(entry)).toBe(true);

  const download = page.waitForEvent('download');
  await page.getByTestId('tester-trades-csv').click();
  const file = await download;
  expect(file.suggestedFilename()).toBe('SWING_sim_1d_trades.csv');
  const csv = readFileSync(await file.path(), 'utf8').trimEnd().split('\n');
  expect(csv).toHaveLength(trades + 1);
  expect(csv[1]).toContain(entry);
});
