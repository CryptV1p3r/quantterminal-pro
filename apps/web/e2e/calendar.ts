/**
 * Stands in for the economic calendar's sources: what the app's own server answers under
 * `/feeds/calendar/`, with made-up figures for the week of 6 December 2026. A spec that opens the
 * calendar installs it, or the test would ask the real offices.
 */

import type { Page } from '@playwright/test';

import type { Published, Release, WeekRow } from '../src/calendar/parse.ts';
import type { Office } from '../src/calendar/sources.ts';

/** Thursday, nine minutes before US consumer prices. */
export const CALENDAR_NOW = Date.UTC(2026, 11, 10, 13, 21);
export const CPI_TIME = Date.UTC(2026, 11, 10, 13, 30);

type Row = [time: string, country: string, impact: 1 | 2 | 3, title: string, forecast?: string, previous?: string];

/** Times in New York. */
const ROWS: readonly Row[] = [
  ['2026-12-06T18:50', 'JP', 1, 'Current Account', '3.10T', '2.95T'],
  ['2026-12-07T02:00', 'DE', 1, 'Industrial Production m/m', '0.4%', '-0.7%'],
  ['2026-12-07T04:30', 'EU', 1, 'Sentix Investor Confidence', '-2.1', '-3.4'],
  ['2026-12-07T15:00', 'US', 1, 'Consumer Credit m/m', '9.8B', '12.1B'],
  ['2026-12-07T19:30', 'AU', 2, 'NAB Business Confidence', '', '4'],
  ['2026-12-07T22:30', 'AU', 3, 'Cash Rate', '4.10%', '4.10%'],
  ['2026-12-08T05:00', 'EU', 1, 'ZEW Economic Sentiment', '18.4', '16.9'],
  ['2026-12-08T08:30', 'US', 1, 'Trade Balance', '-70.2B', '-68.0B'],
  ['2026-12-08T10:00', 'US', 2, 'JOLTS Job Openings', '7.10M', '7.05M'],
  ['2026-12-08T20:30', 'CN', 2, 'CPI y/y', '0.6%', '0.5%'],
  ['2026-12-09T09:45', 'CA', 3, 'Overnight Rate', '2.50%', '2.50%'],
  ['2026-12-09T10:30', 'US', 1, 'Crude Oil Inventories', '-1.2M', '0.8M'],
  ['2026-12-09T14:00', 'US', 3, 'Federal Funds Rate', '4.25%', '4.00%'],
  ['2026-12-09T14:00', 'US', 3, 'FOMC Statement'],
  ['2026-12-09T14:30', 'US', 3, 'FOMC Press Conference'],
  ['2026-12-10T02:00', 'UK', 3, 'GDP m/m', '0.1%', '-0.1%'],
  ['2026-12-10T02:00', 'UK', 1, 'Goods Trade Balance', '-20.4B', '-21.2B'],
  ['2026-12-10T08:15', 'EU', 3, 'Main Refinancing Rate', '2.65%', '2.40%'],
  ['2026-12-10T08:30', 'US', 3, 'Core CPI m/m', '0.3%', '0.2%'],
  ['2026-12-10T08:30', 'US', 3, 'CPI m/m', '0.2%', '0.4%'],
  ['2026-12-10T08:30', 'US', 3, 'CPI y/y', '3.6%', '3.7%'],
  ['2026-12-10T08:30', 'US', 3, 'Unemployment Claims', '221K', '218K'],
  ['2026-12-10T08:45', 'EU', 3, 'ECB Press Conference'],
  ['2026-12-10T13:01', 'US', 1, '30-y Bond Auction', '', '4.71|2.4'],
  ['2026-12-11T02:00', 'DE', 1, 'Final CPI m/m', '-0.2%', '-0.2%'],
  ['2026-12-11T08:30', 'US', 3, 'PPI m/m', '0.2%', '0.1%'],
  ['2026-12-11T10:00', 'US', 2, 'Prelim UoM Consumer Sentiment', '52.1', '51.0'],
];

/** `2026-12-07T02:00` in New York, five hours behind in December. */
const newYork = (time: string): number => Date.parse(`${time}:00-05:00`);

const WEEK: WeekRow[] = ROWS.map(([time, country, impact, title, forecast = '', previous = '']) => ({ country, title, ts: newYork(time), impact, holiday: false, forecast, previous }));

/** Months up to `last` with a figure each. */
function monthly(last: string, values: readonly number[], at: number | null): Published {
  const [year = 0, month = 0] = last.split('-').map(Number);
  return { points: values.map((value, i) => ({ period: new Date(Date.UTC(year, month - values.length + i, 1)).toISOString().slice(0, 7), value })), at };
}

