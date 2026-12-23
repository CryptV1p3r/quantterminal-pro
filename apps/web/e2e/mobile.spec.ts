import { devices, expect, type Locator, type Page, test } from '@playwright/test';

import { SCREENSHOT_DIR, market } from './fixtures.ts';

/**
 * The phone layout (Pixel 7 viewport, touch, mobile user agent): one chart over the whole screen
 * with its two bars, sheets that come up from below and every panel as a page over the chart.
 * Everything is done with fingers: Playwright's taps, and raw touch points for drags, holds and
 * pinches.
 */

const phone = devices['Pixel 7'];
test.use({ viewport: phone.viewport, deviceScaleFactor: phone.deviceScaleFactor, isMobile: phone.isMobile, hasTouch: phone.hasTouch, userAgent: phone.userAgent });

type At = readonly [x: number, y: number];

/** Fingers on the screen, sent through the DevTools protocol as the browser gets them on a phone. */
async function fingersOn(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  const send = (type: 'touchStart' | 'touchMove' | 'touchEnd', points: readonly At[]) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points.map(([x, y], id) => ({ x: Math.round(x), y: Math.round(y), id })) });
  /** Every finger from its first place to its second, a frame at a time. */
  const move = async (paths: readonly (readonly [from: At, to: At])[]) => {
    for (let i = 1; i <= paths.length; i++) await send('touchStart', paths.slice(0, i).map(([from]) => from));
    for (let step = 1; step <= 10; step++) {
      await send('touchMove', paths.map(([from, to]) => [from[0] + ((to[0] - from[0]) * step) / 10, from[1] + ((to[1] - from[1]) * step) / 10] as const));
      await page.waitForTimeout(16);
    }
    await send('touchEnd', []);
  };
  return {
    tap: async (at: At) => {
      await send('touchStart', [at]);
      await send('touchEnd', []);
    },
    drag: (from: At, to: At) => move([[from, to]]),
    pinch: move,
    /** Holds a finger still until `held` is through, then lifts it. */
    hold: async (at: At, held: () => Promise<void>) => {
      await send('touchStart', [at]);
      await held();
      await send('touchEnd', []);
    },
  };
}

