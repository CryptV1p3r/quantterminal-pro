/** The interval menu of the toolbar: the grid, finding and adding an interval, stars for the toolbar, the keyboard, and months built from days. */

import { expect, test, type Page } from '@playwright/test';

import { SCREENSHOT_DIR, walk } from './fixtures.ts';
import { pickTimeframe } from './shell.ts';

const load = async (page: Page, rows: unknown[]) => {
  await page.goto('/');
  await page.getByTestId('file-input').setInputFiles({ name: 'bars.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(rows)) });
  await expect(page.getByTestId('chart-pane')).toHaveAttribute('data-bars', String(rows.length));
};
const option = (page: Page, tf: string) => page.getByTestId(`timeframe-option-${tf}`);
const button = (page: Page) => page.getByTestId('timeframe-button');

test('an interval is found, added, starred and removed in the menu', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await load(page, walk({ symbol: 'BTCUSDT', venue: 'binance', timeframe: '1m', stepMs: 60_000, count: 3000, price: 68_000, vol: 0.001, seed: 3 }));
  const menu = page.getByTestId('interval-menu');
  const search = page.getByTestId('interval-search');

  await button(page).click();
  await expect(search).toBeFocused();
  await expect(menu.getByRole('heading', { level: 3 })).toHaveText(['Minutes', 'Hours', 'Days']);
  await expect(option(page, '1m')).toHaveAttribute('aria-pressed', 'true');
  await expect(option(page, '1d')).toHaveText('1D');
  // Bars from a file stand still: every dot is grey.
  await expect(menu.locator('[data-live=true]')).toHaveCount(0);
  await page.screenshot({ path: `${SCREENSHOT_DIR}/interval-menu.png` });

  // Typing leaves what fits; Enter takes it.
  await search.fill('45');
  await expect(menu.locator('[data-interval]')).toHaveText(['45m']);
  await search.press('Enter');
  await expect(menu).toHaveCount(0);
  await expect(button(page)).toHaveAttribute('data-timeframe', '45m');

  // One that is not in the list is added to it, in its place.
  await button(page).click();
  await search.fill('7m');
  await expect(page.getByTestId('interval-add')).toHaveText('Add 7 minutes');
  await search.press('Enter');
  await expect(button(page)).toHaveAttribute('data-timeframe', '7m');
  await button(page).click();
  await expect(menu.getByRole('region', { name: 'Minutes' }).locator('[data-interval]')).toHaveText(['1m', '2m', '3m', '5m', '7m', '10m', '15m', '30m', '45m']);
  await search.fill('20s');
  await expect(menu).toContainText('This chart has no bars to build 20 seconds from.');
  await search.fill('');

  // The star on a button keeps it on the toolbar; with the pencil the whole button does.
  await option(page, '7m').hover();
  await page.getByTestId('interval-star-7m').click();
  await expect(page.getByTestId('favorite-interval-7m')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('interval-edit').click();
  await option(page, '2h').click();
  await expect(page.getByTestId('favorite-interval-2h')).toBeVisible();
  await expect(button(page)).toHaveAttribute('data-timeframe', '7m');
  // Eight fit; the ninth has to wait until one goes.
  await expect(option(page, '3m')).toBeDisabled();
  await expect(menu).toContainText('The toolbar has room for 8.');
  await page.screenshot({ path: `${SCREENSHOT_DIR}/interval-menu-editing.png` });
  await option(page, '2h').click();
  await expect(page.getByTestId('favorite-interval-2h')).toHaveCount(0);
  await expect(option(page, '3m')).toBeEnabled();
  await page.getByTestId('interval-edit').click();
  await option(page, '5m').click();
  await expect(button(page)).toHaveAttribute('data-timeframe', '5m');
  await button(page).click();
  await option(page, '7m').hover();
  await page.getByTestId('interval-remove-7m').click();
  await expect(option(page, '7m')).toHaveCount(0);
  await expect(page.getByTestId('favorite-interval-7m')).toHaveCount(0);

  // The keyboard alone: down into the grid to the interval in use, a row further, and Enter.
  await search.press('ArrowDown');
  await expect(option(page, '5m')).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(option(page, '10m')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(option(page, '1h')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(button(page)).toHaveAttribute('data-timeframe', '1h');
  await button(page).click();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
});

test('months, quarters and years are built from days', async ({ page }) => {
  await load(page, walk({ symbol: 'SPY', venue: 'arca', assetClass: 'EQUITY', timeframe: '1d', stepMs: 86_400_000, count: 800, price: 400, seed: 5, start: Date.UTC(2024, 0, 1) }));
  // 800 days from January 2024 reach into March 2026.
  for (const [tf, count] of [['1M', 27], ['3M', 9], ['6M', 5], ['12M', 3]] as const) {
    await pickTimeframe(page, tf);
    await expect(page.getByTestId('chart-pane')).toHaveAttribute('data-bars', String(count));
  }
  await button(page).click();
  await expect(page.getByTestId('interval-menu').getByRole('heading', { level: 3 })).toHaveText(['Days']);
});
