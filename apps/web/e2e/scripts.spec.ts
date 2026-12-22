/**
 * The user's own indicators, from an empty editor to a chart that draws them: writing with
 * suggestions and marked mistakes, adding and updating, settings and alerts, files, drafts after
 * a reload, and what a script draws besides lines.
 */

import { readFileSync } from 'node:fs';

import { expect, test, type Page } from '@playwright/test';

import { walk } from './fixtures.ts';
import { openIndicators, openPanel, pickTimeframe } from './shell.ts';

const SCREENSHOT_DIR = process.env.QT_SCREENSHOT_DIR ?? 'e2e/screenshots';
const MINUTES = 60_000;
/** The lake opens beside the chart, and first after a reload; DuckDB-WASM takes seconds on a busy machine. */
const LAKE_OPEN_TIMEOUT = 30_000;
const btc = (count: number) => walk({ symbol: 'BTCUSDT', venue: 'binance', timeframe: '5m', stepMs: 5 * MINUTES, count, price: 68_000, vol: 0.0015, drift: 0.0002, seed: 7, start: Date.UTC(2026, 10, 2) });

async function load(page: Page, count = 1500) {
  const name = `btc-${count}.json`;
  await page.getByTestId('file-input').setInputFiles({ name, mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(btc(count))) });
  await expect(page.getByTestId('status')).toHaveText(new RegExp(name.replace('.', '\\.')));
}

const code = (page: Page) => page.getByTestId('script-editor').locator('.cm-content');
/** Puts `text` in place of all the code. */
async function write(page: Page, text: string) {
  await code(page).click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText(text);
}

/** Opens `text` as a file, a script of its own, and draws it. */
async function draw(page: Page, name: string, text: string) {
  await openPanel(page, 'scripts');
  await page.getByTestId('script-file').setInputFiles({ name: `${name}.pine`, mimeType: 'text/plain', buffer: Buffer.from(text) });
  await expect(page.getByTestId('script-picker')).toHaveText(name);
  await page.getByTestId('script-apply').click();
  await expect(page.getByTestId('script-run')).toBeVisible();
}

/** How many pixels of the chart have exactly the colour `[r, g, b]`. */
const pixels = (page: Page, rgb: readonly [number, number, number]) =>
  page.getByTestId('chart-surface').first().evaluate((root: HTMLElement, [r, g, b]) => {
    let found = 0;
    for (const canvas of root.querySelectorAll('canvas')) {
      const { data } = canvas.getContext('2d')?.getImageData(0, 0, canvas.width, canvas.height) ?? { data: [] };
      for (let i = 0; i < data.length; i += 4) if (data[i] === r && data[i + 1] === g && data[i + 2] === b && data[i + 3] === 255) found += 1;
    }
    return found;
  }, rgb);

const legend = (page: Page) => page.getByTestId('legend-indicator');

test.setTimeout(60_000);
test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 950 });
  await page.goto('/');
  await load(page);
});

