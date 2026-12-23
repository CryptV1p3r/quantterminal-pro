/**
 * The chart settings: colours, lines, labels and dates change while the window is open, Cancel puts
 * them back, a look is kept under a name through a reload, and messages stay until they are closed.
 */

import { expect, test, type Page } from '@playwright/test';

import { PHONE } from './fingers.ts';
import { SCREENSHOT_DIR, walk } from './fixtures.ts';
import { openPanel, pickTimeframe } from './shell.ts';

const STEP = 900_000;
/** Four days of quarter hours from midnight, so that three days begin inside the chart. */
const rows = walk({ symbol: 'BTCUSDT', venue: 'binance', timeframe: '15m', stepMs: STEP, start: Date.UTC(2026, 10, 9), count: 4 * 96, price: 97_000, seed: 1 });

const section = (page: Page, id: string) => page.getByTestId(`settings-section-${id}`).click();

async function openSettings(page: Page) {
  await page.getByTestId('chart-surface').first().click({ button: 'right', position: { x: 420, y: 260 } });
  await page.getByTestId('menu-chart-settings').click();
  await expect(page.getByTestId('chart-settings')).toBeVisible();
}

/** Picks a colour by its number, or the way back to the automatic one for `null`. */
async function pickColor(page: Page, id: string, color: string | null) {
  await page.getByTestId(id).click();
  if (color === null) await page.getByTestId('color-auto').click();
  else {
    await page.getByRole('textbox', { name: /hex/i }).fill(color);
    await page.keyboard.press('Enter');
  }
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('swatch')).toHaveCount(0);
}

/** The colour of the chart's own canvas at a place of its first pane. */
const pixel = (page: Page, x: number, y: number) =>
  page.evaluate(
    ([px, py]) => {
      const canvas = document.querySelector<HTMLCanvasElement>('[data-testid=chart-surface] canvas');
      const data = canvas?.getContext('2d')?.getImageData((px ?? 0) * devicePixelRatio, (py ?? 0) * devicePixelRatio, 1, 1).data ?? [];
      return `#${[...data].slice(0, 3).map((v) => v.toString(16).padStart(2, '0')).join('')}`;
    },
    [x, y],
  );

