import { expect, test, type Page } from '@playwright/test';

import { CALENDAR_NOW, CPI_TIME, installCalendar } from './calendar.ts';
import { SCREENSHOT_DIR, swingDaily } from './fixtures.ts';
import { openPage, pickLayout, setSync } from './shell.ts';

const event = (page: Page, id: string) => page.locator(`[data-testid="calendar-event"][data-id="${id}"]`);
const figure = (page: Page, id: string, which: 'actual' | 'forecast' | 'previous') => event(page, id).getByTestId(`calendar-${which}`);

const CALENDAR = `event_id,ts,country,name,importance,actual,forecast,previous,unit,source
cpi-2024-09,2024-10-10T12:30:00Z,US,CPI YoY,3,2.4,2.3,2.5,%,manual
nfp-2024-10,2024-11-01T12:30:00Z,US,Nonfarm payrolls (k),3,12,113,223,k,manual
fomc-2024-11,2024-11-07T19:00:00Z,US,FOMC rate decision,3,4.75,4.75,5.00,%,manual
ism-2024-11,2024-12-02T15:00:00Z,US,ISM manufacturing PMI,2,48.4,47.5,46.5,index,manual
ecb-2024-12,2024-12-12T14:15:00+01:00,EU,ECB deposit rate,3,3.00,3.00,3.25,%,manual
claims-2024-12,2024-12-19T13:30:00Z,US,Initial jobless claims (k),1,220,230,242,k,manual
cpi-2024-12,2025-01-15T13:30:00Z,US,CPI YoY,3,2.9,2.9,2.7,%,manual
boe-2025-02,2025-02-06T12:00:00Z,UK,BoE bank rate,3,4.50,4.50,4.75,%,manual
cpi-2026-12,2026-12-10T13:30:00Z,US,CPI YoY,3,,2.8,2.9,%,manual
`;

test('the calendar fills itself and shows a figure seconds after it is published', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const sources = await installCalendar(page);
  await page.goto('/');
  // Nothing is asked before somebody looks.
  await expect(page.getByTestId('calendar-import')).toHaveCount(0);
  expect(sources.asked).toEqual([]);
  await openPage(page, 'calendar');

  // The export's rows from Monday on, and what is published beside two of them: core prices of the year and the deposit rate.
  const list = page.getByTestId('calendar-list');
  await expect(list).toHaveAttribute('data-count', '28', { timeout: 30_000 });
  await expect(page.getByTestId('calendar-week').getByText('7–13 December 2026')).toBeVisible();
  await expect(page.getByTestId('calendar-status')).toHaveAttribute('data-running', 'false', { timeout: 30_000 });
  // Out since yesterday, since this morning, and not yet.
  await expect(figure(page, 'live:us-fed-rate:2026-12-09', 'actual')).toHaveText('Actual4.25%');
  await expect(figure(page, 'live:uk-gdp-monthly:2026-12-10', 'actual')).toHaveText('Actual0.3%');
  await expect(figure(page, 'live:eu-deposit-rate:2026-12-10', 'actual')).toHaveText('Actual2.50%');
  const cpi = 'live:us-cpi-mom:2026-12-10';
  await expect(figure(page, cpi, 'actual')).toHaveText('Actual—');
  await expect(figure(page, cpi, 'forecast')).toHaveText('Forecast0.2%');
  await expect(page.getByTestId('calendar-countdown')).toHaveText(/^Next in 8 min \d\d s$/);
  await page.screenshot({ path: `${SCREENSHOT_DIR}/economic-calendar.png` });

  // The release: the office is asked once it is due, and its figure stands beside the forecast.
  sources.asked.length = 0;
  await page.clock.fastForward(CPI_TIME - CALENDAR_NOW + 1_000);
  await expect(figure(page, cpi, 'actual')).toHaveText('Actual0.3%', { timeout: 15_000 });
  await expect(figure(page, 'live:us-cpi-yoy:2026-12-10', 'actual')).toHaveText(/^Actual3\.\d%$/);
  await expect(figure(page, 'live:us-unemployment-claims:2026-12-10', 'actual')).toHaveText('Actual—');
  expect(sources.asked).toContain('bls');
  expect(sources.asked.filter((id) => id.startsWith('dates-'))).toEqual([]);

  await event(page, cpi).click();
  const details = page.getByTestId('calendar-details');
  await expect(details).toContainText('0.1 points above the forecast of 0.2%.');
  await expect(details).toContainText('Figure for November 2026.');
  await expect(details.getByRole('link', { name: 'US Bureau of Labor Statistics' })).toHaveAttribute('href', 'https://www.bls.gov/');
  await expect(details.getByTestId('calendar-history')).toHaveAttribute('data-form', 'columns');
  await page.screenshot({ path: `${SCREENSHOT_DIR}/economic-calendar-release.png` });

  // The weeks ahead come from the offices.
  await page.getByTestId('calendar-later').click();
  await expect(page.getByTestId('calendar-empty')).toContainText('No events in this week');
  await page.getByRole('button', { name: 'Go to 4–10 January 2027' }).click();
  await expect(event(page, 'live:us-payrolls:2027-01-08')).toHaveAttribute('data-utc', '2027-01-08 13:30');
  await expect(event(page, 'live:eu-cpi-flash:2027-01-07')).toBeVisible();
  await page.getByTestId('calendar-date').fill('2027-01-13');
  await expect(event(page, 'live:us-cpi-mom:2027-01-13')).toBeVisible();
  await page.getByTestId('calendar-today').click();
  await expect(page.getByTestId('calendar-panel')).toHaveAttribute('data-week', '2026-12-07');
});

