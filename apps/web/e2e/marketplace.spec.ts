import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { type Browser, expect, type Page, test } from '@playwright/test';

import { SCREENSHOT_DIR, swingDaily } from './fixtures.ts';
import { type Oms, type OmsUser, ROOT, startOms } from './oms.ts';
import { signInOms } from './shell.ts';

/**
 * The creator marketplace and copy trading on a real OMS: a creator lists compiled WASM modules
 * (the OMS audits them in its sandbox: six checks for a strategy, determinism and repainting for
 * an indicator, and signs the badge), buyers verify badges in the browser, subscribe and run the
 * modules on the server without ever receiving their bytes, follow the strategy through the copy
 * router with a drawdown breaker, the strategy graduates paper -> six checks -> live, and a
 * subscription charge is disputed and refunded.
 */

const SYMBOL = 'SWING';
/** The EMA cross goes long on the bar after these, and that bar opened today: its next order is the strategy's own. */
const COUNT = 1448;
const DAY = 86_400_000;
const BARS = swingDaily(COUNT).map((bar, i) => ({ ...bar, ts_open: (Math.floor(Date.now() / DAY) - COUNT + i) * DAY }));
const EMA = readFileSync(join(ROOT, 'fixtures/marketplace/qt_ema_cross.wasm'));
const ZSCORE = readFileSync(join(ROOT, 'fixtures/marketplace/qt_zscore.wasm'));
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

let oms: Oms;
let carol: OmsUser;
let dave: OmsUser;

test.beforeAll(async () => {
  test.setTimeout(150_000);
  oms = await startOms({
    name: 'market',
    instruments: [SYMBOL],
    lakeBars: BARS,
    extra: ['[marketplace]', 'min_paper_trades = 1', 'min_paper_days = 0', '', '[copy]', 'mark_every_s = 0.5'],
  });
  carol = await oms.user('carol', ['lead']);
  dave = await oms.user('dave', ['dave-paper']);
  await oms.book(SYMBOL, [[99.5, 5]], [[100, 5]]);
});

test.afterAll(async () => {
  await oms?.stop();
});

