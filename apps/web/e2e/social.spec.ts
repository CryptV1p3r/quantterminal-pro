import { type Browser, expect, type Page, test } from '@playwright/test';

import { SCREENSHOT_DIR } from './fixtures.ts';
import { type Oms, type OmsUser, startOms } from './oms.ts';
import { signInOms, signOutOms } from './shell.ts';

/**
 * The accountability feed on a real OMS: a call is published from a live paper bracket, the
 * spam and pump-and-dump screen blocks hype, hindsight calls are refused, the OMS resolves the
 * call when the bracket closes (realized R, reputation), and every reader verifies the signed,
 * hash-chained ledger in the browser against the attestation key it pinned, with the feed held
 * against the entries and the ledger against the one this browser saw before.
 */

const SYMBOL = 'BTCUSDT';
const PUMP = 'GUARANTEED 100X MOON!!! 🚀🚀🚀 buy now before it is too late, join my telegram for VIP signals!!!';

let oms: Oms;
let alice: OmsUser;
let bob: OmsUser;

test.beforeAll(async () => {
  test.setTimeout(120_000);
  oms = await startOms({ name: 'social', instruments: [SYMBOL], extra: ['[social]', 'max_fill_age_s = 2'] });
  alice = await oms.user('alice', ['alice-paper']);
  bob = await oms.user('bob', ['bob-paper']);
  await oms.book(SYMBOL, [[99.5, 5]], [[100.5, 5]]);
});

test.afterAll(async () => {
  await oms?.stop();
});

const TARGETS = [
  { target_price: 110, qty_fraction: 0.5 },
  { target_price: 120, qty_fraction: 0.5 },
];

/** A long paper bracket of Alice's: entry 100, stop 95, targets 110 and 120 by default. */
async function bracket(orderId: string, qty = 1, targets = TARGETS): Promise<void> {
  await oms.request(
    'POST',
    '/v1/brackets',
    {
      order_id: orderId,
      account_id: 'alice-paper',
      venue: 'paper',
      symbol: SYMBOL,
      side: 'BUY',
      entry_type: 'LIMIT',
      entry_price: 100,
      qty,
      take_profit_legs: targets,
      stop_loss_leg: { stop_price: 95 },
    },
    alice.token,
  );
}

async function state(orderId: string): Promise<{ state: string; terminal: boolean; position: number }> {
  return oms.request('GET', `/v1/brackets/${orderId}`, undefined, alice.token);
}

async function feed(browser: Browser, who: OmsUser): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1600, height: 1100 } });
  const page = await context.newPage();
  await page.goto('/');
  await page.getByTestId('panel-social').click();
  await signInOms(page, oms.url, who.token);
  await expect(page.getByTestId('social-me')).toContainText(who.name);
  // The browser pins the OMS's Ed25519 attestation key on sign-in.
  await expect(page.getByTestId('ledger-key')).toHaveAttribute('data-key-id', /^[0-9a-f]{16}$/);
  return page;
}