async function openMarket(page: Page) {
  await page.goto('/');
  await expect(page.getByTestId('phone')).toBeVisible();
  await page.locator('[data-testid=empty-state] input[type=file]').setInputFiles({ name: 'market.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(market())) });
  await expect(page.getByTestId('chart-pane')).toHaveAttribute('data-bars', '600');
}

/** Opens the sheet with every tool and taps one of them. */
async function openTool(page: Page, id: string) {
  await page.getByTestId('phone-more').tap();
  await page.getByTestId('tools-sheet').getByTestId(id).tap();
}

/** Where an element is once the sheet it lies on has come to rest. */
async function restingBox(locator: Locator) {
  let last: string | null = null;
  await expect
    .poll(async () => {
      const box = JSON.stringify(await locator.boundingBox());
      const still = box === last;
      last = box;
      return still;
    })
    .toBe(true);
  const box = await locator.boundingBox();
  if (box === null) throw new Error('not on screen');
  return box;
}

const pane = (page: Page) => page.getByTestId('chart-pane').first();
const shown = (page: Page) => page.getByTestId('phone');

test('charts a market over the whole screen, with sheets for the interval and the tools', async ({ page }) => {
  test.setTimeout(60_000);
  await openMarket(page);
  const symbol = page.getByTestId('phone-symbol');
  const interval = page.getByTestId('phone-interval');
  await expect(symbol).toHaveAttribute('data-instrument', 'BTCUSDT@binance');
  await expect(interval).toHaveAttribute('data-timeframe', '1m');
  // The chart takes all of the screen but the bars below it, and nothing scrolls sideways.
  const box = await pane(page).boundingBox();
  expect(box?.width).toBe(phone.viewport.width);
  expect(box?.height ?? 0).toBeGreaterThan(phone.viewport.height * 0.88);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: `${SCREENSHOT_DIR}/phone-chart.png` });

  // Intervals: one the bars give, one held to make it a favorite, and one they cannot give.
  await interval.tap();
  const sheet = page.getByTestId('interval-sheet');
  await expect(sheet.getByTestId('interval-tip-close')).toBeVisible();
  const three = sheet.getByTestId('interval-3m');
  await expect(three).toHaveAttribute('data-starred', 'false');
  const at = await restingBox(three);
  const fingers = await fingersOn(page);
  await fingers.hold([at.x + at.width / 2, at.y + at.height / 2], () => expect(three.first()).toHaveAttribute('data-starred', 'true'));
  await expect(sheet.getByTestId('interval-favorites').getByTestId('interval-3m')).toBeVisible();
  // Holding it did not pick it, and the tip has done its work.
  await expect(interval).toHaveAttribute('data-timeframe', '1m');
  await expect(sheet.getByTestId('interval-tip-close')).toHaveCount(0);
  await page.screenshot({ path: `${SCREENSHOT_DIR}/phone-interval.png` });
  await sheet.getByTestId('interval-5m').last().tap();
  await expect(sheet).toHaveCount(0);
  await expect(interval).toHaveAttribute('data-timeframe', '5m');
  await expect(pane(page)).toHaveAttribute('data-bars', '120');

  // A swipe along the symbol charts the next market; a tap opens the search.
  const pill = await restingBox(symbol);
  const y = pill.y + pill.height / 2;
  await fingers.drag([pill.x + pill.width * 0.8, y], [pill.x + pill.width * 0.2, y]);
  await expect(symbol).toHaveAttribute('data-instrument', 'ETHUSDT@binance');
  await symbol.tap();
  await expect(page.getByTestId('symbol-search-dialog')).toBeVisible();
  await page.goBack();
  await expect(page.getByTestId('symbol-search-dialog')).toHaveCount(0);

  // Every tool is in one sheet: an indicator, the chart type, a split screen.
  const lines = async () => Number(await pane(page).getAttribute('data-indicator-lines'));
  const before = await lines();
  await page.getByTestId('phone-more').tap();
  await expect(page.getByTestId('tools-sheet')).toBeVisible();
  await page.waitForTimeout(350);
  await page.screenshot({ path: `${SCREENSHOT_DIR}/phone-tools.png` });
  await page.getByTestId('tools-sheet').getByTestId('indicators-button').tap();
  await page.getByPlaceholder(/^Search .* indicators$/).fill('bollinger bands');
  await page.locator('[data-indicator=bbands]').first().tap();
  await page.getByRole('button', { name: 'Done', exact: true }).tap();
  await expect.poll(lines).toBe(before + 3);
  // Its row on the chart has its settings a tap away.
  await page.getByTestId('legend-indicator').first().tap();
  await page.getByTestId('legend-indicator-settings').tap();
  await expect(page.getByRole('dialog', { name: 'Bollinger Bands' })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await openTool(page, 'tool-type');
  await page.getByTestId('chart-type-area').tap();
  await openTool(page, 'tool-type');
  await expect(page.getByTestId('chart-type-area')).toHaveAttribute('aria-pressed', 'true');
  await page.goBack();
  await openTool(page, 'tool-grid');
  await page.getByTestId('layout-option-2h').tap();
  await expect(page.getByTestId('chart-pane')).toHaveCount(2);
});

test('opens every panel as a page, and the back button closes it', async ({ page }) => {
  test.setTimeout(60_000);
  await openMarket(page);
  await openTool(page, 'tool-details');
  await expect(shown(page)).toHaveAttribute('data-page', 'details');
  await expect(page.getByTestId('phone-page').getByRole('heading', { name: 'Symbol details' })).toBeVisible();
  await page.goBack();
  await expect(shown(page)).toHaveAttribute('data-page', 'chart');

  const titles = {
    'tool-tester': 'Strategy tester',
    'tool-scripts': 'Indicator editor',
    'tool-objects': 'Objects',
    'tool-fundamentals': 'Fundamentals',
    'tool-book': 'Order book',
    'tool-orderflow': 'Order flow and DOM',
    'tool-seasonals': 'Seasonals',
    'tool-screener': 'Screener',
    'tool-calendar': 'Economic calendar',
    'tool-agent': 'Chart to backtest',
    'tool-sessions': 'Sessions',
    'tool-risk': 'Risk cockpit',
    'tool-collab': 'Multiplayer',
    'tool-social': 'Social ledger',
    'tool-market': 'Marketplace',
    'tool-workspace': 'Offline and sync',
    'tool-data': 'Data and files',
    'tool-trade': 'Trade',
    'oms-menu': 'Order server',
  };
  for (const [id, title] of Object.entries(titles)) {
    await openTool(page, id);
    const open = page.getByTestId('phone-page');
    await expect(open.getByRole('heading', { name: title, exact: true })).toBeVisible();
    // Nothing on it sticks out over the edge of the screen.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), title).toBe(true);
    await page.getByTestId('phone-back').tap();
    await expect(shown(page)).toHaveAttribute('data-page', 'chart');
  }

  // The watchlist is where closing the chart leads, and a market of it leads back to the chart.
  await page.getByTestId('phone-close').tap();
  await expect(shown(page)).toHaveAttribute('data-page', 'home');
  await page.screenshot({ path: `${SCREENSHOT_DIR}/phone-watchlist.png` });
  await page.getByTestId('phone-page').getByTestId('watchlist-row').filter({ hasText: 'SOLUSDT' }).tap();
  await expect(shown(page)).toHaveAttribute('data-page', 'chart');
  await expect(page.getByTestId('phone-symbol')).toHaveAttribute('data-instrument', 'SOLUSDT@binance');
  await page.getByTestId('phone-close').tap();
  await page.getByTestId('phone-tab-alerts').tap();
  await expect(shown(page)).toHaveAttribute('data-page', 'alerts');
  await page.getByTestId('price-alert-new').tap();
  await page.getByTestId('price-alert-save').tap();
  await expect(page.getByTestId('price-alert')).toHaveCount(1);
  // Two steps back: the watchlist, then the chart it was opened from.
  await page.goBack();
  await expect(shown(page)).toHaveAttribute('data-page', 'home');
  await page.goBack();
  await expect(shown(page)).toHaveAttribute('data-page', 'chart');
});

test('draws with a finger: drag to aim, tap to place, two fingers for the chart', async ({ page }) => {
  await openMarket(page);
  const fingers = await fingersOn(page);
  const chart = pane(page);
  const from = () => page.getByTestId('chart-surface').first().getAttribute('data-range-from');
  const { width, height } = phone.viewport;

  // One finger moves the chart, two fingers stretch it.
  const start = await from();
  await fingers.drag([width * 0.3, height * 0.5], [width * 0.7, height * 0.5]);
  await expect.poll(from).not.toBe(start);
  const panned = await from();
  await fingers.pinch([
    [[width * 0.45, height * 0.5], [width * 0.25, height * 0.5]],
    [[width * 0.55, height * 0.5], [width * 0.75, height * 0.5]],
  ]);
  await expect.poll(from).not.toBe(panned);

  // A favorite tool from the small bar: the cross hair stays clear of the finger that moves it.
  await page.getByTestId('bar-tool-rectangle').tap();
  const aim = page.getByTestId('touch-aim');
  await expect(aim).toHaveAttribute('data-tool', 'rectangle');
  await fingers.drag([width * 0.7, height * 0.7], [width * 0.45, height * 0.6]);
  await expect(aim).toHaveAttribute('data-placed', '0');
  await fingers.tap([width * 0.2, height * 0.75]);
  await expect(aim).toHaveAttribute('data-placed', '1');
  await fingers.drag([width * 0.3, height * 0.5], [width * 0.6, height * 0.65]);
  await page.screenshot({ path: `${SCREENSHOT_DIR}/phone-drawing.png` });
  await fingers.tap([width * 0.2, height * 0.75]);
  await expect(aim).toHaveCount(0);
  await expect(chart).toHaveAttribute('data-drawings', '1');
  await expect(page.getByTestId('drawing-quickbar')).toBeVisible();

  // Another tool from the sheet, given up; then undo and redo from there.
  await page.getByTestId('phone-draw').tap();
  await page.getByTestId('draw-sheet').getByTestId('tool-trendline').tap();
  await expect(page.getByTestId('aim-hint')).toContainText('Trend line');
  await page.getByTestId('aim-cancel').tap();
  await expect(aim).toHaveCount(0);
  await page.getByTestId('phone-draw').tap();
  await page.getByTestId('undo-button').tap();
  await expect(chart).toHaveAttribute('data-drawings', '0');
  await page.getByTestId('redo-button').tap();
  await expect(chart).toHaveAttribute('data-drawings', '1');
  // The bar of favorites goes and comes back to its place.
  const bar = page.getByTestId('tool-bar');
  const place = await bar.boundingBox();
  await page.getByTestId('pref-bar').tap();
  await expect(bar).toHaveCount(0);
  await page.getByTestId('pref-bar').tap();
  await expect.poll(() => bar.boundingBox()).toEqual(place);
  await page.goBack();

  // The drawing and the bar are there after a reload.
  await page.reload();
  await expect(chart).toHaveAttribute('data-drawings', '1', { timeout: 20_000 });
  await expect(page.getByTestId('tool-bar')).toBeVisible();
});

test('backtests on the phone, also without a network, and shows a trade on the chart', async ({ page, context }) => {
  test.setTimeout(90_000);
  await openMarket(page);
  await openTool(page, 'tool-tester');
  const editor = page.getByTestId('tester-editor');
  await expect(editor.locator('.cm-content')).toContainText('"name"');
  // The parser colours the text in idle time, so its spans can arrive a moment later.
  await expect.poll(() => editor.locator('.cm-content span').count(), { timeout: 10_000 }).toBeGreaterThan(10);

  // A slider makes another strategy of it, and moving it back the same one again.
  const hash = page.getByTestId('tester-hash');
  await expect(hash).toHaveText(/^hash [0-9a-f]+/);
  const first = await hash.textContent();
  const slider = page.getByTestId('tester-params').getByTestId('strategy-param-fast');
  const value = await slider.inputValue();
  await slider.focus();
  await page.keyboard.press('ArrowRight');
  await expect(hash).not.toHaveText(first ?? '');
  await page.keyboard.press('ArrowLeft');
  await expect(slider).toHaveValue(value);
  await expect(hash).toHaveText(first ?? '');

  // A typo is reported, and undone.
  await editor.locator('.cm-content').click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type('oops');
  await expect(page.getByTestId('tester-compile-error')).toBeVisible();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(page.getByTestId('tester-compile-error')).toHaveCount(0);

  await page.getByTestId('tester-run').tap();
  const report = page.getByTestId('tester-overview');
  await expect(report).toBeVisible({ timeout: 30_000 });
  // Ten hours of bars say nothing about a year.
  await expect(report).toContainText('Yearly growth—');
  await expect(page.getByTestId('tester-short')).toBeVisible();
  await page.waitForTimeout(900);
  await page.screenshot({ path: `${SCREENSHOT_DIR}/phone-tester.png` });
  await page.getByTestId('tester-view-trades').tap();
  await page.getByTestId('tester-trade').nth(1).tap();
  // The chart lies over the tester now, and closing it leads back to the same report.
  await expect(shown(page)).toHaveAttribute('data-page', 'chart');
  await page.getByTestId('phone-close').tap();
  await expect(shown(page)).toHaveAttribute('data-page', 'tester');
  await expect(page.getByTestId('tester-trade').nth(1)).toBeVisible();

  // The engine runs on the phone itself: the same strategy in TypeScript without a network.
  await context.setOffline(true);
  await page.getByTestId('tester-lang-typescript').tap();
  await expect(editor.locator('.cm-content')).toContainText('export default');
  await expect(hash).toHaveText(first ?? '');
  await page.getByTestId('tester-run').tap();
  await page.getByTestId('tester-view-overview').tap();
  await expect(report).toBeVisible();
  await context.setOffline(false);
});

test('replays from the bar a finger taps, in portrait and turned on its side', async ({ page }) => {
  await openMarket(page);
  const fingers = await fingersOn(page);
  const { width, height } = phone.viewport;
  await openTool(page, 'tool-replay');
  await expect(page.getByTestId('phone-replay')).toBeVisible();
  await fingers.tap([width * 0.4, height * 0.3]);
  const step = page.getByTestId('replay-forward');
  await expect(step).toBeVisible();
  const bars = async () => Number(await pane(page).getAttribute('data-bars'));
  await expect.poll(bars).toBeLessThan(600);
  const at = await bars();
  await step.tap();
  await expect.poll(bars).toBe(at + 1);

  // On its side the bars get lower and the chart keeps the width.
  await page.setViewportSize({ width: height, height: width });
  await expect(step).toBeInViewport();
  await expect(page.getByTestId('phone-more')).toBeInViewport();
  expect((await pane(page).boundingBox())?.width).toBe(height);
  await page.getByTestId('phone-replay-close').tap();
  await expect(page.getByTestId('phone-replay')).toHaveCount(0);
  await expect(pane(page)).toHaveAttribute('data-bars', '600');
});