test.describe('on a computer', () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1500, height: 900 });
    await page.goto('/');
    await page.getByTestId('file-input').setInputFiles({ name: 'bars.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(rows)) });
    await expect(page.getByTestId('chart-pane')).toHaveAttribute('data-bars', String(rows.length));
  });

  test('a look is set, saved under a name and chosen again after a reload', async ({ page }) => {
    const pane = page.getByTestId('chart-pane');
    await expect(pane).toHaveAttribute('data-day-breaks', '0');
    await openSettings(page);

    // Bars: a border and a wick of their own colour, and the way back to the body's.
    await expect(page.getByTestId('setting-wickUpColor')).toHaveAttribute('data-color', '#22ab94');
    await pickColor(page, 'setting-upColor', '#3366ff');
    await expect(page.getByTestId('setting-wickUpColor')).toHaveAttribute('data-color', '#3366ff');
    await pickColor(page, 'setting-wickUpColor', '#ffcc00');
    await expect(page.getByTestId('setting-wickUpColor')).toHaveAttribute('data-color', '#ffcc00');
    await pickColor(page, 'setting-wickUpColor', null);
    await expect(page.getByTestId('setting-wickUpColor')).toHaveAttribute('data-color', '#3366ff');
    await page.getByTestId('setting-borders').click();
    await pickColor(page, 'setting-borderDownColor', '#ffffff');
    await page.getByTestId('setting-colorBy').click();
    await page.screenshot({ path: `${SCREENSHOT_DIR}/chart-settings-bars.png` });

    // Labels and dates.
    await section(page, 'scales');
    await page.getByTestId('setting-nameLabel').click();
    await page.getByTestId('setting-percentLabel').click();
    await page.getByTestId('setting-scaleSize').fill('14');
    await page.keyboard.press('Tab');
    await section(page, 'time');
    await page.getByTestId('setting-dayBreaks').click();
    await expect(pane).toHaveAttribute('data-day-breaks', '3');
    await page.getByTestId('setting-dateFormat').selectOption('yyyy-MM-dd');
    await expect(page.getByTestId('clock')).not.toHaveText(/AM|PM/);
    await page.getByTestId('setting-hours12').selectOption('12');
    await expect(page.getByTestId('clock')).toHaveText(/AM|PM/);

    // The background fades from one colour to the other.
    await section(page, 'canvas');
    await pickColor(page, 'setting-background', '#102040');
    await page.getByTestId('setting-backgroundKind').selectOption('gradient');
    await pickColor(page, 'setting-backgroundTo', '#000000');
    await page.getByTestId('setting-grid').selectOption('none');
    await expect.poll(() => pixel(page, 3, 1)).toBe('#102040');
    expect(await pixel(page, 3, 500)).not.toBe('#102040');

    await expect(page.getByTestId('template-button')).toHaveAttribute('data-name', '');
    await page.getByTestId('template-button').click();
    await page.getByTestId('template-save').click();
    await page.getByTestId('template-name').fill('Night blue');
    await page.getByTestId('template-name-save').click();
    await expect(page.getByTestId('template-button')).toHaveAttribute('data-name', 'Night blue');
    await page.getByTestId('settings-done').click();
    await page.mouse.move(600, 420);
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${SCREENSHOT_DIR}/chart-template-night-blue.png` });

    // Back to how it was, from the chart's own menu, and the saved look again after a reload.
    await page.getByTestId('chart-surface').first().click({ button: 'right', position: { x: 420, y: 260 } });
    await page.getByTestId('menu-templates').click();
    await expect(page.getByTestId('menu-template')).toHaveText('Night blue');
    await page.getByTestId('menu-template-default').click();
    await expect(pane).toHaveAttribute('data-day-breaks', '0');
    await expect.poll(() => pixel(page, 3, 1)).toBe('#000000');
    await page.waitForTimeout(600);
    await page.reload();
    await expect(pane).toHaveAttribute('data-bars', String(rows.length));
    await expect(pane).toHaveAttribute('data-day-breaks', '0');
    await page.getByTestId('chart-surface').first().click({ button: 'right', position: { x: 420, y: 260 } });
    await page.getByTestId('menu-templates').click();
    await page.getByTestId('menu-template').click();
    await expect(pane).toHaveAttribute('data-day-breaks', '3');
    await expect.poll(() => pixel(page, 3, 1)).toBe('#102040');
    await expect(page.getByTestId('clock')).toHaveText(/AM|PM/);

    // A day has no days inside it.
    await pickTimeframe(page, '1d');
    await expect(pane).toHaveAttribute('data-day-breaks', '0');

    // Renamed, then deleted.
    await openSettings(page);
    await page.getByTestId('template-button').click();
    await page.getByTestId('template-rename').click();
    await page.getByTestId('template-name').fill('Evening');
    await page.getByTestId('template-name-save').click();
    await expect(page.getByTestId('template-button')).toHaveAttribute('data-name', 'Evening');
    await page.getByTestId('template-button').click();
    await page.getByTestId('template-remove').click();
    await expect(page.getByTestId('template')).toHaveCount(0);
  });

  test('cancel puts everything back, and a light chart keeps its texts readable', async ({ page }) => {
    const pane = page.getByTestId('chart-pane');
    await openSettings(page);
    await section(page, 'canvas');
    await pickColor(page, 'setting-background', '#ffffff');
    await expect(pane).toHaveAttribute('data-light', '');
    const ink = () => page.getByTestId('chart-legend').first().evaluate((el) => getComputedStyle(el).getPropertyValue('--color-ink').trim());
    expect(await ink()).toBe('#1a1a1a');
    await section(page, 'alerts');
    await page.getByTestId('setting-keepAlerts').click();
    await page.getByTestId('setting-alertVolume').fill('0.2');
    await page.screenshot({ path: `${SCREENSHOT_DIR}/chart-settings-light.png` });
    await page.getByTestId('settings-cancel').click();
    await expect(pane).not.toHaveAttribute('data-light', '');
    await openSettings(page);
    await section(page, 'alerts');
    await expect(page.getByTestId('setting-keepAlerts')).toHaveAttribute('aria-checked', 'false');
    await expect(page.getByTestId('setting-alertVolume')).toHaveValue('0.5');
  });

  test('messages of alerts stay until they are closed', async ({ page }) => {
    await openSettings(page);
    await section(page, 'alerts');
    await page.getByTestId('setting-keepAlerts').click();
    await page.getByTestId('settings-done').click();
    // Two alerts above the market, then bars that climb through both.
    const last = rows.at(-1) as (typeof rows)[number];
    await openPanel(page, 'alerts');
    for (const by of [200, 400]) {
      await page.getByTestId('alert-button').click();
      await page.getByTestId('price-alert-price').fill(String(Math.round(last.close + by)));
      await page.getByTestId('price-alert-save').click();
      await expect(page.getByTestId('price-alert-dialog')).toHaveCount(0);
    }
    const more = Array.from({ length: 3 }, (_, i) => ({ ...last, ts_open: last.ts_open + (i + 1) * STEP, open: last.close + i * 300, close: last.close + (i + 1) * 300, high: last.close + (i + 1) * 300 + 5, low: last.close + i * 300 - 5 }));
    await page.getByTestId('file-input').setInputFiles({ name: 'more.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify([...rows, ...more])) });
    const kept = page.getByTestId('kept-toast');
    await expect(kept).toHaveCount(2);
    await page.screenshot({ path: `${SCREENSHOT_DIR}/alert-messages-stay.png` });
    // Longer than a passing message is shown.
    await page.waitForTimeout(6500);
    await expect(kept).toHaveCount(2);
    await kept.first().getByTestId('toast-close').click();
    await expect(kept).toHaveCount(1);
    await kept.first().getByTestId('toast-close').click();
    await expect(kept).toHaveCount(0);
  });
});

test.describe('on a phone', () => {
  test.use(PHONE);

  test('every page of the settings fits the screen', async ({ page }) => {
    await page.goto('/');
    await page.locator('[data-testid=empty-state] input[type=file]').setInputFiles({ name: 'bars.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(rows)) });
    await expect(page.getByTestId('chart-pane')).toHaveAttribute('data-bars', String(rows.length));
    await page.getByTestId('phone-more').tap();
    await page.getByTestId('tool-settings').tap();
    const dialog = page.getByTestId('chart-settings');
    await expect(dialog).toBeVisible();
    const width = page.viewportSize()?.width ?? 0;
    for (const id of ['bars', 'legend', 'scales', 'time', 'canvas', 'trading', 'alerts']) {
      await page.getByTestId(`settings-section-${id}`).tap();
      await page.screenshot({ path: `${SCREENSHOT_DIR}/phone-chart-settings-${id}.png` });
      // Nothing sticks out at the side: neither the page nor a control in it.
      const right = await dialog.evaluate((el) => Math.max(...[...el.querySelectorAll('[data-testid^=setting-], input, select')].map((c) => c.getBoundingClientRect().right)));
      expect(right).toBeLessThanOrEqual(width);
    }
    await page.getByTestId('settings-section-time').tap();
    await page.getByTestId('setting-dayBreaks').tap();
    await expect(page.getByTestId('chart-pane')).toHaveAttribute('data-day-breaks', '3');
    await page.getByTestId('template-button').tap();
    await page.getByTestId('template-save').tap();
    await page.getByTestId('template-name').fill('Phone');
    await page.getByTestId('template-name-save').tap();
    await expect(page.getByTestId('template-button')).toHaveAttribute('data-name', 'Phone');
  });
});
