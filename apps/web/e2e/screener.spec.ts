import { expect, test } from '@playwright/test';

import { SCREENSHOT_DIR, rng } from './fixtures.ts';
import { activeSymbol, mockOmsSignIn, signInOms } from './shell.ts';

const DAY = 86_400_000;
const LAST_DAY = Date.UTC(2026, 11, 8);
const QUERY = 'coins with volume spike > 3x 30-day average, RSI < 30, and positive funding';

/** TA-Lib RSI at the last bar (averages seeded with the mean of the first `n` changes). */
function rsi(close: readonly number[], n = 14): number {
  if (close.length <= n) return Number.NaN;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= n; i++) {
    const d = (close[i] as number) - (close[i - 1] as number);
    if (d > 0) gain += d;
    else loss -= d;
  }
  gain /= n;
  loss /= n;
  for (let i = n + 1; i < close.length; i++) {
    const d = (close[i] as number) - (close[i - 1] as number);
    gain = (gain * (n - 1) + Math.max(d, 0)) / n;
    loss = (loss * (n - 1) + Math.max(-d, 0)) / n;
  }
  return gain + loss === 0 ? 0 : (100 * gain) / (gain + loss);
}

interface Expected {
  rsi: number;
  rel: number;
  dollar: number;
}

/**
 * 200 coins of daily bars: every coin but one in four falls 2.5 % a day for its last 20 days,
 * half of them print six times their usual volume on the last day, and one in four pays positive
 * funding. An equity, two FX pairs and a future share the lake.
 */
function universe() {
  const rows: Record<string, unknown>[] = [];
  const expected = new Map<string, Expected>();
  const n = 60;
  for (let s = 0; s < 200; s++) {
    const random = rng(s + 1);
    let price = 50 + s;
    const close: number[] = [];
    const volume: number[] = [];
    for (let k = 0; k < n; k++) {
      price *= s % 4 !== 3 && k >= n - 20 ? 0.975 : 1 + (random() - 0.5) * 0.04;
      close.push(Math.round(price * 1e6) / 1e6);
      volume.push(1000 + Math.round(random() * 500_000) / 1000);
    }
    if (s % 4 < 2) volume[n - 1] = (volume[n - 1] as number) * 6;
    const funding = s % 4 === 0 ? 0.0002 : -0.0001;
    const symbol = `C${String(s).padStart(3, '0')}USDT`;
    for (let k = 0; k < n; k++) {
      const c = close[k] as number;
      const o = k === 0 ? c : (close[k - 1] as number);
      rows.push({
        symbol,
        venue: 'binance',
        asset_class: 'CRYPTO',
        timeframe: '1d',
        ts_open: LAST_DAY - (n - 1 - k) * DAY,
        open: o,
        high: Math.max(o, c),
        low: Math.min(o, c),
        close: c,
        volume: volume[k],
        quote_volume: c * (volume[k] as number),
        trades_count: 10,
        funding_rate: funding,
      });
    }
    const previous = volume.slice(-31, -1);
    const rel = (volume[n - 1] as number) / (previous.reduce((a, b) => a + b, 0) / previous.length);
    const r = rsi(close);
    if (rel > 3 && r < 30 && funding > 0) expected.set(symbol, { rsi: r, rel, dollar: (close[n - 1] as number) * (volume[n - 1] as number) });
  }
  // Other asset classes: an equity copy of a matching coin stays out of a crypto screen.
  const twin = rows.filter((r) => r.symbol === 'C000USDT').map((r) => ({ ...r, symbol: 'EQ', venue: 'nasdaq', asset_class: 'EQUITY', funding_rate: undefined }));
  const daily = (symbol: string, venue: string, assetClass: string, base: number, lastChange: number) =>
    Array.from({ length: 5 }, (_, k) => {
      const prev = base;
      const c = k === 4 ? base * (1 + lastChange) : base;
      return { symbol, venue, asset_class: assetClass, timeframe: '1d', ts_open: LAST_DAY - (4 - k) * DAY, open: prev, high: Math.max(prev, c), low: Math.min(prev, c), close: c, volume: 1e6, quote_volume: 1e6 * c, trades_count: 100 };
    });
  rows.push(...twin, ...daily('EURUSD', 'oanda', 'FX', 1.1, 0.015), ...daily('GBPUSD', 'oanda', 'FX', 1.3, -0.004), ...daily('ESZ6', 'cme', 'FUTURES', 6100, 0.012));
  return { rows: rows.map((r) => Object.fromEntries(Object.entries(r).filter(([, v]) => v !== undefined))), expected };
}

