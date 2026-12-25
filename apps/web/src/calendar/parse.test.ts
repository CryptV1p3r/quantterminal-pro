import { describe, expect, it } from 'vitest';

import * as parse from './parse.ts';
import * as sample from './samples.ts';

describe('periods', () => {
  it('reads the ways offices write them', () => {
    expect(['November 2026', 'Q3/2026', 'Third Quarter 2026', 'October to December 2026', 'Oct. 2026', 'August 2026 to October 2026', 'soon'].map(parse.parsePeriod)).toEqual(['2026-11', '2026-Q3', '2026-Q3', '2026-Q4', '2026-10', null, null]);
  });

  it('counts back over the turn of a year', () => {
    expect(parse.periodBefore('2026-01', 1)).toBe('2025-12');
    expect(parse.periodBefore('2026-11', 12)).toBe('2025-11');
    expect(parse.periodBefore('2026-Q1', 5)).toBe('2024-Q4');
    expect(parse.periodBefore('2026-12-10', 1)).toBeNull();
  });
});

describe('the week', () => {
  it('names the country whose release it is', () => {
    const rows = parse.parseWeek(sample.WEEK);
    expect(rows).toHaveLength(8);
    expect(rows[0]).toEqual({ country: 'DE', title: 'Factory Orders m/m', ts: Date.UTC(2026, 11, 7, 7), impact: 1, holiday: false, forecast: '0.4%', previous: '-1.2%' });
    expect(rows[2]).toMatchObject({ country: 'US', impact: 3, ts: Date.UTC(2026, 11, 10, 13, 30) });
    expect(rows[7]).toMatchObject({ country: 'JP', holiday: true });
  });

  it('refuses anything else', () => {
    expect(() => parse.parseWeek('<html>Request denied</html>')).toThrow('sent something other than a calendar');
    expect(() => parse.parseWeek('[]')).toThrow('sent an empty calendar');
    expect(() => parse.parseWeek('[{"title":"CPI","country":"USD"}]')).toThrow('sent a calendar without dates');
  });
});

describe('published figures', () => {
  it('reads BLS series without yearly averages and missing months', () => {
    const out = parse.parseBls(sample.blsBody(35));
    expect(out.CUSR0000SA0?.points).toHaveLength(35);
    expect(out.CUSR0000SA0?.points[34]).toEqual({ period: '2026-11', value: 332.164 });
    expect(out.CIS1010000000000Q?.points).toEqual([{ period: '2026-Q3', value: 0.9 }]);
    expect(() => parse.parseBls('{"status":"REQUEST_NOT_PROCESSED","message":["Request could not be serviced, as the daily threshold was reached."],"Results":{}}')).toThrow('answers no more requests from this connection today');
  });

  it('reads national accounts lines', () => {
    expect(parse.parseBea('A191RL,2026Q2,"3.1"\nA191RL,2026Q3,"-1,234.5"\nDPCERG,2026M11,126.9', 7)).toEqual({
      A191RL: { points: [{ period: '2026-Q2', value: 3.1 }, { period: '2026-Q3', value: -1234.5 }], at: 7 },
      DPCERG: { points: [{ period: '2026-11', value: 126.9 }], at: 7 },
    });
  });

  it('reads changes, levels and deficits of the Census Bureau', () => {
    const out = parse.parseCensus(sample.CENSUS);
    expect(out.retail_sales).toEqual({ points: [{ period: '2026-10', value: -0.2 }, { period: '2026-11', value: 0.6 }], at: Date.UTC(2026, 11, 15, 13, 30) });
    expect(out['home_sales:level']?.points).toEqual([{ period: '2026-10', value: 631_000 }, { period: '2026-11', value: 655_000 }]);
    expect(out['intl_trade:level']?.points).toEqual([{ period: '2026-09', value: -68 }, { period: '2026-10', value: -71.4 }]);
  });

  it('reads Eurostat, the ONS and Statistics Canada with the time of release', () => {
    expect(parse.parseEurostat(sample.eurostatBody({ '2026-10': 2.4, '2026-11': 2.3 }, '2026-12-17T11:00:00+0100'))).toEqual({
      points: [{ period: '2026-10', value: 2.4 }, { period: '2026-11', value: 2.3 }],
      at: Date.UTC(2026, 11, 17, 10),
    });
    expect(parse.parseOns(sample.ONS)).toEqual({ points: [{ period: '2026-10', value: 3.8 }, { period: '2026-11', value: 3.5 }], at: Date.UTC(2026, 11, 16) });
    expect(parse.parseStatcan(sample.STATCAN)).toEqual({ 41690973: { points: [{ period: '2026-10', value: 165 }, { period: '2026-11', value: 165.495 }], at: Date.UTC(2026, 11, 15, 13, 30) } });
  });

  it('refuses a Eurostat answer with more than one series', () => {
    const body = JSON.parse(sample.eurostatBody({ '2026-11': 1 }, '')) as { size: number[] };
    body.size[1] = 2;
    expect(() => parse.parseEurostat(JSON.stringify(body))).toThrow('more than one series');
  });

  it('reads rate decisions, up and unchanged', () => {
    expect(parse.parseFedStatement(sample.FED, '2026-12-09')['fed-funds']).toEqual({ points: [{ period: '2026-12-09', value: 4.5 }], at: Date.UTC(2026, 11, 9, 19) });
    expect(parse.parseFedStatement(sample.FED_HOLD, '2026-12-09')['fed-funds']?.points[0]?.value).toBe(4.25);
    expect(() => parse.parseFedStatement('<p>Minutes</p>', '2026-12-09')).toThrow('without a target range');
    const up = parse.parseEcbDecision(sample.ECB, '2026-12-10');
    expect([up['ecb-deposit']?.points[0]?.value, up['ecb-refinancing']?.points[0]?.value]).toEqual([2.5, 2.65]);
    expect(parse.parseEcbDecision(sample.ECB_HOLD, '2026-12-10')['ecb-deposit']).toEqual({ points: [{ period: '2026-12-10', value: 2.25 }], at: Date.UTC(2026, 11, 10, 13, 15) });
  });
});

