/**
 * Orders on the chart, against a real `quantterminal-oms` with its paper venue: an order started
 * from the chart's menu, its lines dragged by their tags and along the line, the fill, and the
 * position closed from the chart, on a computer and on a phone. Every change is read back from the OMS.
 */

import { expect, type Locator, type Page, test } from '@playwright/test';

import { fingersOn, PHONE, restingBox } from './fingers.ts';
import { SCREENSHOT_DIR, market } from './fixtures.ts';
import { startOms, type Oms } from './oms.ts';
import { signInOms } from './shell.ts';

interface Bracket {
  order: { order_id: string; entry_type: string; entry_price: number; qty: number; take_profit_legs: { target_price: number }[]; stop_loss_leg: { stop_price: number } };
  state: string;
  terminal: boolean;
  position: number;
  close_reason: string | null;
}

const rows = market().filter((r) => r.symbol === 'BTCUSDT');
const last = rows.at(-1)?.close ?? 0;
let oms: Oms;

test.beforeAll(async () => {
  test.setTimeout(120_000);
  oms = await startOms({ name: 'chart-orders', instruments: ['BTC-USDT'] });
});
test.afterAll(async () => oms.stop());

/** One account a test, so that they can run side by side. */
const bracketsOf = (account: string, active = true) => oms.request<Bracket[]>('GET', `/v1/brackets?account_id=${account}&active=${active}&limit=50`);
const book = (mid: number) => oms.book('BTC-USDT', [[Number((mid - 0.5).toFixed(1)), 50]], [[Number((mid + 0.5).toFixed(1)), 50]]);
const tick = (price: number) => Number((Math.round(price * 10) / 10).toFixed(1));

async function place(account: string, over: Record<string, unknown> = {}) {
  return oms.request<Bracket>('POST', '/v1/brackets', {
    account_id: account,
    venue: 'paper',
    symbol: 'BTC-USDT',
    side: 'BUY',
    entry_type: 'LIMIT',
    entry_price: tick(last * 0.997),
    qty: 0.1,
    take_profit_legs: [{ target_price: tick(last * 1.003), qty_fraction: 1 }],
    stop_loss_leg: { stop_price: tick(last * 0.994) },
    ...over,
  });
}

async function open(page: Page, account: string) {
  await page.addInitScript((name) => window.localStorage.setItem('qt.trade.account', name), account);
  await page.goto('/');
  await page.locator('input[type=file]').first().setInputFiles({ name: 'market.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(rows)) });
  await expect(page.getByTestId('chart-pane')).toHaveAttribute('data-bars', String(rows.length));
}

const tag = (page: Page, part: string) => page.locator(`[data-testid=order-tag][data-part=${part}]`);
const priceOf = async (line: Locator) => Number(await line.getAttribute('data-price'));
const middle = async (line: Locator) => {
  const box = await line.boundingBox();
  if (box === null) throw new Error('not on screen');
  return { x: box.x + box.width / 3, y: box.y + box.height / 2, left: box.x };
};
async function dragBy(page: Page, from: { x: number; y: number }, dy: number) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x, from.y + dy / 2, { steps: 4 });
  await page.mouse.move(from.x, from.y + dy, { steps: 4 });
}

