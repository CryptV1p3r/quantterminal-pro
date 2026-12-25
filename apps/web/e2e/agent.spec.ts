import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test, type Page } from '@playwright/test';

import { SCREENSHOT_DIR } from './fixtures.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..');

/** The 3,000 one-hour candles of fixtures/indicators/candles.json as BTCUSDT bars on binance. */
function candleBars() {
  const c = JSON.parse(readFileSync(join(ROOT, 'fixtures/indicators/candles.json'), 'utf8')) as Record<string, number[]>;
  return (c.ts_open ?? []).map((t, i) => ({
    symbol: 'BTCUSDT',
    venue: 'binance',
    asset_class: 'CRYPTO',
    timeframe: '1h',
    ts_open: t,
    open: c.open?.[i],
    high: c.high?.[i],
    low: c.low?.[i],
    close: c.close?.[i],
    volume: c.volume?.[i],
    quote_volume: (c.volume?.[i] ?? 0) * (c.close?.[i] ?? 0),
    trades_count: 10,
  }));
}

/** The `quantterminal` CLI of the Python SDK, with its signing key in a private directory. */
function cli(config: string, ...args: string[]): Record<string, unknown> {
  const { QT_CERTIFICATE_KEY: _key, QT_CERTIFICATE_KEY_FILE: _file, ...env } = process.env;
  const out = execFileSync('uv', ['run', '--quiet', 'quantterminal', ...args], {
    cwd: ROOT,
    env: { ...env, XDG_CONFIG_HOME: config },
    encoding: 'utf8',
  });
  return JSON.parse(out) as Record<string, unknown>;
}

async function downloadAll(page: Page, dir: string): Promise<string[]> {
  const buttons = page.getByTestId('agent-file');
  const names: string[] = [];
  for (let i = 0; i < (await buttons.count()); i += 1) {
    const [download] = await Promise.all([page.waitForEvent('download'), buttons.nth(i).click()]);
    await download.saveAs(join(dir, download.suggestedFilename()));
    names.push(download.suggestedFilename());
  }
  return names;
}