test('an indicator is written with help, drawn, changed and drawn again', async ({ page }) => {
  await openPanel(page, 'scripts');
  await page.getByTestId('script-new').click();
  await expect(page.getByTestId('script-picker')).toHaveText('My indicator');
  await expect(page.getByTestId('script-problems')).toHaveText('No mistakes');

  // Suggestions come while typing, and keep to the namespace that was named.
  await write(page, '//@version=6\nindicator("Two averages", overlay = true)\nfast = ');
  await page.keyboard.type('ta.em');
  const list = page.locator('.cm-tooltip-autocomplete');
  await expect(list).toContainText('ta.ema');
  await expect(list).not.toContainText('table');
  await page.waitForTimeout(100);
  await page.keyboard.press('Enter');
  // The call is written with its brackets, and what it takes is shown while they are filled.
  await expect(code(page)).toContainText('fast = ta.ema()');
  await expect(page.locator('.cm-call')).toContainText('source');
  await page.keyboard.type('close, 9');

  // A mistake is marked, said in words, and stops the code from reaching the chart.
  await page.keyboard.press('End');
  await page.keyboard.insertText('\nslow = ta.ema(close, 30)\nplot(fastt, "Fast", #ff00ff, 4)\nplot(slow, "Slow", color.orange, 2)');
  await expect(page.getByTestId('script-problems')).toHaveAttribute('data-mistakes', '1');
  await expect(page.getByTestId('script-problems')).toContainText('Line 5');
  await expect(page.locator('.cm-lintRange-error')).toHaveText('fastt');
  await expect(page.getByTestId('script-apply')).toHaveAttribute('aria-disabled', 'true');
  await page.getByTestId('script-problems').click();
  await page.getByTestId('script-problem').click();
  await page.keyboard.press('ControlOrMeta+ArrowRight');
  await page.keyboard.press('Backspace');
  await expect(page.getByTestId('script-problems')).toHaveText('No mistakes');

  // Ctrl+S saves and draws it.
  expect(await pixels(page, [255, 0, 255])).toBe(0);
  await page.keyboard.press('ControlOrMeta+s');
  await expect(page.getByTestId('script-state')).toHaveText('Saved');
  await expect(page.getByTestId('script-run')).toHaveAttribute('data-bars', '1500');
  await expect(legend(page)).toHaveText(/^Two averages\s*66,\d{3}\.\d+\s*66,\d{3}\.\d+$/);
  await expect.poll(() => pixels(page, [255, 0, 255])).toBeGreaterThan(500);

  // A change is drawn again under the same indicator.
  await write(page, '//@version=6\nindicator("One average", "One", overlay = true)\nplot(ta.sma(close, 20), "Average", #00ffff, 4)\nlog.info("Run")');
  await expect(page.getByTestId('script-state')).toHaveText('Edited');
  await page.getByTestId('script-apply').click();
  await expect(legend(page)).toHaveText(/^One\s*66,\d{3}\.\d+$/);
  await expect(page.getByTestId('script-picker')).toHaveText('One average');
  await expect.poll(() => pixels(page, [0, 255, 255])).toBeGreaterThan(500);
  expect(await pixels(page, [255, 0, 255])).toBe(0);
  await page.getByTestId('script-messages').click();
  await expect(page.getByTestId('script-message').first()).toContainText('Run');
});

test('the examples run, and the editor finds them again', async ({ page }) => {
  await openPanel(page, 'scripts');
  const samples = await page.getByTestId('script-sample').evaluateAll((rows: HTMLElement[]) => rows.map((r) => r.dataset.sample ?? ''));
  expect(samples).toHaveLength(5);
  for (const id of samples) {
    await page.locator(`[data-testid="script-sample"][data-sample="${id}"]`).click();
    await expect(page.getByTestId('script-problems')).toHaveText('No mistakes');
    await page.getByTestId('script-apply').click();
    await expect(page.getByTestId('script-run')).toHaveAttribute('data-bars', '1500');
    await page.screenshot({ path: `${SCREENSHOT_DIR}/script-${id}.png` });
    await page.getByTestId('script-picker').click();
    await page.getByTestId('script-menu-all').click();
  }
  await expect(page.getByTestId('script-row')).toHaveCount(5);
  await expect(legend(page)).toHaveCount(5);
  // A second one of the same example is told apart by its name.
  await page.locator('[data-testid="script-sample"][data-sample="bands"]').click();
  await expect(page.getByTestId('script-picker')).toHaveText('Volatility bands 2');

  // The code button of an indicator opens it.
  await legend(page).filter({ hasText: 'Ribbon' }).hover();
  await legend(page).filter({ hasText: 'Ribbon' }).getByTestId('legend-indicator-source').click();
  await expect(page.getByTestId('script-picker')).toHaveText('Trend ribbon');

  // Among all indicators, they have a place of their own.
  await openIndicators(page);
  await page.getByTestId('indicator-category-script').click();
  await expect(page.getByTestId('indicator-option')).toHaveCount(6);
  await page.getByTestId('indicator-option').filter({ hasText: 'Volatility bands 2' }).click();
  await page.keyboard.press('Escape');
  await expect(legend(page)).toHaveCount(6);
});

