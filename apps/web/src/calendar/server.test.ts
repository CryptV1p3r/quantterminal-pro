import { describe, expect, it } from 'vitest';

import { CalendarFeeds, serveCalendar } from '../../calendarFeeds.ts';
import { BLS_RELEASES } from './blsSchedule.ts';
import { INDICATORS } from './indicators.ts';
import type { Published, Release } from './parse.ts';
import * as sample from './samples.ts';
import { BEA_SERIES, CALENDAR_FEEDS, mannersOf, ONS_SERIES } from './sources.ts';

const NOW = Date.parse('2026-12-16T12:00:00Z');
const MODIFIED = 'Wed, 23 Dec 2026 13:30:04 GMT';
/** Codes of a file as crowded as the real one, around those that are wanted. */
const crowd = (codes: readonly string[]) => [...codes, ...Array.from({ length: 300 }, (_, i) => `${'ABDEW'[i % 5]}${String(i).padStart(3, '0')}RC`)];

/** Stands in for the internet: `answers` by a part of the address. */
function net(answers: Record<string, (url: string, init: RequestInit) => Response | string>) {
  const asked: string[] = [];
  const clock = { now: NOW };
  const feeds = new CalendarFeeds(
    async (url, init = {}) => {
      asked.push(url);
      const found = Object.entries(answers).find(([part]) => url.includes(part));
      if (found === undefined) throw new TypeError('fetch failed');
      const answer = found[1](url, init);
      return typeof answer === 'string' ? new Response(answer) : answer;
    },
    () => clock.now,
  );
  return { feeds, asked, clock };
}

const file = (body: string) => (_: string, init: RequestInit) => {
  const headers = { 'Last-Modified': MODIFIED };
  if (init.method === 'HEAD') return new Response(null, { headers: { ...headers, 'Content-Length': String(body.length) } });
  const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(new Headers(init.headers).get('Range') ?? '') ?? [];
  if (from === undefined) return new Response(body, { headers });
  return new Response(body.slice(Number(from), Number(to) + 1), { status: 206, headers });
};

