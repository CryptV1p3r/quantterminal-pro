import { devices, expect, type Page, test } from '@playwright/test';

import { SCREENSHOT_DIR, market } from './fixtures.ts';

/**
 * The touch-first workstation on a phone (Pixel 7 viewport, touch, mobile user agent): a deck of
 * charts swiped with a real touch gesture, one-tap indicator chips, the CodeMirror strategy editor
 * with syntax highlighting and parameter sliders, and backtests on the phone's own Rust/WASM core,
 * also with the network off.
 */

const phone = devices['Pixel 7'];
test.use({ viewport: phone.viewport, deviceScaleFactor: phone.deviceScaleFactor, isMobile: phone.isMobile, hasTouch: phone.hasTouch, userAgent: phone.userAgent });

/**
 * A horizontal finger swipe on the current card's title strip: raw touch points (start, moves
 * every frame, end) sent through the DevTools protocol, so Chrome's own touch scrolling and
 * scroll snapping move the deck exactly as on a phone. On the chart itself a drag pans the chart.
 */
async function swipe(page: Page, direction: 'left' | 'right') {
  const deck = page.getByTestId('mobile-deck');
  // Let the previous snap come to rest first: a finger lands on a settled card.
  await expect.poll(() => deck.evaluate((el) => el.scrollLeft % el.clientWidth)).toBe(0);
  const card = Number(await deck.getAttribute('data-card'));
  const box = await page.getByTestId('mobile-card-header').nth(card).boundingBox();
  if (box === null) throw new Error('no card');
  const y = Math.round(box.y + box.height / 2);
  const from = direction === 'left' ? box.x + box.width * 0.85 : box.x + box.width * 0.15;
  const step = ((direction === 'left' ? -1 : 1) * box.width * 0.6) / 12;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: Math.round(from), y }] });
  for (let i = 1; i <= 12; i++) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: Math.round(from + i * step), y }] });
    await page.waitForTimeout(16);
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
}

test('runs the mobile workstation: swipeable chart deck, code editor and on-device backtests', async ({ page, context }) => {
  test.setTimeout(120_000);
  await page.goto('/');
  await expect(page.getByTestId('mobile-workstation')).toBeVisible();
  await page.getByTestId('file-input').setInputFiles({ name: 'market.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(market())) });
  await expect(page.getByTestId('mobile-card')).toHaveCount(4);
  await expect(page.getByTestId('mobile-status')).toContainText('4 series');
  const deck = page.getByTestId('mobile-deck');
  await expect(deck).toHaveAttribute('data-card', '0');
  const first = page.getByTestId('mobile-card').nth(0).getByTestId('chart-pane');
  await expect(first).toHaveAttribute('data-bars', '600');

  // One-tap indicator chips on the shared Rust/WASM indicator engine.
  const lines = async () => Number(await first.getAttribute('data-indicator-lines'));
  await expect.poll(lines).toBeGreaterThan(0);
  const withEma = await lines();
  await page.getByTestId('chip-bbands').tap();
  await expect(page.getByTestId('chip-bbands')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(lines).toBe(withEma + 3);
  await page.screenshot({ path: `${SCREENSHOT_DIR}/mobile-workstation.png` });

  // Swipe through the deck with a touch gesture; the dots jump straight to a card.
  await swipe(page, 'left');
  await expect(deck).toHaveAttribute('data-card', '1');
  await expect(page.getByTestId('mobile-card').nth(1).getByTestId('chart-pane')).toHaveAttribute('data-bars', '600');
  await swipe(page, 'left');
  await expect(deck).toHaveAttribute('data-card', '2');
  await swipe(page, 'right');
  await expect(deck).toHaveAttribute('data-card', '1');
  await page.getByRole('button', { name: /^Chart 1:/ }).tap();
  await expect(deck).toHaveAttribute('data-card', '0');

  // The strategy editor: highlighted source, live compile, parameter sliders.
  await page.getByTestId('mobile-tab-strategy').tap();
  const editor = page.getByTestId('mobile-editor');
  await expect(editor.locator('.cm-content')).toContainText('"name"');
  // Syntax highlighting styles the JSON's property names, strings and numbers. CodeMirror's
  // parser runs after the text is shown (in idle time), so the spans can arrive a moment later.
  await expect.poll(() => editor.locator('.cm-content span').count(), { timeout: 10_000 }).toBeGreaterThan(10);
  await expect(page.getByTestId('mobile-params')).toBeVisible();
  const slider = page.locator('[data-testid^="param-"]').first();
  const before = await slider.inputValue();
  await slider.focus();
  await page.keyboard.press('ArrowRight');
  await expect(slider).not.toHaveValue(before);
  await page.keyboard.press('ArrowLeft');
  await expect(slider).toHaveValue(before);

  // A typo in the source is reported, and undone.
  await editor.locator('.cm-content').click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type('oops');
  await expect(page.getByTestId('mobile-strategy-error')).toBeVisible();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(page.getByTestId('mobile-strategy-error')).toHaveCount(0);
  await expect(page.getByTestId('mobile-params')).toBeVisible();

  // Backtest on the phone, then again with the network off: the core runs on the device.
  await page.getByTestId('mobile-run').tap();
  const result = page.getByTestId('mobile-result');
  await expect(result).toBeVisible({ timeout: 30_000 });
  expect(Number(await result.getAttribute('data-trades'))).toBeGreaterThan(0);
  await expect(result).toHaveAttribute('data-hash', /^[0-9a-f]{64}$/);
  const hash = await result.getAttribute('data-hash');
  await context.setOffline(true);
  await expect(page.getByTestId('mobile-offline')).toBeVisible();
  await page.getByTestId('mobile-lang-typescript').tap();
  await expect(editor.locator('.cm-content')).toContainText('export default');
  await expect(page.getByTestId('mobile-params')).toBeVisible();
  await page.getByTestId('mobile-run').tap();
  await expect(result).toBeVisible();
  // The TypeScript source compiles to the same strategy (same hash) as the JSON sample.
  await expect(result).toHaveAttribute('data-hash', hash ?? '');
  await page.screenshot({ path: `${SCREENSHOT_DIR}/mobile-strategy.png` });
  await context.setOffline(false);
});