test('an order from the chart is dragged, filled and closed on the chart', async ({ page }) => {
  await book(last);
  await open(page, 'drag');
  await signInOms(page, oms.url, oms.token);

  // A buy below the market waits as a limit, above it as a stop.
  const pane = await page.getByTestId('chart-pane').boundingBox();
  if (pane === null) throw new Error('no chart');
  await page.mouse.click(pane.x + 300, pane.y + 90, { button: 'right' });
  await expect(page.getByTestId('menu-buy')).toHaveText(/ stop$/);
  await expect(page.getByTestId('menu-sell')).toHaveText(/ limit$/);
  await page.keyboard.press('Escape');
  await page.mouse.click(pane.x + 300, pane.y + pane.height - 120, { button: 'right' });
  await expect(page.getByTestId('menu-buy')).toHaveText(/ limit$/);
  await page.getByTestId('menu-buy').click();
  await expect(page.getByTestId('trade-type')).toHaveValue('LIMIT');
  await page.getByTestId('trade-entry').fill(String(tick(last * 0.997)));
  await page.getByTestId('trade-qty').fill('0.1');
  await page.getByTestId('trade-target').fill(String(tick(last * 1.003)));
  await page.getByTestId('trade-stop').fill(String(tick(last * 0.994)));
  await page.getByTestId('trade-submit').click();
  await expect(page.getByTestId('trade-message')).toHaveText(/^Waiting to buy 0.1 BTC-USDT at/);
  await expect(page.getByTestId('chart-pane')).toHaveAttribute('data-orders', '3');
  await expect(page.getByTestId('trade-bracket')).toHaveCount(1);
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${SCREENSHOT_DIR}/chart-orders-waiting.png` });

  // The stop, by its tag.
  const stop = await priceOf(tag(page, 'stop'));
  await dragBy(page, await middle(tag(page, 'stop')), 24);
  expect(await priceOf(tag(page, 'stop'))).toBeLessThan(stop);
  await page.mouse.up();
  await expect(tag(page, 'stop')).toHaveAttribute('data-busy', 'false');
  const lower = await priceOf(tag(page, 'stop'));
  expect(lower).toBeLessThan(stop);
  expect((await bracketsOf('drag'))[0]?.order.stop_loss_leg.stop_price).toBe(lower);

  // The entry, anywhere along its line: the stop and the target come along.
  const before = { entry: await priceOf(tag(page, 'entry')), target: await priceOf(tag(page, 'target')) };
  const line = await middle(tag(page, 'entry'));
  await dragBy(page, { x: pane.x + 200, y: line.y }, 12);
  await page.screenshot({ path: `${SCREENSHOT_DIR}/chart-orders-dragging.png` });
  await page.mouse.up();
  await expect(tag(page, 'entry')).toHaveAttribute('data-busy', 'false');
  const moved = (await bracketsOf('drag'))[0]?.order;
  const by = (moved?.entry_price ?? 0) - before.entry;
  expect(by).toBeLessThan(0);
  expect(moved?.stop_loss_leg.stop_price).toBeCloseTo(lower + by, 1);
  expect(moved?.take_profit_legs[0]?.target_price).toBeCloseTo(before.target + by, 1);
  expect(await priceOf(tag(page, 'entry'))).toBe(moved?.entry_price);

  // Escape puts a line back, and a place where the order would trade at once is refused.
  await dragBy(page, await middle(tag(page, 'entry')), 30);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  expect(await priceOf(tag(page, 'entry'))).toBe(moved?.entry_price);
  await dragBy(page, await middle(tag(page, 'entry')), (await middle(tag(page, 'target'))).y - (await middle(tag(page, 'entry'))).y);
  await page.mouse.up();
  await expect(page.getByTestId('alert-toast')).toHaveText(/would trade at once/);
  expect((await bracketsOf('drag'))[0]?.order.entry_price).toBe(moved?.entry_price);

  // The market comes down to the entry: the order becomes a position.
  await book((moved?.entry_price ?? 0) - 2);
  await expect(tag(page, 'position')).toBeVisible();
  await expect(tag(page, 'entry')).toHaveCount(0);
  await expect(page.getByTestId('alert-toast')).toHaveText(/^Bought 0.1 BTC-USDT at/);
  await expect(page.getByTestId('trade-positions').locator('tbody tr')).toHaveCount(1);
  await page.screenshot({ path: `${SCREENSHOT_DIR}/chart-orders-position.png` });

  // Closing asks first.
  await tag(page, 'position').getByTestId('order-close').click();
  await expect(page.getByTestId('order-question')).toContainText('is sold at the market');
  await page.getByTestId('order-question-no').click();
  expect(await bracketsOf('drag')).toHaveLength(1);
  await tag(page, 'position').getByTestId('order-close').click();
  await page.getByTestId('order-question-yes').click();
  await expect(page.getByTestId('order-tag')).toHaveCount(0);
  await expect(page.getByTestId('alert-toast')).toHaveText(/^Long BTC-USDT closed at the market/);
  expect((await bracketsOf('drag', false)).map((b) => [b.terminal, b.close_reason])).toEqual([[true, 'flattened']]);
});

test('orders placed elsewhere show up, only on charts of their market, and a waiting one is taken back', async ({ page }) => {
  await book(last);
  await open(page, 'elsewhere');
  await signInOms(page, oms.url, oms.token);
  await expect(page.getByTestId('chart-pane')).toHaveAttribute('data-orders', '0');
  await place('elsewhere');
  await expect(page.getByTestId('order-tag')).toHaveCount(3);
  await tag(page, 'entry').getByTestId('order-close').click();
  await expect(page.getByTestId('order-tag')).toHaveCount(0);
  await expect(page.getByTestId('alert-toast')).toHaveText('BTC-USDT order cancelled');

  // The keyboard moves a line too.
  await place('elsewhere');
  await expect(page.getByTestId('order-tag')).toHaveCount(3);
  const stop = await priceOf(tag(page, 'stop'));
  await tag(page, 'stop').focus();
  await page.keyboard.press('Shift+ArrowDown');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await bracketsOf('elsewhere'))[0]?.order.stop_loss_leg.stop_price).toBeLessThan(stop);

  // Another market on the chart has no orders.
  const other = rows.map((r) => ({ ...r, symbol: 'ETHUSDT' }));
  await page.locator('input[type=file]').first().setInputFiles({ name: 'eth.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(other)) });
  await expect(page.getByTestId('chart-pane')).toHaveAttribute('data-orders', '0');
});

test.describe('on a phone', () => {
  test.use(PHONE);

  test('a finger drags the stop, and closes the position', async ({ page }) => {
    await book(last);
    await page.addInitScript(() => window.localStorage.setItem('qt.trade.account', 'phone'));
    await page.goto('/');
    await page.locator('[data-testid=empty-state] input[type=file]').setInputFiles({ name: 'market.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(rows)) });
    await expect(page.getByTestId('chart-pane')).toHaveAttribute('data-bars', String(rows.length));
    await page.getByTestId('phone-more').tap();
    await page.getByTestId('tools-sheet').getByTestId('oms-menu').tap();
    await page.getByTestId('oms-url').fill(oms.url);
    await page.getByTestId('oms-token').fill(oms.token);
    await page.getByTestId('oms-sign-in').tap();
    await expect(page.getByTestId('oms-sign-in')).toHaveCount(0);
    await page.getByTestId('phone-back').tap();
    await place('phone');
    await expect(page.getByTestId('order-tag')).toHaveCount(3);
    const stop = await priceOf(tag(page, 'stop'));
    const box = await restingBox(tag(page, 'stop'));
    // Large enough for a finger, and inside the screen.
    expect(box.height).toBeGreaterThanOrEqual(30);
    expect(box.x).toBeGreaterThanOrEqual(0);
    await page.screenshot({ path: `${SCREENSHOT_DIR}/phone-orders.png` });
    const range = () => page.getByTestId('chart-surface').first().getAttribute('data-range-from');
    const before = await range();
    const fingers = await fingersOn(page);
    const from = [box.x + box.width / 3, box.y + box.height / 2] as const;
    await fingers.drag(from, [from[0], from[1] + 40]);
    await expect.poll(async () => (await bracketsOf('phone'))[0]?.order.stop_loss_leg.stop_price).toBeLessThan(stop);
    await expect(tag(page, 'stop')).toHaveAttribute('data-busy', 'false');
    expect(await priceOf(tag(page, 'stop'))).toBe((await bracketsOf('phone'))[0]?.order.stop_loss_leg.stop_price);
    // The finger moved the order, not the chart.
    expect(await range()).toBe(before);
    await tag(page, 'entry').getByTestId('order-close').tap();
    await expect(page.getByTestId('order-tag')).toHaveCount(0);
  });
});