test('filters, time zone and what the page remembers', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const sources = await installCalendar(page);
  await page.goto('/');
  await openPage(page, 'calendar');
  const list = page.getByTestId('calendar-list');
  await expect(list).toHaveAttribute('data-count', '28', { timeout: 30_000 });

  await page.getByTestId('calendar-importance-3').click();
  await expect(list).toHaveAttribute('data-count', '15');
  await page.getByTestId('calendar-countries').click();
  await page.getByTestId('calendar-countries-EU').click();
  await page.getByTestId('calendar-countries-UK').click();
  await page.keyboard.press('Escape');
  await expect(list).toHaveAttribute('data-count', '4');
  await expect(page.getByTestId('calendar-countries')).toHaveText('Euro area +1');
  await page.getByTestId('calendar-categories').click();
  await page.getByTestId('calendar-categories-growth').click();
  await page.keyboard.press('Escape');
  await expect(list).toHaveAttribute('data-count', '1');
  await page.getByTestId('calendar-categories').click();
  await page.getByTestId('calendar-categories-housing').or(page.getByTestId('calendar-categories-energy')).first().click();
  await page.getByTestId('calendar-categories-growth').click();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('calendar-empty')).toContainText('No events match these filters');
  await page.getByRole('button', { name: 'Show all events' }).click();
  await expect(list).toHaveAttribute('data-count', '28');

  // 08:30 in New York; the ECB's press conference follows at 08:45.
  await page.getByTestId('calendar-zone').click();
  await page.getByTestId('calendar-zone-America/New_York').click();
  await expect(event(page, 'live:us-core-cpi-mom:2026-12-10')).toContainText('08:30');
  await expect(page.getByTestId('calendar-zone')).toHaveText('UTC−5');

  // A visit later the filters are still there, and the kept events too, although no source answers.
  await page.getByTestId('calendar-importance-3').click();
  sources.down = true;
  await page.reload();
  await openPage(page, 'calendar');
  await expect(list).toHaveAttribute('data-count', '15', { timeout: 30_000 });
  await expect(page.getByTestId('calendar-importance-3')).toHaveAttribute('aria-checked', 'true');
});

