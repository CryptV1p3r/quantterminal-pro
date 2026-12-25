import type { MacroEvent } from '@quantterminal/sdk';
import { describe, expect, it } from 'vitest';

import { PALETTE } from '../ui/palette.ts';
import { eventMarkers, shortLabel, surprise } from './markers.ts';
import * as view from './view.ts';

const T0 = Date.UTC(2026, 11, 1);
const HOUR = 3_600_000;

describe('marks on the charts', () => {
  const event = (id: string, importance: 1 | 2 | 3, actual: number | null, forecast: number | null, previous: number | null): MacroEvent => ({
    event_id: id,
    ts: T0 + importance * HOUR,
    country: 'US',
    name: id,
    importance,
    actual,
    forecast,
    previous,
    unit: null,
    source: 'test',
  });

  it('turns events into colored markers and measures surprises', () => {
    const events = [event('CPI', 3, 3.1, 3.0, 2.9), event('PMI', 2, 49, null, 50), event('Claims', 1, null, 220, 215)];
    expect(eventMarkers(events)).toEqual([
      { time: T0 + 3 * HOUR, position: 'aboveBar', shape: 'square', color: PALETTE.down, text: 'CPI' },
      { time: T0 + 2 * HOUR, position: 'aboveBar', shape: 'square', color: PALETTE.warn, text: 'PMI' },
      { time: T0 + HOUR, position: 'aboveBar', shape: 'square', color: PALETTE.muted, text: 'C' },
    ]);
    expect(surprise(events[0]!)).toBeCloseTo(0.1, 12);
    expect(['CPI YoY', 'Nonfarm payrolls (k)', 'FOMC rate decision', 'BoE bank rate', 'Initial jobless claims (k)'].map(shortLabel)).toEqual([
      'CPI',
      'NP',
      'FOMC',
      'BoE',
      'IJC',
    ]);
    expect(surprise(events[1]!)).toBe(-1);
    expect(surprise(events[2]!)).toBeNull();
  });
});

const event = (id: string, ts: string, more: Partial<MacroEvent> = {}): MacroEvent => ({ event_id: id, ts: Date.parse(ts), country: 'US', name: id, importance: 2, actual: null, forecast: null, previous: null, unit: null, source: 'test', ...more });

describe('weeks and days', () => {
  it('starts weeks on Monday and names them', () => {
    expect(['2026-12-21', '2026-12-25', '2026-12-27'].map(view.mondayOf)).toEqual(['2026-12-21', '2026-12-21', '2026-12-21']);
    expect(['2026-12-21', '2026-11-30', '2026-12-28'].map(view.weekLabel)).toEqual(['21–27 December 2026', '30 November – 6 December 2026', '28 December 2026 – 3 January 2027']);
    expect(['2026-12-21', '2026-12-28'].map(view.shortWeekLabel)).toEqual(['21–27 Dec', '28 Dec – 3 Jan']);
    expect(view.dayLabel('2026-12-25')).toBe('Friday 25 December');
  });

  it('puts an event on its day in the zone shown', () => {
    const list = [event('late', '2026-12-24T23:30:00Z'), event('low', '2026-12-24T13:30:00Z', { importance: 1 }), event('high', '2026-12-24T13:30:00Z', { importance: 3 }), event('next week', '2026-12-28T00:00:00Z')];
    const days = (zone: string) => view.weekDays(list, '2026-12-21', zone).map((d) => d.events.map((e) => e.event_id));
    expect(days('UTC')).toEqual([[], [], [], ['high', 'low', 'late'], [], [], []]);
    // 08:30 on Friday in Tokyo; Sunday evening in New York still belongs to the week.
    expect(days('Asia/Tokyo')).toEqual([[], [], [], ['high', 'low'], ['late'], [], []]);
    expect(days('America/New_York')[6]).toEqual(['next week']);
  });

  it('puts holidays first, for they have no hour', () => {
    const list = [event('early', '2026-12-25T05:00:00Z'), event('live:uk-bank-holiday:2026-12-25', '2026-12-25T08:00:00Z', { name: 'Bank holiday', country: 'UK' })];
    expect(view.weekDays(list, '2026-12-21', 'UTC')[4]?.events.map((e) => e.event_id)).toEqual(['live:uk-bank-holiday:2026-12-25', 'early']);
  });

  it('finds the nearest week with events', () => {
    const list = [event('a', '2026-11-03T10:00:00Z'), event('b', '2026-11-20T10:00:00Z'), event('c', '2027-01-08T13:30:00Z'), event('d', '2027-02-03T10:00:00Z')];
    expect(view.nearestWeek(list, '2026-12-21', 'UTC', -1)).toBe('2026-11-16');
    expect(view.nearestWeek(list, '2026-12-21', 'UTC', 1)).toBe('2027-01-04');
    expect(view.nearestWeek(list, '2027-02-01', 'UTC', 1)).toBeNull();
  });

  it('counts down', () => {
    expect([12_400, 60_000, 545_000, 3_540_000, 7_500_000, 200 * HOUR].map(view.countdown)).toEqual(['13 s', '1 min 00 s', '9 min 05 s', '59 min', '2 h 05 min', '8 days']);
  });
});

