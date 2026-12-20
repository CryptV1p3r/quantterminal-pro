import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test } from '@playwright/test';

import { SCREENSHOT_DIR } from './fixtures.ts';
import { mockOmsSignIn, signInOms } from './shell.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..');

interface Series {
  name: string;
  ts: number[];
  close: number[];
}
interface VarExpected {
  confidence: number;
  [method: string]: number | number[];
}
interface Fixture {
  input: { holdings: { symbol: string; quantity: number; price?: number }[]; prices: Series[]; factors: Series[] };
  expected: {
    value: number;
    var: VarExpected[];
    drawdown: { drawdown: number; contributions: number[] };
    correlation: { order: number[]; clusters: number[] };
    stress: { id: string; pnl: number; holdings: { method: string }[] }[];
  };
}

const fixture = JSON.parse(readFileSync(join(ROOT, 'fixtures/risk/risk.json'), 'utf8')) as Fixture;
const VENUES: Record<string, [string, 'CRYPTO' | 'EQUITY']> = {
  BTCUSDT: ['binance', 'CRYPTO'],
  ETHUSDT: ['binance', 'CRYPTO'],
  COIN: ['nasdaq', 'EQUITY'],
  NVDA: ['nasdaq', 'EQUITY'],
  TLT: ['nasdaq', 'EQUITY'],
  SPY: ['arca', 'EQUITY'],
  QQQ: ['nasdaq', 'EQUITY'],
};

/** The reference fixture's daily closes as NormalizedBar rows (its BTC factor is BTCUSDT). */
function dailyBars() {
  return [...fixture.input.prices, ...fixture.input.factors.filter((f) => f.name !== 'BTC')].flatMap((s) => {
    const [venue, assetClass] = VENUES[s.name] ?? ['nasdaq', 'EQUITY'];
    return s.ts.map((t, i) => {
      const close = s.close[i] ?? 0;
      return { symbol: s.name, venue, asset_class: assetClass, timeframe: '1d', ts_open: t, open: close, high: close, low: close, close, volume: 1000, quote_volume: 1000 * close, trades_count: 1 };
    });
  });
}

const close = (actual: number, expected: number, rel: number) => Math.abs(actual - expected) <= rel * Math.max(Math.abs(expected), 1);
const lastClose = (name: string) => {
  const s = fixture.input.prices.find((p) => p.name === name);
  return s?.close[s.close.length - 1] ?? 0;
};

