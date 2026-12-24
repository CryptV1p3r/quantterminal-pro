/**
 * Helpers for the workstation shell: the controls that moved into menus, dialogs and rails
 * (indicator dialog, symbol search, interval and layout menus, the Data menu, grouped drawing
 * tools). Specs call these instead of reaching for the menus themselves.
 */

import { expect, type Page } from '@playwright/test';

/** Drawing rail groups whose other tools sit in a flyout. */
const GROUPS = {
  lines: ['trendline', 'ray', 'extended', 'info_line', 'arrow', 'hline', 'hray', 'vline', 'crossline', 'channel', 'regression', 'pitchfork'],
  fib: ['fib', 'fib_ext', 'fib_fan', 'fib_time', 'gann_fan', 'cyclic'],
  patterns: ['xabcd', 'abcd', 'head_shoulders', 'elliott_impulse', 'elliott_abc'],
  position: ['long_position', 'short_position', 'avwap', 'vp_fixed'],
  brush: ['brush', 'highlighter', 'rectangle', 'ellipse', 'triangle', 'path', 'arrow_up', 'arrow_down'],
  text: ['note', 'callout', 'price_label', 'flag'],
  measure: ['price_range', 'date_range', 'date_price_range', 'ruler'],
};
const GROUPED: Record<string, string> = Object.fromEntries(Object.entries(GROUPS).flatMap(([group, tools]) => tools.map((tool) => [tool, group])));

/** Picks a drawing tool on the left rail (opening its group's flyout when it has one). */
export async function pickTool(page: Page, tool: string): Promise<void> {
  const group = GROUPED[tool];
  if (group === undefined) {
    await page.getByTestId(`tool-${tool}`).click();
    return;
  }
  const rail = page.getByTestId(`rail-${group}`);
  if ((await rail.getAttribute('data-tool')) === tool) {
    await rail.click();
    return;
  }
  await page.getByTestId(`rail-${group}-menu`).click();
  await page.getByRole('menuitem').and(page.getByTestId(`tool-${tool}`)).click();
}

/** Whether the rail shows `tool` as the one in use. */
export async function expectTool(page: Page, tool: string | null): Promise<void> {
  if (tool === null) {
    await expect(page.getByTestId('tool-cursor')).toHaveAttribute('aria-pressed', 'true');
    return;
  }
  const group = GROUPED[tool];
  const button = group === undefined ? page.getByTestId(`tool-${tool}`) : page.getByTestId(`rail-${group}`);
  if (group !== undefined) await expect(button).toHaveAttribute('data-tool', tool);
  await expect(button).toHaveAttribute('aria-pressed', 'true');
}

/** Removes every drawing (the rail's remove menu). */
export async function clearDrawings(page: Page): Promise<void> {
  await page.getByTestId('rail-remove').click();
  await page.getByTestId('clear-drawings').click();
}

/** Opens the indicator dialog of the active chart. */
export async function openIndicators(page: Page): Promise<void> {
  await expect(page.getByTestId('indicators-button')).toBeEnabled();
  await page.getByTestId('indicators-button').click();
  await expect(page.getByTestId('indicator-dialog')).toBeVisible();
}

async function closeDialog(page: Page): Promise<void> {
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('indicator-dialog')).toHaveCount(0);
}

/** Adds indicators to the active chart. */
export async function addIndicators(page: Page, ...ids: string[]): Promise<void> {
  await openIndicators(page);
  for (const id of ids) await page.locator(`[data-testid="indicator-option"][data-indicator="${id}"]`).click();
  await closeDialog(page);
}

/** Shows exactly `ids` on the active chart (none for an empty list). */
export async function setIndicators(page: Page, ...ids: string[]): Promise<void> {
  await openIndicators(page);
  const clear = page.getByTestId('indicators-clear');
  if (await clear.isEnabled()) await clear.click();
  for (const id of ids) await page.locator(`[data-testid="indicator-option"][data-indicator="${id}"]`).click();
  await closeDialog(page);
}

/** Charts `instrument` (`ESZ6@cme`) in the active pane through the symbol search. A page in front of the chart is left through a symbol's tab. */
export async function pickSymbol(page: Page, instrument: string): Promise<void> {
  if (!(await page.getByTestId('symbol-search').isVisible())) await page.getByTestId('symbol-tab').first().click();
  await page.getByTestId('symbol-search').click();
  const dialog = page.getByTestId('symbol-search-dialog');
  await expect(dialog).toBeVisible();
  await dialog.locator(`[data-testid="symbol-option"][data-instrument="${instrument}"]`).first().click();
  await expect(dialog).toHaveCount(0);
}

/** The active chart's instrument, as the symbol search pill shows it. */
export function activeSymbol(page: Page) {
  return page.getByTestId('symbol-search');
}