async function marketplace(browser: Browser, who: OmsUser): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1600, height: 1150 } });
  const page = await context.newPage();
  await page.goto('/');
  // The swing bars on the chart prefill the audit series (the OMS lake holds the same bars).
  await page.getByTestId('file-input').setInputFiles({ name: 'swing.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(BARS)) });
  await expect(page.getByTestId('status')).toContainText(`${COUNT} bars`);
  await page.getByTestId('panel-market').click();
  await signInOms(page, oms.url, who.token);
  await expect(page.getByTestId('market-key')).toHaveAttribute('data-key-id', /^[0-9a-f]{16}$/);
  return page;
}

async function list(page: Page, file: string, bytes: Buffer, pricing: () => Promise<void>, leader: string): Promise<string> {
  await page.getByTestId('market-tab-publish').click();
  await page.getByTestId('market-module-file').setInputFiles({ name: file, mimeType: 'application/wasm', buffer: bytes });
  // The browser hashes the module before upload; the OMS must list exactly that module.
  await expect(page.getByTestId('market-module-hash')).toHaveAttribute('data-hash', sha256(bytes));
  await expect(page.getByTestId('market-audit-symbol')).toHaveValue('SWING');
  await expect(page.getByTestId('market-audit-venue')).toHaveValue('sim');
  await expect(page.getByTestId('market-audit-timeframe')).toHaveValue('1d');
  await pricing();
  await page.getByTestId('market-leader').selectOption(leader);
  await page.getByTestId('market-publish').click();
  await expect(page.getByTestId('market-listed')).toBeVisible({ timeout: 60_000 });
  return (await page.getByTestId('market-listed').getAttribute('data-listing')) ?? '';
}

test('lists sandboxed modules with signed audits, runs them, copies a strategy and settles a dispute', async ({ browser }) => {
  test.setTimeout(240_000);
  const c = await marketplace(browser, carol);

  // Carol lists a strategy (performance fee, her `lead` account as the copied leader) and an
  // indicator (monthly subscription).
  const strategy = await list(
    c,
    'qt_ema_cross.wasm',
    EMA,
    async () => {
      await c.getByTestId('market-title').fill('EMA cross, swing filter');
      await c.getByTestId('market-pricing').selectOption('performance');
      await c.getByTestId('market-fee-rate').fill('0.2');
      await c.getByTestId('market-leader-equity').fill('200');
    },
    'lead',
  );
  const indicator = await list(
    c,
    'qt_zscore.wasm',
    ZSCORE,
    async () => {
      await c.getByTestId('market-title').fill('Z-score bands');
      await c.getByTestId('market-pricing').selectOption('subscription');
      await c.getByTestId('market-price').fill('9');
    },
    '',
  );

  // The OMS never serves a module back.
  const listed = await fetch(`${oms.url}/v1/marketplace/listings`, { headers: { Authorization: `Bearer ${dave.token}` } });
  const body = await listed.text();
  expect(listed.ok).toBe(true);
  expect(body).not.toContain(EMA.toString('base64').slice(0, 200));
  expect(body).not.toContain(ZSCORE.toString('base64').slice(0, 200));

  // Badges verify in the browser against the pinned key: the strategy passed all six checks.
  await c.getByTestId('market-tab-listings').click();
  const row = c.locator(`[data-testid="market-listing"][data-listing="${strategy}"]`);
  await expect(row).toHaveAttribute('data-badge', 'verified');
  await expect(row).toHaveAttribute('data-passed', 'true');
  await expect(row).toHaveAttribute('data-stage', 'validated');
  await expect(c.locator(`[data-testid="market-listing"][data-listing="${indicator}"]`)).toHaveAttribute('data-badge', 'verified');
  await row.click();
  await expect(c.getByTestId('badge-check')).toHaveCount(6);
  await expect(c.locator('[data-testid="badge-check"][data-passed="true"]')).toHaveCount(6);
  await c.screenshot({ path: `${SCREENSHOT_DIR}/marketplace-listing.png` });

  // Dave subscribes to both and runs them on the server's bars (no source, no host access).
  const d = await marketplace(browser, dave);
  await d.locator(`[data-testid="market-listing"][data-listing="${indicator}"]`).click();
  await expect(d.getByTestId('badge-verified')).toHaveAttribute('data-passed', 'true');
  await expect(d.getByTestId('market-run')).toBeDisabled();
  await d.getByTestId('market-subscribe').click();
  await expect(d.getByTestId('market-entitled')).toBeVisible();
  await expect(d.getByTestId('market-run-symbol')).toHaveValue('SWING');
  await d.getByTestId('market-run').click();
  await expect(d.getByTestId('market-run-result')).toHaveAttribute('data-kind', 'indicator');
  expect(Number(await d.getByTestId('market-run-result').getAttribute('data-bars'))).toBeGreaterThan(100);

  await d.locator(`[data-testid="market-listing"][data-listing="${strategy}"]`).click();
  await d.getByTestId('market-subscribe').click();
  await expect(d.getByTestId('market-entitled')).toBeVisible();
  await d.getByTestId('market-run').click();
  await expect(d.getByTestId('market-run-result')).toHaveAttribute('data-kind', 'strategy');
  expect(Number(await d.getByTestId('market-run-result').getAttribute('data-trades'))).toBeGreaterThan(0);

  // Dave copies the strategy on his paper account with a 1 % drawdown breaker.
  await d.getByTestId('market-tab-copy').click();
  await d.getByTestId('copy-listing').selectOption(strategy);
  await d.getByTestId('copy-account').selectOption('dave-paper');
  await d.getByTestId('copy-follower_equity').fill('200');
  await d.getByTestId('copy-max_fraction').fill('1');
  await d.getByTestId('copy-max_drawdown').fill('0.01');
  await d.getByTestId('copy-subscribe').click();
  const sub = d.getByTestId('copy-subscription');
  await expect(sub).toHaveAttribute('data-status', 'active');

  // Carol's strategy trades on paper: the router copies it to Dave at proportional size. A second
  // order with the strategy's hash is not one that it signalled, and stays Carol's.
  for (const [n, order_id] of ['lead-1', 'by-hand'].entries()) {
    const order = {
      order_id,
      account_id: 'lead',
      venue: 'paper',
      symbol: SYMBOL,
      side: 'BUY',
      entry_type: 'MARKET',
      entry_price: 100,
      qty: 1,
      take_profit_legs: [{ target_price: 110, qty_fraction: 1 }],
      stop_loss_leg: { stop_price: 95 },
      strategy_hash: sha256(EMA),
    };
    await oms.request('POST', '/v1/brackets', order, carol.token);
    await expect(sub).toHaveAttribute('data-copies', String(n + 1), { timeout: 20_000 });
  }
  const copies = await oms.request<{ copies: { status: string; qty: number | null; copy_order_id: string }[] }>(
    'GET',
    `/v1/copy/subscriptions/${await sub.getAttribute('data-sub')}`,
    undefined,
    dave.token,
  );
  expect(copies.copies.map((x) => [x.status, x.qty])).toEqual([
    ['placed', 1],
    ['skipped', null],
  ]);
  await expect(sub).toContainText('the strategy signalled one order here');

  // The price drops 4 %: Dave's breaker trips and flattens his copy; Carol's trade stays open.
  await oms.trade(SYMBOL, 96);
  await expect(sub).toHaveAttribute('data-status', 'tripped', { timeout: 20_000 });
  const copy = await oms.request<{ terminal: boolean }>('GET', `/v1/brackets/${copies.copies[0]?.copy_order_id}`, undefined, dave.token);
  expect(copy.terminal).toBe(true);
  expect((await oms.request<{ terminal: boolean }>('GET', '/v1/brackets/lead-1', undefined, carol.token)).terminal).toBe(false);
  await d.screenshot({ path: `${SCREENSHOT_DIR}/copy-trading.png` });

  // Carol's paper trade reaches its target: with a passing badge and a paper record the
  // strategy graduates to live.
  await oms.book(SYMBOL, [[110, 5]], [[110.5, 5]]);
  await expect.poll(async () => (await oms.request<{ terminal: boolean }>('GET', '/v1/brackets/lead-1', undefined, carol.token)).terminal).toBe(true);
  await c.locator(`[data-testid="market-listing"][data-listing="${indicator}"]`).click();
  await row.click();
  await expect(c.getByTestId('market-paper')).toContainText('1 trade signalled by the strategy');
  await expect(c.getByTestId('market-paper')).toContainText('1 other order left out');
  await expect(c.getByTestId('market-promote')).toBeEnabled();
  await c.getByTestId('market-promote').click();
  await expect(c.getByTestId('market-stage')).toHaveText('live');
  await expect(c.locator(`[data-testid="market-listing"][data-listing="${strategy}"]`)).toHaveAttribute('data-stage', 'live');
  const stages = await oms.request<{ stage: string }[]>('GET', `/v1/marketplace/listings/${strategy}/stages`, undefined, dave.token);
  expect(stages.map((s) => s.stage)).toEqual(['paper', 'validated', 'live']);

  // Dave disputes the indicator subscription; Carol refunds it.
  await d.getByTestId('market-tab-billing').click();
  const charge = d.locator('[data-testid="market-charge"][data-kind="subscription"]');
  await expect(charge).toHaveAttribute('data-amount', '9');
  await charge.getByTestId('dispute-reason').fill('The bands repaint on my charts.');
  await charge.getByTestId('dispute-open').click();
  await expect(d.getByTestId('market-dispute')).toHaveAttribute('data-status', 'open');
  await c.getByTestId('market-tab-billing').click();
  await expect(c.getByTestId('market-dispute')).toHaveAttribute('data-status', 'open');
  await c.getByTestId('dispute-refund').click();
  await expect(c.getByTestId('market-dispute')).toHaveAttribute('data-status', 'refunded');
  await d.getByTestId('market-tab-listings').click();
  await d.getByTestId('market-tab-billing').click();
  await expect(d.getByTestId('market-dispute')).toHaveAttribute('data-status', 'refunded');
  await c.context().close();
  await d.context().close();
});