test('risk cockpit reproduces the reference report from OMS positions and stresses them', async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1600, height: 1500 });

  // The OMS's open positions on the paper account (the fixture's holdings at their last closes).
  const OMS = 'http://127.0.0.1:65531';
  const positions = fixture.input.holdings.map((h) => {
    const [venue, assetClass] = VENUES[h.symbol] ?? ['nasdaq', 'EQUITY'];
    const mark = h.price ?? lastClose(h.symbol);
    return {
      position_id: `${h.symbol}-${venue}`,
      account_id: 'paper',
      venue,
      asset_class: assetClass,
      symbol: h.symbol,
      net_qty: h.quantity,
      avg_entry: mark,
      mark_price: mark,
      unrealized_pnl: 0,
      realized_pnl: 0,
      margin_used: 0,
      delta_exposure: h.quantity * mark,
      beta_benchmark: 1,
    };
  });
  await page.route(`${OMS}/v1/accounts/paper/positions`, (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(positions) }),
  );

  await page.goto('/');
  const rows = dailyBars();
  await page.getByTestId('file-input').setInputFiles({ name: 'risk.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(rows)) });
  await expect(page.getByTestId('lake-activity')).toHaveText(`Saved ${rows.length} bars from risk.json`, { timeout: 60_000 });
  await page.getByTestId('panel-risk').click();

  // Factors map to the loaded benchmarks by ticker.
  await expect(page.getByTestId('risk-factor-SPY')).toHaveValue('SPY@arca');
  await expect(page.getByTestId('risk-factor-QQQ')).toHaveValue('QQQ@nasdaq');
  await expect(page.getByTestId('risk-factor-BTC')).toHaveValue('BTCUSDT@binance');

  // Holdings come from the OMS; TLT becomes a bond with duration and convexity.
  await mockOmsSignIn(page, OMS);
  await signInOms(page, OMS, 'risk-token');
  await page.getByTestId('risk-load-positions').click();
  await expect(page.getByTestId('risk-note')).toContainText('Loaded 5 positions from paper');
  await expect(page.getByTestId('risk-holding')).toHaveCount(5);
  const tlt = page.locator('[data-testid="risk-holding"][data-instrument="TLT@nasdaq"]');
  await tlt.getByTestId('risk-holding-class').selectOption('BOND');
  await tlt.getByTestId('risk-holding-duration').fill('16.5');
  await tlt.getByTestId('risk-holding-convexity').fill('3.6');

  // The fixture's settings.
  for (const [id, value] of [
    ['risk-horizon', '10'],
    ['risk-lookback', '380'],
    ['risk-paths', '4000'],
    ['risk-seed', '11'],
    ['risk-window', '40'],
    ['risk-snapshots', '5'],
  ] as const) {
    await page.getByTestId(id).fill(value);
  }

  // Every VaR and ES equals the NumPy/SciPy reference (to the Rust tests' tolerance).
  await expect(page.getByTestId('risk-kpi-value')).toContainText('80,097');
  const cells = page.getByTestId('risk-var-cell');
  await expect(cells).toHaveCount(12);
  for (let i = 0; i < 12; i += 1) {
    const cell = cells.nth(i);
    const method = (await cell.getAttribute('data-method')) ?? '';
    const confidence = Number(await cell.getAttribute('data-confidence'));
    const actual = Number(await cell.getAttribute('data-value'));
    const expected = fixture.expected.var.find((v) => v.confidence === confidence)?.[method];
    expect(typeof expected, `${method} at ${confidence}`).toBe('number');
    expect(close(actual, expected as number, 1e-9), `${method} at ${confidence}: ${actual} vs ${String(expected)}`).toBe(true);
  }
  await expect(page.getByTestId('risk-position')).toHaveCount(5);

  // Factors: three factor shares plus the idiosyncratic rest add up to one.
  const shares = await page.getByTestId('risk-variance-share').evaluateAll((els) => els.map((e) => Number(e.getAttribute('data-share'))));
  expect(shares).toHaveLength(4);
  expect(Math.abs(shares.reduce((a, b) => a + b, 0) - 1)).toBeLessThan(1e-9);
  await expect(page.getByTestId('risk-loading')).toHaveCount(6);

  // Correlation: dendrogram order and clusters as SciPy's average linkage.
  await expect(page.getByTestId('risk-correlation-cell')).toHaveCount(25);
  const clusters = await page.getByTestId('risk-cluster').evaluateAll((els) => els.map((e) => Number(e.getAttribute('data-cluster'))));
  expect(clusters).toEqual(fixture.expected.correlation.order.map((i) => fixture.expected.correlation.clusters[i]));
  const fullPair = await page.getByTestId('risk-correlation-cell').nth(1).getAttribute('data-value');
  await page.getByTestId('risk-correlation-window').fill('0');
  await expect(page.getByTestId('risk-correlation-label')).toContainText('40 returns to');
  expect(await page.getByTestId('risk-correlation-cell').nth(1).getAttribute('data-value')).not.toBe(fullPair);
  await page.getByTestId('risk-correlation-window').fill('-1');
  await expect(page.getByTestId('risk-correlation-label')).toHaveText('full sample');
  expect(Number(await page.getByTestId('risk-rolling-correlation').getAttribute('data-last'))).not.toBeNaN();

  // Drawdown attribution sums to the drawdown.
  const contributions = await page.getByTestId('risk-drawdown-contribution').evaluateAll((els) => els.map((e) => Number(e.getAttribute('data-value'))));
  fixture.expected.drawdown.contributions.forEach((c, i) => expect(close(contributions[i] ?? Number.NaN, c, 1e-9)).toBe(true));
  await expect(page.getByTestId('risk-drawdown-chart')).toHaveAttribute('data-points', '381');

  // The four built-in scenarios, P&L as the reference.
  const scenarios = page.getByTestId('risk-scenario');
  await expect(scenarios).toHaveCount(4);
  for (const s of fixture.expected.stress) {
    const pnl = Number(await page.locator(`[data-testid="risk-scenario"][data-id="${s.id}"]`).getAttribute('data-pnl'));
    expect(close(pnl, s.pnl, 1e-9), `${s.id}: ${pnl} vs ${s.pnl}`).toBe(true);
  }
  await page.locator('[data-testid="risk-scenario"][data-id="covid_2020"]').click();
  await expect(page.getByTestId('risk-scenario-detail')).toContainText('yields -80 bp');
  const methods = await page.getByTestId('risk-scenario-holding').evaluateAll((els) => els.map((e) => e.getAttribute('data-method')));
  expect(methods).toEqual(fixture.expected.stress.find((s) => s.id === 'covid_2020')?.holdings.map((h) => h.method));

  // A custom scenario: BTC -30% with yields +50 bp.
  await page.getByTestId('risk-custom-name').fill('Crypto unwind, yields up');
  await page.getByTestId('risk-custom-BTC').fill('-30');
  await page.getByTestId('risk-custom-rates').fill('50');
  await page.getByTestId('risk-custom-add').click();
  await expect(scenarios).toHaveCount(5);
  const custom = page.locator('[data-testid="risk-scenario"][data-id="custom_1"]');
  await expect(custom).toContainText('Crypto unwind, yields up');
  expect(Number(await custom.getAttribute('data-pnl'))).toBeLessThan(0);
  await expect(page.getByTestId('risk-scenario-detail')).toContainText('BTC -30.0%');
  await expect(page.getByTestId('risk-scenario-detail')).toContainText('implied');
  await expect(page.getByTestId('risk-kpi-worst')).toContainText('-60% crypto winter');

  // Turning the GFC off leaves the other scenarios.
  await page.getByTestId('risk-scenario-toggle').first().uncheck();
  await expect(scenarios).toHaveCount(4);
  await page.getByTestId('risk-scenario-toggle').first().check();
  await expect(scenarios).toHaveCount(5);
  await page.locator('[data-testid="risk-scenario"][data-id="covid_2020"]').click();

  await page.getByTestId('module-panel').screenshot({ path: join(SCREENSHOT_DIR, 'risk-stress-cockpit.png') });
});