const SETTINGS = `//@version=6
indicator("With settings", "Set", overlay = true)
length = input.int(20, "Length", minval = 1, maxval = 200)
source = input.source(close, "Source")
kind = input.string("EMA", "Kind", options = ["EMA", "SMA"], group = "Look")
show = input.bool(true, "Show the line", group = "Look")
average = kind == "EMA" ? ta.ema(source, length) : ta.sma(source, length)
plot(show ? average : na, "Average", #ff00ff, 4)
alertcondition(true, "Every bar", "{{ticker}} closed at {{close}}")
if barstate.islast
    label.new(bar_index - 30, high[30], "Look here", color = #00ff00, textcolor = color.black, tooltip = "A longer story")
`;

test('its inputs, look and alerts are set in its settings', async ({ page }) => {
  await draw(page, 'With settings', SETTINGS);
  await page.getByTestId('panel-close').click();
  const row = legend(page);
  await expect(row).toContainText('Set 20 EMA');
  const value = async () => (await row.innerText()).split(/\s+/).at(-1);
  const ema = await value();

  const settings = page.getByTestId('indicator-settings');
  const input = (label: string) => settings.getByLabel(label, { exact: true });
  await row.hover();
  await page.getByTestId('legend-indicator-settings').click();
  await input('Length').fill('50');
  await input('Kind').selectOption('SMA');
  await expect(row).toContainText('Set 50 SMA');
  await expect.poll(value).not.toBe(ema);
  // What is out of range is not taken.
  await input('Length').fill('900');
  await input('Length').press('Tab');
  await expect(input('Length')).toHaveValue('50');

  await page.getByTestId('settings-tab-style').click();
  await settings.locator('[data-testid="output-style"][data-output="Average"]').getByTestId('output-color').click();
  await page.getByTestId('color-hex').fill('#ffff00');
  await page.getByTestId('color-hex').press('Enter');
  await page.keyboard.press('Escape');
  await expect.poll(() => pixels(page, [255, 255, 0])).toBeGreaterThan(300);

  await page.getByTestId('settings-tab-alerts').click();
  await settings.getByTestId('script-alert').selectOption('close');
  await page.screenshot({ path: `${SCREENSHOT_DIR}/script-settings.png` });
  await page.getByTestId('settings-done').click();
  await expect(settings).toHaveCount(0);

  // Switching it on is silent; the next bar rings.
  await expect(page.getByTestId('script-toast')).toHaveCount(0);
  await load(page, 1501);
  const close = btc(1501).at(-1)?.close;
  await expect(page.getByTestId('script-toast')).toHaveText(`BTCUSDT 5m: BTCUSDT closed at ${close}`);
  await page.getByTestId('script-toast').click();
  await expect(page.getByTestId('script-toast')).toHaveCount(0);

  // Undo takes back the last setting, not the indicator.
  await page.keyboard.press('ControlOrMeta+z');
  await expect(row).toHaveCount(1);
});