/** An index that moves by `changes` percent a month. */
function index(changes: readonly number[]): number[] {
  const out = [300];
  for (const c of changes) out.push(Number(((out.at(-1) ?? 0) * (1 + c / 100)).toFixed(3)));
  return out;
}

const CHANGES = [0.3, 0.2, 0.4, 0.1, 0.3, 0.2, 0.2, 0.5, 0.1, 0.3, 0.3, 0.2, 0.4, 0.3, 0.1, 0.2, 0.6, 0.3, 0.2, 0.4, 0.3, 0.2, -0.1, 0.3, 0.4];

/** The BLS's answer; `november` is what is published on the day. */
function bls(november: boolean): Record<string, Published> {
  const [last, changes] = november ? ['2026-11', [...CHANGES.slice(1), 0.3]] : ['2026-10', CHANGES];
  const prices = monthly(last as string, index(changes as number[]), null);
  return { CUSR0000SA0: prices, CUUR0000SA0: prices, CUSR0000SA0L1E: prices, CUUR0000SA0L1E: prices, JTS000000000000000JOL: monthly('2026-10', [7_640, 7_510, 7_480, 7_390, 7_437, 7_227, 7_181, 7_208, 7_120, 7_050, 7_214], null) };
}

const release = (office: Office, title: string, time: string, period: string | null): Release => ({ office, title, ts: newYork(time), period });
const DATES: Partial<Record<Office, Release[]>> = {
  bls: [
    release('bls', 'Consumer Price Index', '2026-12-10T08:30', '2026-11'),
    release('bls', 'Producer Price Index', '2026-12-11T08:30', '2026-11'),
    release('bls', 'Job Openings and Labor Turnover Survey', '2027-01-06T10:00', '2026-11'),
    release('bls', 'Employment Situation', '2027-01-08T08:30', '2026-12'),
    release('bls', 'Consumer Price Index', '2027-01-13T08:30', '2026-12'),
  ],
  census: [release('census', 'Advance Monthly Sales for Retail and Food Services', '2027-01-15T08:30', '2026-12')],
  eurostat: [release('eurostat', 'Flash estimate inflation euro area', '2027-01-07T05:00', '2026-12')],
};

const day = (date: string, value: number, at: string): Published => ({ points: [{ period: date, value }], at: newYork(at) });

function answer(id: string, now: number): unknown {
  if (id === 'week') return WEEK;
  if (id.startsWith('dates-')) return DATES[id.slice(6) as Office] ?? [];
  if (id === 'bls') return bls(now >= CPI_TIME);
  if (id === 'census') return { 'intl_trade:level': { points: [{ period: '2026-09', value: -68 }, { period: '2026-10', value: -71.4 }], at: newYork('2026-12-08T08:30') } };
  if (id === 'fed') return { 'fed-funds': day('2026-12-09', 4.25, '2026-12-09T14:00') };
  if (id === 'ecb') return { 'ecb-deposit': day('2026-12-10', 2.5, '2026-12-10T08:15'), 'ecb-refinancing': day('2026-12-10', 2.65, '2026-12-10T08:15') };
  if (id === 'ons-ecyx') return { ecyx: monthly('2026-10', [0.2, 0.1, 0, -0.3, 0.4, 0.1, 0.2, -0.1, 0.3, 0, 0.2, -0.1, 0.3], Date.UTC(2026, 11, 10)) };
  if (id === 'ons-boki') return { boki: monthly('2026-10', [-19_800, -20_600, -21_200, -19_950], Date.UTC(2026, 11, 10)) };
  return {};
}

export interface CalendarSources {
  /** Feeds the page has asked for, in order. */
  asked: string[];
  /** No source answers any more. */
  down: boolean;
}

/** Answers the page's calendar feeds; the page's clock starts at {@link CALENDAR_NOW} and runs, unless it is left alone. */
export async function installCalendar(page: Page, { clock = true } = {}): Promise<CalendarSources> {
  const sources: CalendarSources = { asked: [], down: false };
  if (clock) await page.clock.install({ time: CALENDAR_NOW });
  await page.route('**/feeds/calendar/**', async (route) => {
    const id = /calendar\/([a-z0-9-]+)\.json/.exec(route.request().url())?.[1] ?? '';
    sources.asked.push(id);
    const now = await page.evaluate(() => Date.now()).catch(() => CALENDAR_NOW);
    await route.fulfill({ json: sources.down ? { at: null, value: null, error: 'This source could not be reached' } : { at: now, value: answer(id, now), error: null } });
  });
  return sources;
}
