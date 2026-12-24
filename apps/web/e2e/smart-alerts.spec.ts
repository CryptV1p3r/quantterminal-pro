import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test } from '@playwright/test';

import { SCREENSHOT_DIR } from './fixtures.ts';
import { signInOms, signOutOms } from './shell.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const ORIGIN = 'http://127.0.0.1:4173';
const TOKEN = 'e2e-smart-alerts-token-0123456789';
const H = 3_600_000;
const T0 = Date.UTC(2026, 10, 2);

/**
 * 80 hourly BTCUSDT bars that drift under 68,000 and then reclaim it on the last bar with
 * three times the average volume and positive funding: the example rule fires on that bar.
 */
function reclaimBars() {
  return Array.from({ length: 80 }, (_, i) => {
    const last = i === 79;
    const close = last ? 68_400 : 67_000 + 600 * Math.sin(i / 6);
    const open = last ? 67_900 : close - 50;
    const volume = last ? 3_000 : 1_000 + (i % 5) * 10;
    return {
      symbol: 'BTCUSDT',
      venue: 'binance',
      asset_class: 'CRYPTO',
      timeframe: '1h',
      ts_open: T0 + i * H,
      open,
      high: Math.max(open, close) + 40,
      low: Math.min(open, close) - 40,
      close,
      volume,
      quote_volume: volume * close,
      trades_count: 100,
      funding_rate: 0.0001,
    };
  });
}

function csv(rows: ReturnType<typeof reclaimBars>): string {
  const columns = Object.keys(rows[0] ?? {}) as (keyof (typeof rows)[number])[];
  const lines = rows.map((r) => columns.map((c) => (c === 'ts_open' ? new Date(r.ts_open).toISOString() : String(r[c]))).join(','));
  return `${columns.join(',')}\n${lines.join('\n')}\n`;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => (typeof address === 'object' && address !== null ? resolve(address.port) : reject(new Error('no port'))));
    });
  });
}

let oms: ChildProcess | null = null;
let omsUrl = '';
let omsLog = '';