test('a script draws behind the candles, in panes of its own and in corners', async ({ page }) => {
  // The box covers every candle on screen: behind them, both colours are seen.
  await draw(page, 'Drawings', '//@version=6\nindicator("Drawings", overlay = true)\nif barstate.islast\n    box.new(bar_index - 400, high * 1.2, bar_index + 50, low * 0.8, bgcolor = #112233, border_color = na)\nbarcolor(#ff00ff)');
  await expect.poll(() => pixels(page, [0x11, 0x22, 0x33])).toBeGreaterThan(50_000);
  expect(await pixels(page, [255, 0, 255])).toBeGreaterThan(500);
  await write(page, (await code(page).innerText()).replace('overlay = true', 'overlay = true, behind_chart = false'));
  await page.keyboard.press('ControlOrMeta+s');
  // In front of them, it hides them.
  await expect(page.getByTestId('script-state')).toHaveText('Saved');
  await expect.poll(async () => (await pixels(page, [0x11, 0x22, 0x33])) > 0).toBe(true);

  await draw(page, 'Own pane', '//@version=6\nindicator("Own pane")\nplot(ta.rsi(close, 14), "RSI", #00ff00, 3)\nplot(ta.sma(close, 20), "On the price", #0000ff, 3, force_overlay = true)\nif barstate.islast\n    table.cell(table.new(position.bottom_right, 1, 1, bgcolor = #abcdef), 0, 0, "Corner", text_color = color.black)');
  await expect.poll(() => pixels(page, [0, 255, 0])).toBeGreaterThan(200);
  expect(await pixels(page, [0, 0, 255])).toBeGreaterThan(200);
  expect(await pixels(page, [0xab, 0xcd, 0xef])).toBeGreaterThan(300);

  // Every script follows the chart to another timeframe.
  await pickTimeframe(page, '1h');
  await expect(page.getByTestId('script-run')).toHaveAttribute('data-bars', '125');
});

test('scripts and drafts are there after a reload, as files, copied and gone when deleted', async ({ page }) => {
  await draw(page, 'Kept', '//@version=6\nindicator("Kept", overlay = true)\nplot(close, "Close")');
  await write(page, '//@version=6\nindicator("Kept", overlay = true)\nplot(open, "Open")');
  await expect(page.getByTestId('script-state')).toHaveText('Edited');
  await expect(page.getByTestId('lake-activity')).toHaveText(/^Saved \d+ bars/, { timeout: LAKE_OPEN_TIMEOUT });
  await page.reload();
  // The chart runs what was saved, the editor has what was typed.
  await expect(legend(page)).toContainText('Kept', { timeout: LAKE_OPEN_TIMEOUT });
  await expect(page.getByTestId('script-state')).toHaveText('Edited');
  await expect(code(page)).toContainText('plot(open, "Open")');
  const last = btc(1500).at(-1);
  await expect(legend(page)).toContainText(last?.close.toLocaleString('en-US') ?? '');

  await page.getByTestId('script-more').click();
  const saved = page.waitForEvent('download');
  await page.getByTestId('script-download').click();
  const file = await saved;
  expect(file.suggestedFilename()).toBe('Kept.pine');
  expect(readFileSync(await file.path(), 'utf8')).toContain('plot(open, "Open")');

  await page.getByTestId('script-more').click();
  await page.getByTestId('script-copy').click();
  await expect(page.getByTestId('script-picker')).toHaveText('Kept 2');
  await page.getByTestId('script-picker').click();
  await page.getByTestId('script-menu-script').click();
  await page.getByTestId('script-more').click();
  await page.getByTestId('script-revert').click();
  await expect(page.getByTestId('script-state')).toHaveText('Saved');
  await expect(code(page)).toContainText('plot(close, "Close")');

  // Deleting asks first, and takes it off the chart.
  await page.getByTestId('script-more').click();
  await page.getByTestId('script-delete').click();
  await page.getByTestId('script-delete-confirm').click();
  await expect(legend(page)).toHaveCount(0);
  await expect(page.getByTestId('script-row')).toHaveCount(1);
  await expect(page.getByTestId('script-row')).toContainText('Kept 2');
});

test('a script that cannot go on says where, and one that never ends is stopped', async ({ page }) => {
  await draw(page, 'Stops', '//@version=6\nindicator("Stops", overlay = true)\nplot(close)\nif bar_index == 700\n    runtime.error("Seven hundred is enough")');
  await expect(page.getByTestId('script-problems')).toContainText('Line 5: Seven hundred is enough');
  await draw(page, 'Endless', '//@version=6\nindicator("Endless", overlay = true)\nx = 0\nwhile true\n    x += 1\nplot(x)');
  await expect(page.getByTestId('script-problems')).toContainText(/Line \d+: .*takes too long/);
  // The page never waited for it.
  await expect(page.getByTestId('chart-pane').first()).toBeVisible();
});