test('publishes calls linked to paper brackets, screens hype, resolves them and verifies the ledger', async ({ browser }) => {
  test.setTimeout(150_000);
  await bracket('call-1');
  await bracket('pump-1', 1, [{ target_price: 400, qty_fraction: 1 }]);
  await bracket('shill-1');
  const a = await feed(browser, alice);

  // Screen, then publish a call on a live (unfilled) bracket. The tabs stay mounted, so the
  // feed's entries can be checked from the publish tab.
  await a.getByTestId('social-tab-publish').click();
  await a.getByTestId('social-bracket').selectOption('call-1');
  await a.getByTestId('social-text').fill('Reclaim of the weekly open; invalid under 95, targets 110 and 120.');
  await a.getByTestId('social-screen').click();
  await expect(a.getByTestId('social-screen-report')).toHaveAttribute('data-verdict', 'publish');
  await a.getByTestId('social-publish').click();
  const call = a.locator('[data-testid="social-signal"][data-order="call-1"]');
  await expect(call).toHaveAttribute('data-status', 'open');
  await expect(call).toHaveAttribute('data-flagged', 'false');

  // One call per ticket: the same bracket cannot back a second (or rewritten) call.
  await a.getByTestId('social-bracket').selectOption('call-1');
  await a.getByTestId('social-text').fill('Same trade, better story.');
  await a.getByTestId('social-publish').click();
  await expect(a.getByTestId('social-error')).toContainText('already backs a call');

  // Pump-and-dump hype on a 4x target is blocked before it reaches the feed, with the reasons.
  await a.getByTestId('social-bracket').selectOption('pump-1');
  await a.getByTestId('social-text').fill(PUMP);
  await a.getByTestId('social-publish').click();
  await expect(a.getByTestId('social-screen-report')).toHaveAttribute('data-verdict', 'block');
  await expect(a.locator('[data-testid="screen-finding"][data-code="EXTREME_TARGET"]')).toBeVisible();
  await expect(a.getByTestId('social-error')).toContainText('spam and pump-and-dump screen');
  await expect(a.locator('[data-testid="social-signal"][data-order="pump-1"]')).toHaveCount(0);
  // The same words on a sane target are published, but flagged for every reader.
  await a.getByTestId('social-bracket').selectOption('shill-1');
  await a.getByTestId('social-text').fill(PUMP);
  await a.getByTestId('social-screen').click();
  await expect(a.getByTestId('social-screen-report')).toHaveAttribute('data-verdict', 'flag');
  await a.getByTestId('social-publish').click();
  await expect(a.locator('[data-testid="social-signal"][data-order="shill-1"]')).toHaveAttribute('data-flagged', 'true');

  // Hindsight: a bracket that filled earlier than the window cannot be published any more.
  await bracket('late-1', 0.5);
  await oms.book(SYMBOL, [[99.5, 5]], [[100, 5]]);
  await expect.poll(async () => (await state('late-1')).position).toBe(0.5);
  await expect.poll(async () => (await state('call-1')).position).toBe(1);
  await a.waitForTimeout(2_500);
  await a.getByTestId('social-refresh').click();
  await a.getByTestId('social-bracket').selectOption('late-1');
  await a.getByTestId('social-text').fill('Called it: long from 100.');
  await a.getByTestId('social-publish').click();
  await expect(a.getByTestId('social-error')).toContainText('calls are published before or as they fill');
  await expect(a.locator('[data-testid="social-signal"][data-order="late-1"]')).toHaveCount(0);

  // The market runs through both targets: the OMS resolves the call from its own fills.
  await oms.book(SYMBOL, [[110, 5]], [[110.5, 5]]);
  await oms.book(SYMBOL, [[120, 5]], [[120.5, 5]]);
  await expect.poll(async () => (await state('call-1')).terminal).toBe(true);
  await expect.poll(async () => (await state('shill-1')).terminal).toBe(true);
  await expect(call).toHaveAttribute('data-status', 'resolved', { timeout: 15_000 });
  // +10 and +20 on half each, against a 5-point risk: 3 R less fees.
  const r = Number(await call.getByTestId('signal-outcome').getAttribute('data-r'));
  expect(r).toBeGreaterThan(2.9);
  expect(r).toBeLessThan(3.0);
  // Readers get the result in R, never the size, the profit or the account.
  await expect(call).not.toContainText('P&L');
  const [view] = await oms.request<{ execution: object; resolution: object }[]>('GET', '/v1/social/signals', undefined, bob.token);
  expect(Object.keys(view?.execution ?? {}).sort()).toEqual(['entry_type', 'order_id', 'side', 'simulated', 'state', 'venue']);
  expect(Object.keys(view?.resolution ?? {}).sort()).toEqual(['close_reason', 'reputation_score']);
  await a.getByTestId('social-tab-reputation').click();
  const author = a.locator(`[data-testid="social-author"][data-author="${alice.id}"]`);
  await expect(author).toHaveAttribute('data-kind', 'paper');
  expect(Number(await author.getAttribute('data-score'))).toBeGreaterThan(50);

  // Any reader re-verifies the whole chain (hashes, links, signatures) against the pinned key.
  const b = await feed(browser, bob);
  const seen = b.locator('[data-testid="social-signal"][data-order="call-1"]');
  await expect(seen).toHaveAttribute('data-status', 'resolved');
  await expect(seen).toContainText('alice');
  for (const page of [a, b]) {
    await page.getByTestId('social-tab-ledger').click();
    await page.getByTestId('ledger-verify').click();
    await expect(page.getByTestId('ledger-check')).toHaveAttribute('data-ok', 'true');
    // Two publishes and two resolutions; refused calls never reach the ledger.
    await expect(page.getByTestId('ledger-check')).toHaveAttribute('data-entries', '4');
    await expect(page.locator('[data-testid="social-signal"][data-order="call-1"]')).toHaveAttribute('data-ledger', 'checked');
  }

  // A feed that says something else than the ledger is named, call by call.
  await b.route('**/v1/social/signals?*', async (route) => {
    const response = await route.fetch();
    const calls = (await response.json()) as { execution: { order_id: string }; signal: { realized_r_multiple: number } }[];
    for (const c of calls) if (c.execution.order_id === 'call-1') c.signal.realized_r_multiple = 9;
    await route.fulfill({ response, json: calls.filter((c) => c.execution.order_id === 'call-1') });
  });
  await b.getByTestId('ledger-verify').click();
  await expect(b.getByTestId('ledger-check')).toHaveAttribute('data-ok', 'false');
  await expect(b.getByTestId('ledger-check')).toContainText('1 call of the feed differs from the ledger');
  await expect(b.getByTestId('ledger-check')).toContainText('the feed leaves out 1 call of the ledger');
  await expect(seen).toHaveAttribute('data-ledger', 'differs');
  await expect(seen.getByTestId('signal-differs')).toContainText('realized_r_multiple differs from its resolution');
  await b.unroute('**/v1/social/signals?*');

  // A ledger without its last entry has every link in order, and is still not the one seen before.
  await b.route('**/v1/social/ledger?*', async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: ((await response.json()) as unknown[]).slice(0, 3) });
  });
  await b.reload();
  await expect(b.getByTestId('social-me')).toHaveCount(0);
  await signInOms(b, oms.url, bob.token);
  await b.getByTestId('social-tab-ledger').click();
  await expect(b.getByTestId('ledger-key')).toBeVisible();
  await b.getByTestId('ledger-verify').click();
  await expect(b.getByTestId('ledger-check')).toContainText('Entry #4: missing, although this browser checked it before.');
  await expect(b.getByTestId('ledger-accept')).toBeVisible();
  await b.unroute('**/v1/social/ledger?*');
  await b.getByTestId('ledger-verify').click();
  await expect(b.getByTestId('ledger-check')).toHaveAttribute('data-ok', 'true');
  await expect(b.getByTestId('ledger-accept')).toHaveCount(0);
  await a.getByTestId('social-tab-feed').click();
  await a.screenshot({ path: `${SCREENSHOT_DIR}/social-ledger.png` });

  // The next person at this browser sees nothing of Alice's: not her calls, not her draft.
  await a.getByTestId('social-tab-publish').click();
  await a.getByTestId('social-text').fill('A draft of mine');
  await signOutOms(a);
  await expect(a.getByTestId('social-signal')).toHaveCount(0);
  await signInOms(a, oms.url, bob.token);
  await expect(a.getByTestId('social-me')).toContainText('bob');
  await expect(a.getByTestId('social-text')).toHaveValue('');
  await expect(a.getByTestId('social-bracket').locator('option[value="pump-1"]')).toHaveCount(0);
  await a.context().close();
  await b.context().close();
});