test.beforeAll(async () => {
  test.setTimeout(120_000);
  const dir = mkdtempSync(join(tmpdir(), 'qt-smart-alerts-'));
  const lake = join(dir, 'lake.duckdb');
  writeFileSync(join(dir, 'bars.csv'), csv(reclaimBars()));
  execFileSync('uv', ['run', '--quiet', 'quantterminal', 'import', lake, 'NormalizedBar', join(dir, 'bars.csv')], { cwd: ROOT });
  const port = await freePort();
  omsUrl = `http://127.0.0.1:${port}`;
  writeFileSync(
    join(dir, 'oms.toml'),
    [
      '[server]',
      'host = "127.0.0.1"',
      `port = ${port}`,
      `database = "${join(dir, 'oms.sqlite')}"`,
      'token_env = "QT_E2E_OMS_TOKEN"',
      `cors_origins = ["${ORIGIN}"]`,
      '',
      '[venues.paper]',
      'kind = "paper"',
      'instruments = { "BTCUSDT" = { tick_size = 0.1, lot_size = 0.001, min_qty = 0.001 } }',
      '',
      '[alerts]',
      `lake = "${lake}"`,
      'default_interval_s = 3600',
      '',
    ].join('\n'),
  );
  oms = spawn('uv', ['run', '--quiet', 'quantterminal-oms', '--config', join(dir, 'oms.toml')], {
    cwd: ROOT,
    env: { ...process.env, QT_E2E_OMS_TOKEN: TOKEN },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  oms.stdout?.on('data', (chunk: Buffer) => (omsLog += chunk.toString()));
  oms.stderr?.on('data', (chunk: Buffer) => (omsLog += chunk.toString()));
  const deadline = Date.now() + 90_000;
  for (;;) {
    try {
      const response = await fetch(`${omsUrl}/health`, { headers: { Authorization: `Bearer ${TOKEN}` } });
      if (response.ok) break;
    } catch {
      // Not listening yet.
    }
    if (oms.exitCode !== null || Date.now() > deadline) throw new Error(`the OMS did not start:\n${omsLog}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
});

test.afterAll(async () => {
  if (oms === null || oms.exitCode !== null) return;
  const exited = new Promise((resolve) => oms?.once('exit', resolve));
  oms.kill('SIGTERM');
  await exited;
});

test('compiles an English rule to a tree and arms an Alert → Bracket order on the OMS', async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1600, height: 1250 });
  await page.goto('/');
  await page
    .getByTestId('file-input')
    .setInputFiles({ name: 'btc-reclaim.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(reclaimBars())) });
  await expect(page.getByTestId('status')).toContainText('80 bars');
  await page.getByTestId('panel-alerts').click();

  // Unreadable words are pointed at.
  await page.getByTestId('alert-rule').fill('alert me if BTC wobbles');
  await expect(page.getByTestId('alert-error-span')).toContainText('wobbles');

  // The example: AND of a cross and two comparisons, all true on the last bar.
  await page.getByTestId('alert-rule').fill('alert me if BTC reclaims 68k with volume > 2x 20-bar average and funding is positive');
  await expect(page.getByTestId('alert-explain')).toHaveText(
    'close crosses above 68000 AND volume > 2 × mean volume of the 20 prior bars AND funding rate > 0',
  );
  await expect(page.locator('[data-testid="alert-node"][data-op="and"]')).toHaveAttribute('data-value', 'true');
  await expect(page.locator('[data-testid="alert-node"][data-value="true"]')).toHaveCount(4);
  await expect(page.getByTestId('alert-preview')).toContainText('fires 1 time over 80 bars');
  await expect(page.getByTestId('alert-preview')).toContainText('and on the latest bar');
  await expect.poll(async () => Number(await page.getByTestId('chart-pane').first().getAttribute('data-markers'))).toBe(1);

  // A long bracket: 1 % stop, half at 1R and half at 2R, priced from the signal close.
  await expect(page.getByTestId('bracket-symbol')).toHaveValue('BTCUSDT');
  await expect(page.getByTestId('bracket-preview')).toContainText('buy 0.0100 BTCUSDT at 68,400.00, stop 67,716.00, targets 69,084.00 / 69,768.00');

  await signInOms(page, omsUrl, TOKEN);
  await page.getByTestId('alert-create').click();
  await expect(page.getByTestId('alert-note')).toContainText('The OMS watches BTCUSDT@binance 1h');
  await expect(page.getByTestId('smart-alert')).toHaveCount(1);

  // The OMS evaluates its own lake: the rule fires on the latest bar and the armed bracket goes
  // to the paper venue under an idempotent id, then the action disarms itself (one fire).
  await page.getByTestId('smart-alert-run').click();
  const fired = page.locator('[data-testid="smart-alert-event"][data-kind="fired"]');
  await expect(fired).toHaveCount(1, { timeout: 30_000 });
  await expect(fired).toHaveAttribute('data-action', 'submitted');
  await expect(fired).toContainText('sent to paper');
  await expect(fired).toContainText('entry 68,400.00, stop 67,716.00, targets 69,084.00 / 69,768.00');
  await expect(page.getByTestId('smart-alert')).toHaveAttribute('data-armed', 'false');

  const orderId = /bracket (alert-[0-9a-f]+-\d+)/.exec((await fired.textContent()) ?? '')?.[1];
  expect(orderId).toMatch(new RegExp(`-${T0 + 79 * H}$`));
  const bracket = (await (await fetch(`${omsUrl}/v1/brackets/${orderId}`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json()) as {
    order: { side: string; qty: number; stop_loss_leg: { stop_price: number }; take_profit_legs: { target_price: number; qty_fraction: number }[] };
  };
  expect(bracket.order.side).toBe('BUY');
  expect(bracket.order.qty).toBe(0.01);
  expect(bracket.order.stop_loss_leg.stop_price).toBe(67_716);
  expect(bracket.order.take_profit_legs.map((l) => [l.target_price, l.qty_fraction])).toEqual([
    [69_084, 0.5],
    [69_768, 0.5],
  ]);

  // One click arms it again.
  await page.getByTestId('smart-alert-arm').click();
  await expect(page.getByTestId('smart-alert')).toHaveAttribute('data-armed', 'true');
  await page.getByTestId('alerts-panel').evaluate((el) => el.scrollTo(0, 0));
  await page.screenshot({ path: `${SCREENSHOT_DIR}/alert-to-bracket.png` });

  // A chart that changes under the form does not take the alert along: the user has to say so.
  await page.getByTestId('alert-rule').fill('alert me if close crosses above 70000');
  await expect(page.getByTestId('alert-create')).toBeEnabled();
  const other = reclaimBars().map((bar) => ({ ...bar, symbol: 'ETHUSDT' }));
  await page.getByTestId('file-input').setInputFiles({ name: 'eth.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(other)) });
  await expect(page.getByTestId('alert-moved')).toContainText('This alert is for BTCUSDT@binance 1h');
  await expect(page.getByTestId('alert-create')).toBeDisabled();
  await page.getByTestId('alert-take-chart').click();
  await expect(page.getByTestId('alert-moved')).toHaveCount(0);
  await expect(page.getByTestId('alert-create')).toBeEnabled();

  // Signed out, nothing of the account stays on the page.
  await signOutOms(page);
  await expect(page.getByTestId('smart-alert')).toHaveCount(0);
  await expect(page.getByTestId('smart-alert-event')).toHaveCount(0);
});