test('runs chart-to-backtest in the browser; Python and the browser verify each other’s runs', async ({ page }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1600, height: 1500 });
  await page.goto('/');
  await page
    .getByTestId('file-input')
    .setInputFiles({ name: 'btc-1h.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(candleBars())) });
  await expect(page.getByTestId('lake-activity')).toHaveText('Saved 3000 bars from btc-1h.json', { timeout: 60_000 });
  await page.getByTestId('panel-agent').click();
  await expect(page.getByTestId('agent-request')).toHaveValue(/find bullish engulfing/);

  // An unreadable step is pointed at.
  await page.getByTestId('agent-request').fill('fetch BTC 1h data -> find a unicorn');
  await page.getByTestId('agent-run').click();
  await expect(page.getByTestId('agent-error-span')).toHaveText('find a unicorn');

  // The example request: six steps on the browser lake.
  await page
    .getByTestId('agent-request')
    .fill('fetch BTC 1h data -> find bullish engulfing -> build a strategy with $1,000 capital -> backtest');
  await page.getByTestId('agent-run').click();
  await expect(page.locator('[data-testid="agent-step"][data-done="true"]')).toHaveCount(6, { timeout: 90_000 });
  await expect(page.getByTestId('agent-equity-chart')).toHaveAttribute('data-points', '3000');
  await expect(page.getByTestId('agent-detection')).toContainText('bullish');
  expect(await page.getByTestId('agent-heatmap-cell').count()).toBeGreaterThanOrEqual(9);
  await expect(page.getByTestId('agent-certificate')).toHaveAttribute('data-verified', 'true');
  await expect(page.getByTestId('agent-certificate')).toContainText('signature, snapshot_sha256, report_sha256, strategy_hash hold');
  await expect(page.getByTestId('agent-metrics')).toContainText('1,000');
  await expect(page.getByTestId('tester-check')).toHaveCount(6);
  await expect.poll(async () => Number(await page.getByTestId('chart-pane').first().getAttribute('data-markers'))).toBeGreaterThan(0);
  await page.getByTestId('agent-panel').evaluate((el) => el.scrollTo(0, 0));
  await page.screenshot({ path: `${SCREENSHOT_DIR}/chart-to-backtest.png` });

  // Every artifact downloads; Python verifies the browser-signed run and reproduces the report.
  const browserRun = mkdtempSync(join(tmpdir(), 'qt-browser-run-'));
  const names = await downloadAll(page, browserRun);
  expect(names.sort()).toEqual(
    ['backtest.json', 'certificate.json', 'equity.csv', 'pipeline.json', 'snapshot.parquet', 'strategy.json', 'strategy.py', 'validation.json'].sort(),
  );
  const config = mkdtempSync(join(tmpdir(), 'qt-config-'));
  const verified = cli(config, 'verify', browserRun, '--reproduce');
  expect(verified.checks).toEqual(['signature', 'snapshot_sha256', 'report_sha256', 'strategy_hash', 'reproduced']);

  // Python runs the same request on a lake made from the browser's snapshot; the browser opens
  // and verifies that run.
  const lake = join(mkdtempSync(join(tmpdir(), 'qt-lake-')), 'lake.duckdb');
  expect(cli(config, 'import', lake, 'NormalizedBar', join(browserRun, 'snapshot.parquet')).rows).toBe(3000);
  const pythonRun = join(mkdtempSync(join(tmpdir(), 'qt-python-run-')), 'run');
  const made = cli(config, 'agent', lake, 'fetch BTC 1h data -> find bullish engulfing -> build a strategy with $1,000 capital -> backtest', '--out', pythonRun);
  const files = readdirSync(pythonRun).map((name) => join(pythonRun, name));
  await page.getByTestId('agent-import').setInputFiles(files);
  await expect(page.getByTestId('agent-certificate')).toHaveAttribute('data-verified', 'true');
  await expect(page.getByTestId('agent-certificate')).toContainText(String(made.key_id));
  await expect(page.getByTestId('agent-panel')).toContainText('Imported run');
  // The curve is that of the signed report, which keeps up to a thousand points of it.
  await expect.poll(async () => Number(await page.getByTestId('agent-equity-chart').getAttribute('data-points'))).toBeGreaterThan(500);
  // The key is Python's, not this browser's, and what the certificate does not cover says so.
  await expect(page.getByTestId('agent-certificate')).toHaveAttribute('data-signer', 'other');
  await expect(page.getByTestId('agent-unknown-signer')).toBeVisible();
  await expect(page.getByTestId('agent-uncovered').first()).toBeVisible();
  await expect(page.getByTestId('agent-unsigned')).toHaveCount(0);

  // This browser knows its own key.
  await page.getByTestId('agent-import').setInputFiles(readdirSync(browserRun).map((name) => join(browserRun, name)));
  await expect(page.getByTestId('agent-certificate')).toHaveAttribute('data-signer', 'own');

  // Better figures in a file that is not signed are caught.
  const pipeline = join(pythonRun, 'pipeline.json');
  const madePipeline = readFileSync(pipeline, 'utf8');
  const better = JSON.parse(madePipeline) as { metrics: { total_return: number } };
  better.metrics.total_return = 9;
  writeFileSync(pipeline, JSON.stringify(better));
  await page.getByTestId('agent-import').setInputFiles(files);
  await expect(page.getByTestId('agent-certificate')).toContainText('pipeline.json has another total_return');
  await expect(page.getByTestId('agent-unsigned')).toBeVisible();
  await expect(page.getByTestId('agent-metrics')).not.toContainText('+900');

  // A file of another shape is refused, and the page stands.
  writeFileSync(pipeline, '{"request":"x"}');
  await page.getByTestId('agent-import').setInputFiles(files);
  await expect(page.getByTestId('agent-error')).toContainText('pipeline.json: plan must be an object');
  await expect(page.getByTestId('agent-metrics')).toBeVisible();
  writeFileSync(pipeline, madePipeline);

  // A tampered report is caught.
  const tampered = join(pythonRun, 'validation.json');
  writeFileSync(tampered, `${readFileSync(tampered, 'utf8')} `);
  await page.getByTestId('agent-import').setInputFiles(files);
  await expect(page.getByTestId('agent-certificate')).toHaveAttribute('data-verified', 'false');
  await expect(page.getByTestId('agent-certificate')).toContainText('validation.json is not the certified report');
});