test('plain-English screens compile to DuckDB scans across asset classes and become background alerts', async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1600, height: 1100 });
  await page.goto('/');
  const { rows, expected } = universe();
  expect(expected.size).toBe(50);
  await page.getByTestId('file-input').setInputFiles({ name: 'universe.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(rows)) });
  await expect(page.getByTestId('lake-activity')).toHaveText(`Saved ${rows.length} bars from universe.json`, { timeout: 60_000 });
  await page.getByTestId('panel-screener').click();

  // The first example compiles as typed; the plan explains itself and keeps values out of the SQL.
  const query = page.getByTestId('screener-query');
  await expect(query).toHaveValue(QUERY);
  await expect(page.getByTestId('screener-explain')).toContainText('Universe: crypto');
  await page.getByTestId('screener-sql-toggle').click();
  await expect(page.getByTestId('screener-sql')).toContainText('normalized_bars');
  await expect(page.getByTestId('screener-sql')).toContainText('$1');

  await page.getByTestId('screener-run').click();
  const results = page.getByTestId('screener-row');
  await expect(results).toHaveCount(50);
  // Largest dollar volume first; RSI as TA-Lib computes it.
  const order = [...expected].sort((a, b) => b[1].dollar - a[1].dollar).map(([symbol]) => symbol);
  expect(await results.evaluateAll((trs) => trs.map((tr) => tr.getAttribute('data-symbol')))).toEqual(order);
  for (const symbol of order.slice(0, 5)) {
    const want = expected.get(symbol) as Expected;
    const row = page.locator(`[data-testid="screener-row"][data-symbol="${symbol}"]`);
    await expect(row.locator('[data-column="rsi_14"]')).toHaveText(want.rsi.toLocaleString('en-US', { maximumFractionDigits: 2 }));
    await expect(row.locator('[data-column="rel_volume_30"]')).toHaveText(`${want.rel.toLocaleString('en-US', { maximumFractionDigits: 2 })}×`);
    await expect(row.locator('[data-column="funding_rate"]')).toHaveText('0.02%');
  }
  const timing = page.getByTestId('screener-timing');
  await expect(timing).toHaveAttribute('data-rows', '50');
  // The first scan prepares and plans the statement; repeats (an alert's scans) reuse it. The
  // documented budget is < 50 ms: the best of three repeat scans of 12,000+ bars in DuckDB-WASM.
  const scans = [Number(await timing.getAttribute('data-ms'))];
  for (let i = 0; i < 3; i++) {
    await timing.evaluate((el) => el.setAttribute('data-ms', 'pending'));
    await page.getByTestId('screener-run').click();
    await expect(timing).not.toHaveAttribute('data-ms', 'pending');
    scans.push(Number(await timing.getAttribute('data-ms')));
  }
  test.info().annotations.push({ type: 'scan ms (DuckDB-WASM, first then repeats)', description: scans.map((ms) => ms.toFixed(1)).join(', ') });
  expect(Math.min(...scans.slice(1))).toBeLessThan(50);

  // Clicking a result shows it on the active chart.
  await page.locator(`[data-testid="screener-row"][data-symbol="${order[0]}"]`).click();
  await expect(activeSymbol(page)).toHaveAttribute('data-instrument', `${order[0]}@binance`);

  // Compile errors point at the words the compiler could not read.
  await query.fill('coins with rsi < banana');
  await expect(page.getByTestId('screener-error-span')).toHaveText('banana');
  await expect(page.getByTestId('screener-error')).toContainText('expected a number or a metric to compare with');
  await expect(page.getByTestId('screener-run')).toBeDisabled();

  // Cross-asset: FX, futures and options, by change over the last bar.
  await query.fill('forex, futures and options with change > 1%');
  await page.getByTestId('screener-run').click();
  await expect(results).toHaveCount(2);
  expect(new Set(await results.evaluateAll((trs) => trs.map((tr) => tr.getAttribute('data-symbol'))))).toEqual(new Set(['EURUSD', 'ESZ6']));

  // One click turns the scan into a background alert in this browser.
  await query.fill(QUERY);
  await page.getByTestId('screener-run').click();
  await expect(results).toHaveCount(50);
  await page.getByTestId('screener-alert-interval').fill('5');
  await page.getByTestId('screener-alert-local').click();
  await expect(page.getByTestId('screener-alert')).toHaveCount(1);
  const event = page.getByTestId('screener-alert-event');
  await expect(event).toHaveCount(1, { timeout: 15_000 });
  await expect(event.first()).toHaveAttribute('data-kind', 'triggered');
  await expect(event.first()).toContainText('and 45 more');
  await expect(page.getByTestId('alert-toast')).toHaveAttribute('data-panel', 'screener');
  await expect(page.getByTestId('screener-alert-state')).toContainText('50 matches');

  // ... and keeps scanning with the panel closed: the next scan (5 s later) finds nothing new.
  await page.getByTestId('panel-screener').click();
  await page.waitForTimeout(6_000);
  await page.getByTestId('panel-screener').click();
  await expect(page.getByTestId('screener-alert-event')).toHaveCount(1);

  // Or on the OMS server: it receives the English query and the token, never SQL.
  let posted: Record<string, unknown> | null = null;
  let auth: string | undefined;
  const alert = { alert_id: 'a1', name: 'Capitulation coins', query: QUERY, options: {}, trigger: 'enter', interval_s: 60, webhook: true, enabled: true, created_at: 0, updated_at: 0, last_run_at: null, last_matches: null, last_elapsed_ms: null, last_error: null };
  const cors = { 'Access-Control-Allow-Origin': '*' };
  await page.route('http://127.0.0.1:8710/v1/alerts', async (route) => {
    if (route.request().method() === 'POST') {
      posted = route.request().postDataJSON() as Record<string, unknown>;
      auth = route.request().headers().authorization;
      await route.fulfill({ status: 201, contentType: 'application/json', headers: cors, body: JSON.stringify({ ...alert, plan: null, matched: null }) });
    } else {
      await route.fulfill({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify(posted === null ? [] : [{ ...alert, last_run_at: Date.now(), last_matches: 50 }]) });
    }
  });
  await page.route('http://127.0.0.1:8710/v1/alerts/events?**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: cors,
      // The first poll asks for the latest events; later polls (after=1) get nothing new.
      body: route.request().url().includes('after=') ? '[]' : JSON.stringify([{ seq: 1, alert_id: 'a1', name: 'Capitulation coins', query: QUERY, kind: 'triggered', ts: Date.now(), matches: 50, entered: order.slice(0, 3).map((symbol) => ({ symbol, venue: 'binance' })), entered_count: 50, left: [], left_count: 0, elapsed_ms: 4.2, error: null, webhook: { status: 200, attempts: 1 } }]),
    }),
  );
  await mockOmsSignIn(page);
  await signInOms(page, 'http://127.0.0.1:8710', 'test-token');
  await page.getByTestId('screener-alert-name').fill('Capitulation coins');
  await page.getByTestId('screener-alert-webhook').check();
  await page.getByTestId('screener-alert-oms').click();
  await expect(page.getByTestId('screener-alert-note')).toHaveText('The OMS scans “Capitulation coins” every 60 s and calls its webhook.');
  await expect(page.getByTestId('oms-alert')).toHaveCount(1);
  await expect(page.getByTestId('oms-alert-event')).toContainText(`Capitulation coins: ${order.slice(0, 3).join(', ')} and 45 more`);
  expect(posted).toEqual({ query: QUERY, name: 'Capitulation coins', trigger: 'enter', interval_s: 60, webhook: true });
  expect(auth).toBe('Bearer test-token');
  await page.getByTestId('screener-run').click();
  await expect(results).toHaveCount(50);
  await page.screenshot({ path: `${SCREENSHOT_DIR}/nl-screener.png` });
});