test('says so when no source answers, and tries again', async ({ page }) => {
  const sources = await installCalendar(page);
  sources.down = true;
  await page.goto('/');
  await openPage(page, 'calendar');
  await expect(page.getByTestId('calendar-empty')).toContainText('This source could not be reached', { timeout: 30_000 });
  await expect(page.getByTestId('calendar-status')).toHaveAttribute('data-failed', '9');
  sources.down = false;
  await page.getByTestId('calendar-retry').click();
  await expect(page.getByTestId('calendar-list')).toHaveAttribute('data-count', '28', { timeout: 30_000 });
});

test('an imported file joins the calendar and marks every chart', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await installCalendar(page);
  await page.goto('/');
  await page.getByTestId('file-input').setInputFiles({ name: 'swing.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(swingDaily(1500))) });
  await expect(page.getByTestId('status')).toContainText('swing.json');
  await pickLayout(page, '2h');
  await page.getByTestId('panel-calendar').click();
  const list = page.getByTestId('calendar-list');
  await expect(list).toHaveAttribute('data-count', '28', { timeout: 30_000 });
  await expect(page.getByTestId('calendar-import')).toBeEnabled({ timeout: 30_000 });
  await page.getByTestId('calendar-import').setInputFiles({ name: 'calendar.csv', mimeType: 'text/csv', buffer: Buffer.from(CALENDAR) });
  await expect(page.getByTestId('calendar-import-note')).toHaveText('Imported 9 calendar rows from calendar.csv');
  // It opens at the imported event nearest to today, which joins this week's.
  await expect(list).toHaveAttribute('data-count', '29');
  await expect(event(page, 'cpi-2026-12')).toContainText('CPI YoY');
  // The +01:00 offset is honoured: 14:15 in Frankfurt is 13:15 UTC.
  await page.getByTestId('calendar-date').fill('2024-12-12');
  await expect(event(page, 'ecb-2024-12')).toHaveAttribute('data-utc', '2024-12-12 13:15');
  await expect(event(page, 'ecb-2024-12')).toContainText('13:15');
  await expect(figure(page, 'ecb-2024-12', 'actual')).toHaveText('Actual3.00%');

  await page.getByTestId('calendar-show').click();
  await expect(page.getByTestId('calendar-show')).toHaveAttribute('aria-pressed', 'true');
  // The bars end on 2025-02-11: this month's releases are outside them; eight of the file land on both panes.
  const panes = page.getByTestId('chart-pane');
  await expect(panes).toHaveCount(2);
  await expect(panes.nth(0)).toHaveAttribute('data-markers', '8');
  await expect(panes.nth(1)).toHaveAttribute('data-markers', '8');
  await page.getByTestId('calendar-importance-3').click();
  await expect(panes.nth(0)).toHaveAttribute('data-markers', '6');
  await page.getByTestId('calendar-countries').click();
  await page.getByTestId('calendar-countries-US').click();
  await page.keyboard.press('Escape');
  await expect(panes.nth(1)).toHaveAttribute('data-markers', '4');
  await page.getByTestId('calendar-importance-1').click();
  await page.getByTestId('calendar-countries').click();
  await page.getByRole('menuitem', { name: 'All countries' }).click();
  await expect(panes.nth(0)).toHaveAttribute('data-markers', '8');
  // Zoom both panes (date range sync) into the last months, where the releases are.
  await setSync(page, 'dateRange', true);
  const box = (await page.getByTestId('chart-surface').nth(0).boundingBox())!;
  await page.mouse.move(box.x + box.width * 0.9, box.y + box.height * 0.5);
  for (let i = 0; i < 24; i += 1) await page.mouse.wheel(0, -600);
  await expect(page.getByTestId('chart-surface').nth(1)).toHaveAttribute('data-range-from', (await page.getByTestId('chart-surface').nth(0).getAttribute('data-range-from')) ?? '');
  await page.screenshot({ path: `${SCREENSHOT_DIR}/macro-calendar.png` });

  await page.getByTestId('calendar-show').click();
  await expect(panes.nth(0)).toHaveAttribute('data-markers', '0');
});