describe('release dates', () => {
  it('reads the table of the Census Bureau', () => {
    const census = '<tr><td><a href="#">New Residential Sales</a></td><td>July 24, 2027</td><td>10:00 AM</td><td>June 2027</td></tr>';
    expect(parse.parseCensusDates(census)).toEqual([{ office: 'census', title: 'New Residential Sales', ts: Date.UTC(2027, 6, 24, 14), period: '2027-06' }]);
    expect(() => parse.parseCensusDates('<p>Access denied</p>')).toThrow('sent no release dates');
  });

  it('reads the calendars that come as data', () => {
    expect(parse.parseBeaDates('{"Gross Domestic Product":{"release_dates":["2027-01-28T13:30:00+00:00"]}}')).toEqual([{ office: 'bea', title: 'Gross Domestic Product', ts: Date.UTC(2027, 0, 28, 13, 30), period: null }]);
    const fed = '\uFEFF{"events":[{"title":"FOMC Meeting","days":"26, 27","month":"2027-01","time":"2:00 p.m."},{"title":"Speech - Someone","days":"4","month":"2027-01","time":"1:00 p.m."}]}';
    expect(parse.parseFedDates(fed)).toEqual([{ office: 'fed', title: 'FOMC Meeting', ts: Date.UTC(2027, 0, 27, 19), period: null }]);
    expect(parse.parseStatcanDates('[{"date":"2027-01-08","title":"Labour Force Survey","description":"December 2026"}]')).toEqual([{ office: 'statcan', title: 'Labour Force Survey', ts: Date.UTC(2027, 0, 8, 13, 30), period: '2026-12' }]);
  });

  it('puts Eurostat at 11:00 in Brussels and leaves cancelled ONS releases out', () => {
    const eurostat = '[{"title":"Retail trade","start":"2027-01-07T11:00:00Z","euroind":true,"period":"November 2026"},{"title":"A publication","start":"2027-01-07T11:00:00Z","euroind":false}]';
    expect(parse.parseEurostatDates(eurostat)).toEqual([{ office: 'eurostat', title: 'Retail trade', ts: Date.UTC(2027, 0, 7, 10), period: '2026-11' }]);
    const entry = (title: string, more = {}) => ({ description: { title, release_date: '2027-01-20T07:00:00.000Z', cancelled: false, ...more } });
    const ons = JSON.stringify({ releases: [entry('Consumer price inflation, UK: December 2026'), entry('Consumer price inflation time series'), entry('Retail Sales, Great Britain: December 2026', { cancelled: true })] });
    expect(parse.parseOnsDates(ons)).toEqual([{ office: 'ons', title: 'Consumer price inflation, UK: December 2026', ts: Date.UTC(2027, 0, 20, 7), period: '2026-12' }]);
  });

  it('takes the second day of the ECB’s monetary policy meetings', () => {
    const page =
      '<dl><dt>03/02/2027</dt><dd>Governing Council of the ECB: monetary policy meeting in Frankfurt (Day 1)</dd><dt>04/02/2027</dt><dd>Governing Council of the ECB: monetary policy meeting in Frankfurt (Day 2), followed by press conference</dd><dt>24/02/2027</dt><dd>Governing Council of the ECB: non-monetary policy meeting</dd></dl>';
    expect(parse.parseEcbDates(page)).toEqual([{ office: 'ecb', title: 'Monetary policy decision', ts: Date.UTC(2027, 1, 4, 13, 15), period: null }]);
  });
});
