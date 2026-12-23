import { expect, test, type Page } from '@playwright/test';

import { market, SCREENSHOT_DIR, swingDaily } from './fixtures.ts';
import { activeSymbol, openPage, pickLayout, pickSymbol } from './shell.ts';

/** Opens `rows` and waits until the lake has them, so that they are there after a reload. */
async function save(page: Page, rows: unknown[]) {
  await page.getByTestId('file-input').setInputFiles({ name: 'bars.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(rows)) });
  await expect(page.getByTestId('lake-activity')).toHaveText(`Saved ${rows.length} bars from bars.json`, { timeout: 60_000 });
}

test('the new tab page opens layouts, symbols and tools in its own tab', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto('/');
  await save(page, market());
  await pickSymbol(page, 'ETHUSDT@binance');
  await pickLayout(page, '2v');

  const home = page.getByTestId('new-tab-page');
  const cards = page.getByTestId('layout-card');
  await page.getByTestId('new-tab').click();
  await expect(home).toBeVisible();
  await expect(cards).toHaveCount(0);
  await expect(page.getByTestId('tool-card')).toHaveCount(16);

  // A new layout starts with one chart; the two charts that were open are kept under a name.
  await page.getByTestId('home-new-layout').click();
  await page.getByTestId('layout-name').fill('Scalping');
  await page.getByTestId('layout-name-save').click();
  await expect(home).toHaveCount(0);
  await expect(page.getByTestId('layout-button')).toHaveAttribute('data-layout', '1');
  await expect(activeSymbol(page)).toHaveAttribute('data-instrument', 'ETHUSDT@binance');
  await page.getByTestId('new-tab').click();
  await expect(cards).toHaveCount(2);
  await expect(page.locator('[data-testid="layout-card"][data-name="Scalping"]')).toHaveAttribute('data-open', 'true');

  // Starred layouts come first and stay so after a reload.
  const kept = page.locator('[data-testid="layout-card"][data-name="Unnamed charts"]');
  await kept.getByTestId('layout-card-star').click();
  await expect(cards.first()).toHaveAttribute('data-name', 'Unnamed charts');
  await kept.getByTestId('layout-card-menu').click();
  await page.getByTestId('layout-card-rename').click();
  await page.getByTestId('layout-name').fill('Two charts');
  await page.getByTestId('layout-name-save').click();
  await expect(cards.first()).toHaveAttribute('data-name', 'Two charts');
  await page.reload();
  await expect(home).toBeVisible();
  await expect(cards.first()).toHaveAttribute('data-name', 'Two charts');
  await page.screenshot({ path: `${SCREENSHOT_DIR}/new-tab.png` });

  // Opening one puts its charts back.
  await page.getByRole('button', { name: 'Open Two charts' }).click();
  await expect(page.getByTestId('layout-button')).toHaveAttribute('data-layout', '2v');
  await expect(home).toHaveCount(0);

  // Search finds layouts, tools and symbols; a tool opens as a page in the tab's place.
  await page.getByTestId('new-tab').click();
  const search = page.getByTestId('home-search');
  await search.fill('scalp');
  await expect(cards).toHaveCount(1);
  await search.fill('stress');
  await expect(page.getByTestId('tool-card')).toHaveCount(1);
  await expect(page.getByTestId('tool-card')).toHaveAttribute('data-tool', 'risk');
  await search.press('Enter');
  await expect(page.locator('[data-testid="page-tab"][data-page="risk"]')).toHaveCount(1);
  await expect(page.locator('[data-testid="page-tab"][data-page="home"]')).toHaveCount(0);
  await page.getByTestId('new-tab').click();
  await search.fill('SOLUSDT');
  await search.press('Enter');
  await expect(page.getByTestId('symbol-search-dialog')).toBeVisible();
  await page.locator('[data-testid="symbol-option"][data-instrument="SOLUSDT@binance"]').first().click();
  await expect(activeSymbol(page)).toHaveAttribute('data-instrument', 'SOLUSDT@binance');
  await expect(home).toHaveCount(0);

  // A layout can be deleted from its card.
  await page.getByTestId('new-tab').click();
  await page.locator('[data-testid="layout-card"][data-name="Scalping"]').getByTestId('layout-card-menu').click();
  await page.getByTestId('layout-card-remove').click();
  await expect(cards).toHaveCount(1);
});

test('pages and symbols share the tab strip, and a page can go back beside the chart', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto('/');
  await save(page, swingDaily());
  await openPage(page, 'seasonals');
  await expect(page.getByTestId('seasonals-matrix')).toBeVisible();
  const tab = page.locator('[data-testid="page-tab"][data-page="seasonals"]');
  await expect(tab).toHaveAttribute('aria-selected', 'true');
  // Chart shortcuts stay off while a page is shown: Delete removes nothing, digits open no interval box.
  await page.keyboard.press('5');
  await expect(page.getByTestId('interval-dialog')).toHaveCount(0);

  await page.getByTestId('symbol-tab').filter({ hasText: 'SWING' }).click();
  await expect(page.getByTestId('seasonals-matrix')).toHaveCount(0);
  await tab.click();
  await page.getByTestId('page-to-panel').click();
  await expect(tab).toHaveCount(0);
  await expect(page.getByTestId('panel-seasonals')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('seasonals-matrix')).toBeVisible();
  await expect(activeSymbol(page)).toHaveAttribute('data-instrument', 'SWING@sim');
});