/** Picks an interval for the active chart. */
export async function pickTimeframe(page: Page, timeframe: string): Promise<void> {
  await page.getByTestId('timeframe-button').click();
  await page.getByTestId(`timeframe-option-${timeframe}`).click();
  await expect(page.getByTestId('timeframe-button')).toHaveAttribute('data-timeframe', timeframe);
}

/** Picks a chart layout (`1`, `2v`, `4`, …). */
export async function pickLayout(page: Page, id: string): Promise<void> {
  await page.getByTestId('layout-button').click();
  await page.getByTestId(`layout-option-${id}`).click();
  await expect(page.getByTestId('layout-button')).toHaveAttribute('data-layout', id);
}

/** Opens the `⋯` Data menu (imports, exports, sync, status). */
export async function openDataMenu(page: Page): Promise<void> {
  const panel = page.getByTestId('data-panel');
  if (!(await panel.isVisible())) await page.getByTestId('data-menu').click();
  await expect(panel).toBeVisible();
}

export async function closeDataMenu(page: Page): Promise<void> {
  if (await page.getByTestId('data-panel').isVisible()) await page.keyboard.press('Escape');
  await expect(page.getByTestId('data-panel')).toBeHidden();
}

/** Turns a pane sync on or off (`crosshair`, `symbol`, `timeframe`, `dateRange`, `drawings`). */
export async function setSync(page: Page, key: string, on: boolean): Promise<void> {
  await openDataMenu(page);
  const toggle = page.getByTestId(`sync-${key}`);
  if ((await toggle.getAttribute('aria-pressed')) !== String(on)) await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', String(on));
  await closeDataMenu(page);
}

/**
 * Opens a right-hand module panel (`workspace`, `sessions`, `orderflow`, …). The open panel is
 * remembered across reloads and its rail button toggles it, so this clicks only when it is shut.
 */
export async function openPanel(page: Page, id: string): Promise<void> {
  const button = page.getByTestId(`panel-${id}`);
  if ((await button.getAttribute('aria-pressed')) !== 'true') await button.click();
  await expect(button).toHaveAttribute('aria-pressed', 'true');
}

/** Opens a tool (`heatmap`, `risk`, …) as a page of its own, from the new tab page. */
export async function openPage(page: Page, id: string): Promise<void> {
  await page.getByTestId('new-tab').click();
  await page.locator(`[data-testid="tool-card"][data-tool="${id}"]`).click();
  await expect(page.locator(`[data-testid="page-tab"][data-page="${id}"]`)).toHaveAttribute('aria-selected', 'true');
}

/** Drags the open module panel's left edge by `dx` pixels (negative widens it). */
export async function resizePanel(page: Page, dx: number): Promise<void> {
  const box = await page.getByTestId('panel-resize').boundingBox();
  if (box === null) throw new Error('no panel resize handle');
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx / 2, y, { steps: 4 });
  await page.mouse.move(x + dx, y, { steps: 4 });
  await page.mouse.up();
}

/**
 * Signs in to the OMS from the top bar's OMS menu, the workstation's one sign-in: every
 * server-backed panel (paper ticket, alerts, risk, rooms, ledger, marketplace, workspace) uses it.
 */
export async function signInOms(page: Page, url: string, token: string): Promise<void> {
  const menu = page.getByTestId('oms-menu');
  await menu.click();
  await page.getByTestId('oms-url').fill(url);
  await page.getByTestId('oms-token').fill(token);
  await page.getByTestId('oms-sign-in').click();
  await expect(menu).toHaveAttribute('data-status', 'connected');
  await expect(page.getByTestId('oms-panel')).toBeHidden();
}

/** Signs out from the same menu. */
export async function signOutOms(page: Page): Promise<void> {
  const menu = page.getByTestId('oms-menu');
  await menu.click();
  await page.getByTestId('oms-sign-out').click();
  await expect(menu).not.toHaveAttribute('data-status', 'connected');
  if (await page.getByTestId('oms-panel').isVisible()) await page.keyboard.press('Escape');
  await expect(page.getByTestId('oms-panel')).toBeHidden();
}

/**
 * Answers the OMS's sign-in requests (`/v1/me`, `/health`) for specs that mock the OMS with
 * `page.route` instead of starting one.
 */
export async function mockOmsSignIn(page: Page, url = 'http://127.0.0.1:8710', name = 'tester'): Promise<void> {
  const cors = { 'Access-Control-Allow-Origin': '*' };
  await page.route(`${url}/v1/me`, (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify({ user_id: 'u-test', name, admin: true, accounts: [] }) }),
  );
  await page.route(`${url}/health`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: cors,
      body: JSON.stringify({ status: 'ok', version: 'test', venues: ['paper'], simulated_venues: ['paper'], active_brackets: 0, journal_mode: 'wal' }),
    }),
  );
}
