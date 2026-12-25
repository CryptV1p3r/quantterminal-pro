/** Made-up answers in the shapes the calendar's sources send, for the tests. */

import type { Release } from './parse.ts';

export const WEEK = JSON.stringify([
  { title: 'German Factory Orders m/m', country: 'EUR', date: '2026-12-07T02:00:00-05:00', impact: 'Low', forecast: '0.4%', previous: '-1.2%' },
  { title: 'JOLTS Job Openings', country: 'USD', date: '2026-12-08T10:00:00-05:00', impact: 'Medium', forecast: '7.10M', previous: '7.05M' },
  { title: 'Core CPI m/m', country: 'USD', date: '2026-12-10T08:30:00-05:00', impact: 'High', forecast: '0.3%', previous: '0.2%' },
  { title: 'CPI m/m', country: 'USD', date: '2026-12-10T08:30:00-05:00', impact: 'High', forecast: '0.2%', previous: '0.4%' },
  { title: 'CPI y/y', country: 'USD', date: '2026-12-10T08:30:00-05:00', impact: 'High', forecast: '3.0%', previous: '3.1%' },
  { title: 'Unemployment Claims', country: 'USD', date: '2026-12-10T08:30:00-05:00', impact: 'High', forecast: '221K', previous: '218K' },
  { title: '30-y Bond Auction', country: 'USD', date: '2026-12-10T13:01:00-05:00', impact: 'Low', forecast: '', previous: '4.71|2.4' },
  { title: 'Bank Holiday', country: 'JPY', date: '2026-12-11T10:00:00-05:00', impact: 'Holiday', forecast: '', previous: '' },
]);

const months = (from: number, count: number, value: (i: number) => number) =>
  Array.from({ length: count }, (_, i) => ({ date: new Date(Date.UTC(2024, from + i, 1)), value: value(i) }));

/** The BLS answer with an index that grows 0.3% a month from January 2024 on; `last` months of it. */
export function blsBody(last: number, id = 'CUSR0000SA0'): string {
  const data = months(0, last, (i) => 300 * 1.003 ** i).map(({ date, value }) => ({
    year: String(date.getUTCFullYear()),
    period: `M${String(date.getUTCMonth() + 1).padStart(2, '0')}`,
    periodName: 'x',
    value: value.toFixed(3),
    footnotes: [{}],
  }));
  return JSON.stringify({
    status: 'REQUEST_SUCCEEDED',
    message: [],
    Results: { series: [{ seriesID: id, data: [...data.reverse(), { year: '2024', period: 'M13', value: '1.0' }, { year: '2025', period: 'M10', value: '-' }] }, { seriesID: 'CIS1010000000000Q', data: [{ year: '2026', period: 'Q03', value: '0.9' }] }] },
  });
}

/** A national accounts file: codes in order, a header, one line per period. */
export function nipaFile(codes: readonly string[], quarterly = false): string {
  const lines = ['%SeriesCode,Period,Value'];
  for (const [c, code] of [...codes].sort().entries()) {
    for (let year = 1959; year <= 2026; year += 1) {
      for (let n = 1; n <= (quarterly ? 4 : 12); n += 1) {
        if (year === 2026 && n > (quarterly ? 3 : 11)) break;
        const value = (1_000 + c * 10 + (year - 1959) * 5 + n / 10).toFixed(1).replace(/^(\d)(\d{3})/, '$1,$2');
        lines.push(`${code},${year}${quarterly ? `Q${n}` : `M${String(n).padStart(2, '0')}`},"${value}"`);
      }
    }
  }
  return `${lines.join('\r\n')}\r\n`;
}

export const CENSUS = `<?xml version="1.0"?><rss><channel><title>Economic Indicators</title>
<item><title>Advance Retail Sales</title><guid isPermaLink="false">retail_sales</guid><pubDate>Tue, 15 Dec 2026 08:30:00 EST</pubDate><description><![CDATA[<p>November 2026: +0.6° % Change<br/>October 2026 (r): -0.2* % Change</p>]]></description></item>
<item><title>New Home Sales</title><guid isPermaLink="false">home_sales</guid><pubDate>Wed, 23 Dec 2026 10:00:00 EST</pubDate><description><![CDATA[Sales of new single-family houses in November 2026 were at a seasonally adjusted annual rate of 655,000. This is above the revised October estimate of 631,000. November 2026: +3.8° % Change October 2026 (r): -2.0° % Change]]></description></item>
<item><title>Trade</title><guid isPermaLink="false">intl_trade</guid><pubDate>Tue, 08 Dec 2026 08:30:00 EST</pubDate><description><![CDATA[The nation's international trade deficit in goods and services increased to $71.4 billion in October from $68.0 billion in September (revised). October 2026: +5.0° % Change September 2026 (r): -1.1° % Change]]></description></item>
</channel></rss>`;

export function eurostatBody(values: Record<string, number>, updated: string): string {
  const periods = Object.keys(values);
  return JSON.stringify({
    updated,
    value: Object.fromEntries(periods.map((p, i) => [String(i), values[p]])),
    id: ['freq', 'geo', 'time'],
    size: [1, 1, periods.length],
    dimension: { time: { category: { index: Object.fromEntries(periods.map((p, i) => [p, i])) } } },
  });
}

export const ONS = JSON.stringify({
  description: { title: 'A rate', releaseDate: '2026-12-16T00:00:00.000Z' },
  years: [],
  quarters: [{ date: '2026 Q3', value: '3.9' }],
  months: [
    { date: '2026 OCT', value: '3.8' },
    { date: '2026 NOV', value: '3.5' },
  ],
});

export const STATCAN = JSON.stringify([
  {
    status: 'SUCCESS',
    object: {
      vectorId: 41690973,
      vectorDataPoint: [
        { refPer: '2026-10-01', value: 165, frequencyCode: 6, releaseTime: '2026-11-17T08:30' },
        { refPer: '2026-11-01', value: 165.495, frequencyCode: 6, releaseTime: '2026-12-15T08:30' },
      ],
    },
  },
]);

export const FED = '<div><p>In support of its goals, the Committee decided to raise the target range for the federal funds rate by 1/4 percentage point to 4‑1/4 to 4‑1/2 percent. In considering…</p></div>';
export const FED_HOLD = '<p>the Committee decided to maintain the target range for the federal funds rate at 4 to 4&#8209;1/4 percent.</p>'.replace('&#8209;', '‑');
export const ECB =
  '<p>Accordingly, the interest rates on the deposit facility, the main refinancing operations and the marginal lending facility will be increased to 2.50%, 2.65% and 2.90% respectively, with effect from 16 December 2026.</p>';
export const ECB_HOLD = '<p>The interest rates on the deposit facility, the main refinancing operations and the marginal lending facility will remain unchanged at 2.25%, 2.40% and 2.65% respectively.</p>';

export const release = (office: Release['office'], title: string, ts: string, period: string | null = null): Release => ({ office, title, ts: Date.parse(ts), period });