describe('the calendar’s server', () => {
  it('finds BEA’s series in a file it never loads', async () => {
    const [monthly, quarterly] = [sample.nipaFile(crowd(BEA_SERIES.M)), sample.nipaFile(crowd(BEA_SERIES.Q), true)];
    expect(monthly.length).toBeGreaterThan(5_000_000);
    let read = 0;
    const counted = (body: string) => (url: string, init: RequestInit) => {
      const answer = file(body)(url, init);
      const [, from, to] = /=(\d+)-(\d+)/.exec(new Headers(init.headers).get('Range') ?? '') ?? [];
      read += from === undefined ? 0 : Number(to) - Number(from) + 1;
      return answer;
    };
    const { feeds, asked, clock } = net({ 'NipaDataM.txt': counted(monthly), 'NipaDataQ.txt': counted(quarterly) });
    const answer = await feeds.get('bea');
    const value = answer.value as Record<string, Published>;
    expect(Object.keys(value).sort()).toEqual([...BEA_SERIES.M, ...BEA_SERIES.Q].sort());
    for (const [body, codes] of [[monthly, BEA_SERIES.M], [quarterly, BEA_SERIES.Q]] as const) {
      for (const code of codes) {
        const last = body.split('\r\n').filter((l) => l.startsWith(`${code},`)).at(-1) ?? '';
        const [, year, , , figure] = /,(\d{4})([MQ])(\d+),"([\d,.]+)"/.exec(last) ?? [];
        const points = value[code]?.points ?? [];
        expect(points.at(-1), code).toEqual({ period: codes === BEA_SERIES.M ? '2026-11' : '2026-Q3', value: Number((figure ?? '').replaceAll(',', '')) });
        expect(year).toBe('2026');
        // Enough for a year-on-year figure of each month of a year.
        expect(points.length, code).toBeGreaterThanOrEqual(26);
      }
    }
    expect(value.A191RL?.at).toBe(Date.parse(MODIFIED));
    expect(read).toBeLessThan((monthly.length + quarterly.length) / 8);

    // Unchanged files are not read again.
    clock.now += 60_000;
    asked.length = 0;
    expect((await feeds.get('bea', clock.now)).value).toEqual(value);
    expect(asked).toHaveLength(2);
  });

  it('follows the links to the latest rate decisions only where they belong', async () => {
    const { feeds, asked } = net({
      'press_monetary.xml': () =>
        '<rss><item><title>Minutes of the Federal Open Market Committee</title><link>https://www.federalreserve.gov/newsevents/pressreleases/monetary20261230a.htm</link></item><item><title>Federal Reserve issues FOMC statement</title><link><![CDATA[https://www.federalreserve.gov/newsevents/pressreleases/monetary20261209a.htm]]></link></item></rss>',
      'monetary20261209a.htm': () => sample.FED,
      'mopo/2026/': () => '<a href="https://elsewhere.example/press/pr/date/2026/html/ecb.mp261217~0a.en.html">x</a><a href="/press/pr/date/2026/html/ecb.mp261210~0a1b2c.en.html">Monetary policy decisions</a>',
      'ecb.mp261210~0a1b2c': () => sample.ECB,
    });
    expect(((await feeds.get('fed')).value as Record<string, Published>)['fed-funds']?.points).toEqual([{ period: '2026-12-09', value: 4.5 }]);
    expect(((await feeds.get('ecb')).value as Record<string, Published>)['ecb-deposit']?.points).toEqual([{ period: '2026-12-10', value: 2.5 }]);
    expect(asked.every((url) => /^https:\/\/www\.(federalreserve\.gov|ecb\.europa\.eu)\//.test(url))).toBe(true);
  });

  it('asks the series of an office one after another and names each by its id', async () => {
    const { feeds, asked } = net({ '/data': () => sample.ONS });
    const answers = await Promise.all((Object.keys(ONS_SERIES) as (keyof typeof ONS_SERIES)[]).map((id) => feeds.get(`ons-${id}`)));
    expect(answers.map((a) => Object.keys(a.value as object)[0])).toEqual(Object.keys(ONS_SERIES));
    expect(asked[0]).toBe('https://www.ons.gov.uk/economy/inflationandpriceindices/timeseries/d7g7/mm23/data');
  });

  it('hands on the release dates of the weeks around, those of the BLS without asking its website', async () => {
    const { feeds, asked, clock } = net({});
    const dates = async () => ((await feeds.get('dates-bls')).value as Release[]).filter((r) => r.title === 'Consumer Price Index').map((r) => `${new Date(r.ts).toISOString().slice(0, 16)} ${r.period}`);
    expect(await dates()).toEqual(['2026-12-10T13:30 2026-11', '2027-01-13T13:30 2026-12', '2027-02-11T13:30 2027-01', '2027-03-10T13:30 2027-02']);
    clock.now = Date.parse('2028-01-10T12:00:00Z');
    expect((await feeds.get('dates-bls')).error).toBe('US Bureau of Labor Statistics: this version does not know the dates after 2027-12-16');
    expect(asked).toEqual([]);
  });

  it('has a full year of the BLS schedule', () => {
    const last = Object.fromEntries(BLS_RELEASES.map((r) => [r.title, `${new Date(r.ts).toISOString().slice(0, 16)} ${r.period}`]));
    expect(last).toEqual({
      'Job Openings and Labor Turnover Survey': '2027-12-01T15:00 2027-10',
      'Employment Situation': '2027-12-03T13:30 2027-11',
      'Consumer Price Index': '2027-12-10T13:30 2027-11',
      'Producer Price Index': '2027-12-15T13:30 2027-11',
      'U.S. Import and Export Price Indexes': '2027-12-16T13:30 2027-11',
      'Employment Cost Index': '2027-10-29T12:30 2027-Q3',
      'Productivity and Costs (P)': '2027-11-04T12:30 2027-Q3',
    });
    // Every name is one that an indicator waits for, and every indicator of the office finds its dates.
    const titles = [...new Set(BLS_RELEASES.map((r) => r.title))];
    for (const i of INDICATORS) if (i.release?.office === 'bls') expect(titles.filter((t) => i.release?.title.test(t)), i.id).toHaveLength(1);
    expect(titles.every((t) => INDICATORS.some((i) => i.release?.office === 'bls' && i.release.title.test(t)))).toBe(true);
    expect(BLS_RELEASES.every((r) => [1, 2, 3, 4, 5].includes(new Date(r.ts).getUTCDay()))).toBe(true);
  });

  it('keeps an answer, asks a source no more often than it bears, and says why it failed', async () => {
    let fail = false;
    const { feeds, asked, clock } = net({ ff_calendar: () => (fail ? new Response('Rate limited', { status: 429 }) : sample.WEEK) });
    const first = await feeds.get('week');
    expect(first).toMatchObject({ at: NOW, error: null });
    // Together, again, and with the wish for a newer one inside five minutes: one request.
    clock.now += 60_000;
    await Promise.all([feeds.get('week'), feeds.get('week', clock.now)]);
    expect(asked).toHaveLength(1);
    clock.now = NOW + 5 * 60_000;
    expect((await feeds.get('week', clock.now)).at).toBe(clock.now);
    expect(asked).toHaveLength(2);

    fail = true;
    clock.now += 10 * 60_000;
    const old = await feeds.get('week', clock.now);
    expect(old).toMatchObject({ at: NOW + 5 * 60_000, error: 'Forex Factory answered with an error (429)' });
    expect(old.value).toEqual(first.value);

    // However it is asked, never above the day's allowance.
    fail = false;
    for (let i = 0; i < 400; i += 1) {
      clock.now += 5 * 60_000 - (i % 2);
      if (clock.now > NOW + 23 * 3_600_000) break;
      await feeds.get('week', clock.now);
    }
    expect(asked.length).toBe(mannersOf('week').perDay);
  });

  it('says that a source could not be reached when it never answered', async () => {
    const { feeds } = net({});
    expect(await feeds.get('census')).toEqual({ at: null, value: null, error: 'US Census Bureau could not be reached' });
    expect(await feeds.get('census')).toEqual({ at: null, value: null, error: 'US Census Bureau could not be reached' });
    const { feeds: odd } = net({ indicator: () => '<html>Maintenance</html>' });
    expect((await odd.get('census')).error).toBe('US Census Bureau sent no indicators');
  });

  it('follows a redirect inside the source’s own site and none that leads out of it', async () => {
    const moved = (to: string) => () => new Response(null, { status: 302, headers: { Location: to } });
    const inside = net({ 'timeseries/j5ec': moved('/new/place'), '/new/place': () => sample.ONS });
    expect((await inside.feeds.get('ons-j5ec')).error).toBeNull();
    expect(inside.asked.at(-1)).toBe('https://www.ons.gov.uk/new/place');
    for (const to of ['http://127.0.0.1:8710/v1/me', 'https://elsewhere.example/data', 'http://www.ons.gov.uk/data', '//169.254.169.254/latest', 'file:///etc/passwd']) {
      const { feeds, asked } = net({ '/data': moved(to) });
      expect(await feeds.get('ons-j5ec'), to).toEqual({ at: null, value: null, error: 'UK Office for National Statistics pointed to another address' });
      expect(asked).toHaveLength(1);
    }
    const circle = net({ '/data': moved('/economy/data') });
    expect((await circle.feeds.get('ons-j5ec')).error).toBe('UK Office for National Statistics redirected in a circle');
    expect(circle.asked).toHaveLength(4);
  });

  it('stops reading an answer that is far too long', async () => {
    let sent = 0;
    const endless = () =>
      new ReadableStream<Uint8Array>({
        pull(controller) {
          sent += 1;
          controller.enqueue(new Uint8Array(1024 * 1024).fill(32));
        },
      });
    const { feeds } = net({
      indicator: () => new Response(endless()),
      NipaData: (_, init) => (init.method === 'HEAD' ? new Response(null, { headers: { 'Content-Length': '40000000', 'Last-Modified': MODIFIED } }) : new Response(endless(), { status: 206, headers: { 'Last-Modified': MODIFIED } })),
    });
    expect((await feeds.get('census')).error).toBe('US Census Bureau sent more than expected');
    // A part of a file as well as a whole one.
    expect((await feeds.get('bea')).error).toBe('US Bureau of Economic Analysis sent more than expected');
    expect(sent).toBeLessThan(40);
  });

  it('serves its feeds and no other address', async () => {
    const { feeds, asked } = net({ ff_calendar: () => sample.WEEK });
    const serve = serveCalendar(feeds);
    const ask = (url: string, method = 'GET') =>
      new Promise<string | null>((resolve) => {
        const res = { setHeader: () => undefined, end: (body: string) => resolve(body) };
        serve({ url, method } as never, res as never, () => resolve(null));
      });
    expect(JSON.parse((await ask('/calendar/week.json')) ?? '')).toMatchObject({ at: NOW, error: null });
    expect(await Promise.all(['/calendar/nothing.json', '/calendar/week.json?url=https://example.com', '/calendar/../week.json', '/ishares/sp500.csv'].map((u) => ask(u)))).toEqual([null, null, null, null]);
    expect(await ask('/calendar/week.json', 'POST')).toBeNull();
    expect(asked).toHaveLength(1);
    expect(CALENDAR_FEEDS).toHaveLength(35);
  });
});
