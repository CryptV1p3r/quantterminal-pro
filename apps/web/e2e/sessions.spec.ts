import { expect, test } from '@playwright/test';

import { SCREENSHOT_DIR, walk } from './fixtures.ts';
import { openPanel } from './shell.ts';

const MON = Date.UTC(2026, 0, 5);

/** Five days of 5-minute BTC bars from Monday 00:00 UTC. */
const fiveMinute = () => walk({ symbol: 'BTCUSDT', venue: 'binance', timeframe: '5m', stepMs: 300_000, start: MON, count: 5 * 288, price: 97_000, seed: 11, vol: 0.0015, cycle: 96 });

test('custom sessions shade the chart and anchor VWAP bands, the initial balance, profiles and alerts', async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1600, height: 1100 });
  await page.goto('/');
  await page.getByTestId('file-input').setInputFiles({ name: 'btc-5m.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(fiveMinute())) });
  await expect(page.getByTestId('status')).toContainText('1440 bars · BTCUSDT@binance 5m');
  await page.getByTestId('panel-sessions').click();
  const pane = page.getByTestId('chart-pane');

  // Built-in templates: London (Europe/London) and the Asian range shade the chart.
  await page.getByTestId('session-shade-london').check();
  await expect(pane).toHaveAttribute('data-session-windows', '5');
  await page.getByTestId('session-shade-asian_range').check();
  // The Asian range opens Sunday to Thursday at 20:00 New York time (01:00 UTC in January), so
  // the week holds five of them.
  await expect(pane).toHaveAttribute('data-session-windows', '10');

  // An arbitrary UTC window: New York cash hours written in UTC.
  await page.getByTestId('session-name').fill('NY cash UTC');
  await page.getByTestId('session-start').fill('13:30');
  await page.getByTestId('session-end').fill('20:00');
  await page.getByTestId('session-add').click();
  await expect(page.locator('[data-testid="session-template"][data-id="custom_ny_cash_utc"]')).toBeVisible();
  await expect(pane).toHaveAttribute('data-session-windows', '15');

  // Session analytics: VWAP with ±1/2/3σ bands, the first hour's initial balance, a profile per session.
  await page.getByTestId('session-analytics').selectOption('custom_ny_cash_utc');
  await expect(pane).toHaveAttribute('data-overlay-lines', '7');
  await expect(pane).toHaveAttribute('data-ib-ranges', '5');
  await expect(pane).toHaveAttribute('data-session-profiles', '5');
  await expect(page.getByTestId('session-summary')).toContainText('NY cash UTC on BTCUSDT@binance 5m: 5 sessions');
  const lastVwap = Number((await page.getByTestId('session-last-vwap').textContent())?.replaceAll(',', ''));
  expect(lastVwap).toBeGreaterThan(90_000);
  await page.getByTestId('session-bands').fill('1, 2');
  await expect(pane).toHaveAttribute('data-overlay-lines', '5');
  await page.getByTestId('session-bands').fill('1, 2, 3');
  await expect(pane).toHaveAttribute('data-overlay-lines', '7');
  expect(Number(await page.getByTestId('session-history-count').textContent())).toBeGreaterThan(0);
  await page.screenshot({ path: `${SCREENSHOT_DIR}/sessions-vwap.png` });

  // Alerts fire as data advances: replay up to just before Monday's 13:30 UTC open, then step in.
  await page.getByTestId('session-alert-session_open').check();
  await page.getByTestId('panel-replay').click();
  await page.getByTestId('replay-start-bar').fill('160');
  await page.getByTestId('replay-start').click();
  await expect(pane).toHaveAttribute('data-bars', '160');
  for (let i = 0; i < 3; i += 1) await page.getByTestId('replay-forward').click();
  await expect(pane).toHaveAttribute('data-bars', '163');
  const toast = page.getByTestId('alert-toast');
  await expect(toast).toContainText('NY cash UTC: Session open');
  await toast.click();
  await expect(page.getByTestId('sessions-panel')).toBeVisible();
  await expect(page.getByTestId('session-fired').first()).toContainText('2026-01-05 13:30 NY cash UTC: Session open');

  // The setup is kept across reloads.
  await page.reload();
  await openPanel(page, 'sessions');
  await expect(page.getByTestId('session-shade-london')).toBeChecked();
  await expect(page.getByTestId('session-analytics')).toHaveValue('custom_ny_cash_utc');
});