describe('filters', () => {
  const list = [event('live:us-cpi-mom:2026-12-10', '2026-12-10T13:30:00Z', { importance: 3 }), event('Bank Holiday', '2026-12-11T00:00:00Z', { country: 'JP', importance: 1 }), event('Home Loans', '2026-12-11T00:30:00Z', { country: 'AU' })];
  const ids = (patch: Partial<view.CalendarSettings>) => view.filterEvents(list, { ...view.DEFAULT_SETTINGS, ...patch }).map((e) => e.country);

  it('lets everything through until something is chosen', () => {
    expect(ids({})).toEqual(['US', 'JP', 'AU']);
    expect(ids({ minImportance: 2 })).toEqual(['US', 'AU']);
    expect(ids({ countries: ['JP', 'AU'] })).toEqual(['JP', 'AU']);
    expect(ids({ categories: ['prices', 'holiday'] })).toEqual(['US', 'JP']);
    expect(ids({ countries: ['US'], categories: ['housing'] })).toEqual([]);
  });

  it('reads stored settings and forgets what is not one', () => {
    expect(view.readSettings({ minImportance: 3, countries: ['US', 7, 'nowhere'], categories: ['prices', 'nothing'], onCharts: true })).toEqual({ minImportance: 3, countries: ['US'], categories: ['prices'], onCharts: true });
    expect(view.readSettings('x')).toEqual(view.DEFAULT_SETTINGS);
    expect(view.toggled(['US', 'EU'], 'US')).toEqual(['EU']);
    expect(view.toggled(['EU'], 'US')).toEqual(['EU', 'US']);
  });

  it('names countries', () => {
    expect(['US', 'UK', 'EU', 'JP', 'WW', 'XYZ'].map(view.countryName)).toEqual(['United States', 'United Kingdom', 'Euro area', 'Japan', 'Worldwide', 'XYZ']);
  });
});

describe('figures as text', () => {
  it('writes the unit and the indicator’s decimals', () => {
    const cpi = event('live:us-cpi-mom:2026-12-10', '2026-12-10T13:30:00Z', { unit: '%', actual: 0.3, forecast: 0.2, previous: 0.4 });
    expect(view.eventFigure(cpi, 0.3)).toBe('0.3%');
    expect(view.eventFigure(cpi, null)).toBe('—');
    expect(view.comparison(cpi)).toBe('0.1 points above the forecast of 0.2%');
    expect(view.comparison({ ...cpi, actual: 0.2 })).toBe('In line with the forecast of 0.2%');
    expect(view.comparison({ ...cpi, forecast: null })).toBe('0.1 points below the previous figure of 0.4%');
    expect(view.comparison({ ...cpi, actual: null })).toBeNull();
    const jobs = event('live:us-payrolls:2026-12-04', '2026-12-04T13:30:00Z', { unit: 'K', actual: -6, forecast: 50 });
    expect(view.comparison(jobs)).toBe('56K below the forecast of 50K');
    // The unit of an imported file may be anything; only the usual ones stand behind the figure.
    expect(view.eventFigure(event('x', '2026-12-04T13:30:00Z', { unit: 'index', previous: 1234.5 }), 1234.5)).toBe('1,234.5');
  });

  it('names periods and draws levels as a line', () => {
    expect(['2026-11', '2026-Q3', '2026-12-10'].map(view.periodLabel)).toEqual(['November 2026', 'Q3 2026', '10 December 2026']);
    const points = (values: number[]) => values.map((value, i) => ({ period: `2026-0${i + 1}`, value }));
    expect(view.chartForm(points([4.0, 4.1, 4.3]))).toBe('line');
    expect(view.chartForm(points([-6, 144, 90]))).toBe('columns');
    expect(view.chartForm(points([0.1, 0.4, 0.3]))).toBe('columns');
    expect(view.chartForm(points([-68, -71.4]))).toBe('line');
  });
});
