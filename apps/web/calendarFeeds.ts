/**
 * The economic calendar's sources, asked by this app's own server because they answer no page of
 * another site. Each id stands for fixed addresses, so this is no way to reach anything else. An
 * answer is read here, kept, and handed on as JSON; a source is never asked more often than
 * `mannersOf` allows, however many pages are open.
 */

import type { Connect } from 'vite';

import { BLS_KNOWN_UNTIL, BLS_RELEASES } from './src/calendar/blsSchedule.ts';
import {
  parseBea,
  parseBeaDates,
  parseBls,
  parseCensus,
  parseCensusDates,
  parseEcbDates,
  parseEcbDecision,
  parseEurostat,
  parseEurostatDates,
  parseFedDates,
  parseFedStatement,
  parseOns,
  parseOnsDates,
  parseStatcan,
  parseStatcanDates,
  parseWeek,
  SourceError,
  type Published,
  type Release,
} from './src/calendar/parse.ts';
import {
  BEA_SERIES,
  BLS_SERIES,
  CALENDAR_FEEDS,
  EUROSTAT_SERIES,
  mannersOf,
  OFFICES,
  officeOf,
  ONS_SERIES,
  STATCAN_VECTORS,
  type CalendarFeedId,
  type EurostatId,
  type FeedAnswer,
  type Office,
  type OnsId,
  type ValueFeed,
} from './src/calendar/sources.ts';

const TIMEOUT_MS = 25_000;
const MAX_BYTES = 12 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const DAY = 86_400_000;
/** Release dates handed to the page: those that can still get a figure, and the weeks ahead. */
const DATES_FROM = -28 * DAY;
const DATES_TO = 100 * DAY;

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

class Http {
  constructor(
    private readonly fetch: Fetch,
    /** The source's name in what is said about it. */
    private readonly name: string,
    /** What was read of files that say when they last changed, by address. */
    readonly files: Map<string, { modified: string; body: string }>,
  ) {}

  /** Goes where a source redirects only within its own site: an answer never sends this server elsewhere, least of all to the computer it runs on. */
  async open(url: string, init: RequestInit = {}): Promise<Response> {
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    let address = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      let response: Response;
      try {
        response = await this.fetch(address, { ...init, signal, redirect: 'manual' });
      } catch (error) {
        throw this.unreached(error);
      }
      if (response.status < 300 || response.status > 399) {
        if (response.ok) return response;
        await response.body?.cancel();
        throw new SourceError(`${this.name} answered with an error (${response.status})`);
      }
      await response.body?.cancel();
      const target = new URL(response.headers.get('location') ?? '', address);
      if (target.origin !== new URL(url).origin || init.method === 'POST') throw new SourceError(`${this.name} pointed to another address`);
      address = target.href;
    }
    throw new SourceError(`${this.name} redirected in a circle`);
  }

  async text(url: string, init?: RequestInit): Promise<string> {
    return this.body(await this.open(url, init));
  }

  /** The answer's text, given up on as soon as it is longer than any source has reason to send. */
  async body(response: Response): Promise<string> {
    if (response.body === null) return '';
    const decoder = new TextDecoder();
    let [text, bytes] = ['', 0];
    try {
      for await (const chunk of response.body) {
        bytes += chunk.byteLength;
        // Leaving the loop cancels the rest.
        if (bytes > MAX_BYTES) throw new SourceError(`${this.name} sent more than expected`);
        text += decoder.decode(chunk, { stream: true });
      }
    } catch (error) {
      throw error instanceof SourceError ? error : this.unreached(error);
    }
    return text + decoder.decode();
  }

  private unreached(error: unknown): SourceError {
    return new SourceError(`${this.name} ${error instanceof Error && error.name === 'TimeoutError' ? 'did not answer in time' : 'could not be reached'}`);
  }

  post(url: string, payload: unknown): Promise<string> {
    return this.text(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(payload) });
  }

  /** What `read` makes of the page, or its complaint with the source's name in front. */
  read<T>(read: () => T): T {
    try {
      return read();
    } catch (error) {
      throw error instanceof SourceError ? new SourceError(`${this.name} ${error.message}`) : error;
    }
  }
}

// -- national accounts -----------------------------------------------------------------------------

const PROBE_BYTES = 4 * 1024;
/** Enough for a series of 26 months or more, whose lines are some 25 bytes long. */
const TAIL_BYTES = 2 * 1024;

/**
 * The last lines of some series in a national accounts file. Such a file is 37 MB, one line per
 * series and period in the order of the codes, so each code is found by halving the file with
 * small range requests instead of loading it.
 */
async function lastLines(http: Http, url: string, codes: readonly string[]): Promise<{ body: string; at: number | null }> {
  const head = await http.open(url, { method: 'HEAD' });
  const [size, modified] = [Number(head.headers.get('content-length')), head.headers.get('last-modified') ?? ''];
  if (!(size > 0)) throw new SourceError('BEA sent no file');
  const changed = Date.parse(modified);
  const at = Number.isFinite(changed) ? changed : null;
  const known = http.files.get(url);
  if (known !== undefined && at !== null && known.modified === modified) return { body: known.body, at };
  const part = async (from: number, to: number): Promise<string> => {
    const response = await http.open(url, { headers: { Range: `bytes=${from}-${Math.min(to, size) - 1}` } });
    if (response.status !== 206) {
      await response.body?.cancel();
      throw new SourceError('BEA sent the whole file instead of a part');
    }
    if ((response.headers.get('last-modified') ?? '') !== modified) throw new SourceError('BEA changed the file while it was read');
    return http.body(response);
  };
  /** Where a line of a known code starts: probes of one code narrow the search for the next. */
  const marks: { at: number; code: string }[] = [];
  let body = '';
  for (const code of [...codes].sort()) {
    // The first line whose code is greater lies in (low, high].
    let low = Math.max(0, ...marks.filter((m) => m.code <= code).map((m) => m.at));
    let high = Math.min(size, ...marks.filter((m) => m.code > code).map((m) => m.at));
    while (high - low > PROBE_BYTES) {
      const middle = Math.floor((low + high) / 2);
      const text = await part(middle, middle + PROBE_BYTES);
      const start = middle === 0 ? 0 : text.indexOf('\n') + 1;
      const found = /^([A-Z0-9]+),/.exec(text.slice(start))?.[1];
      if (found === undefined) {
        // The header, or no whole line: everything before it is smaller than any code.
        low = middle + PROBE_BYTES;
        continue;
      }
      marks.push({ at: middle + start, code: found });
      if (found > code) high = middle;
      else low = middle + start;
    }
    const text = await part(Math.max(0, low - TAIL_BYTES), high + PROBE_BYTES);
    body += `${text.split(/\r?\n/).slice(1, -1).filter((line) => line.startsWith(`${code},`)).join('\n')}\n`;
  }
  http.files.set(url, { modified, body });
  return { body, at };
}

async function bea(http: Http): Promise<Record<string, Published>> {
  const out: Record<string, Published> = {};
  for (const [file, codes] of Object.entries(BEA_SERIES)) {
    const { body, at } = await lastLines(http, `https://apps.bea.gov/national/Release/TXT/NipaData${file}.txt`, codes);
    Object.assign(out, http.read(() => parseBea(body, at)));
  }
  return out;
}

// -- rate decisions --------------------------------------------------------------------------------

async function fed(http: Http): Promise<Record<string, Published>> {
  const news = await http.text('https://www.federalreserve.gov/feeds/press_monetary.xml');
  // The newest first; the address holds the day.
  const statement = news
    .split('<item>')
    .slice(1)
    .filter((item) => item.includes('issues FOMC statement'))
    .map((item) => /https:\/\/www\.federalreserve\.gov\/newsevents\/pressreleases\/monetary(\d{4})(\d{2})(\d{2})a\.htm/.exec(item))
    .find((m) => m !== null);
  if (statement == null) throw new SourceError('The Federal Reserve lists no statement');
  const page = await http.text(statement[0]);
  return http.read(() => parseFedStatement(page, `${statement[1]}-${statement[2]}-${statement[3]}`));
}

async function ecb(http: Http, now: number): Promise<Record<string, Published>> {
  const year = new Date(now).getUTCFullYear();
  // Until its first decision a year has no list.
  for (const y of [year, year - 1]) {
    const index = await http.text(`https://www.ecb.europa.eu/press/govcdec/mopo/${y}/html/index_include.en.html`).catch((error: unknown) => {
      if (y === year) return '';
      throw error;
    });
    const link = /"(\/press\/pr\/date\/(\d{4})\/html\/ecb\.mp\d\d(\d{2})(\d{2})~[0-9a-f]+\.en\.html)"/.exec(index);
    if (link === null) continue;
    const page = await http.text(`https://www.ecb.europa.eu${link[1]}`);
    return http.read(() => parseEcbDecision(page, `${link[2]}-${link[3]}-${link[4]}`));
  }
  throw new SourceError('The European Central Bank lists no decision');
}

// -- feeds -----------------------------------------------------------------------------------------

const VALUES: Record<string, (http: Http, now: number) => Promise<Record<string, Published>>> = {
  bls: async (http, now) => {
    const year = new Date(now).getUTCFullYear();
    const body = await http.post('https://api.bls.gov/publicAPI/v1/timeseries/data/', { seriesid: BLS_SERIES, startyear: String(year - 2), endyear: String(year) });
    return http.read(() => parseBls(body));
  },
  bea: (http) => bea(http),
  census: async (http) => {
    const body = await http.text('https://www.census.gov/economic-indicators/indicator.xml');
    return http.read(() => parseCensus(body));
  },
  statcan: async (http) => {
    const body = await http.post(
      'https://www150.statcan.gc.ca/t1/wds/rest/getDataFromVectorsAndLatestNPeriods',
      STATCAN_VECTORS.map((vectorId) => ({ vectorId, latestN: 26 })),
    );
    return http.read(() => parseStatcan(body));
  },
  fed: (http) => fed(http),
  ecb: (http, now) => ecb(http, now),
};

async function values(id: ValueFeed, http: Http, now: number): Promise<Record<string, Published>> {
  const [office = '', name = ''] = id.split(/-(.*)/s);
  if (office === 'eurostat') {
    const body = await http.text(`https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/${EUROSTAT_SERIES[name as EurostatId]}&lastTimePeriod=26`);
    return { [name]: http.read(() => parseEurostat(body)) };
  }
  if (office === 'ons') {
    const body = await http.text(`https://www.ons.gov.uk/${ONS_SERIES[name as OnsId]}/data`);
    return { [name]: http.read(() => parseOns(body)) };
  }
  const load = VALUES[id];
  if (load === undefined) throw new SourceError(`no feed ${id}`);
  return load(http, now);
}

const DATES: Record<Office, (http: Http, now: number) => Promise<Release[]>> = {
  // The BLS's website asks programs to stay away; its schedule comes with the app.
  bls: (_http, now) => (now > BLS_KNOWN_UNTIL ? Promise.reject(new SourceError(`${OFFICES.bls.name}: this version does not know the dates after ${day(BLS_KNOWN_UNTIL)}`)) : Promise.resolve([...BLS_RELEASES])),
  bea: async (http) => {
    const body = await http.text('https://apps.bea.gov/API/signup/release_dates.json');
    return http.read(() => parseBeaDates(body));
  },
  census: async (http) => {
    const body = await http.text('https://www.census.gov/economic-indicators/calendar-listview.html');
    return http.read(() => parseCensusDates(body));
  },
  fed: async (http) => {
    const body = await http.text('https://www.federalreserve.gov/json/calendar.json');
    return http.read(() => parseFedDates(body));
  },
  ecb: async (http) => {
    const body = await http.text('https://www.ecb.europa.eu/press/calendars/mgcgc/html/index.en.html');
    return http.read(() => parseEcbDates(body));
  },
  eurostat: async (http, now) => {
    const body = await http.text(
      `https://ec.europa.eu/eurostat/o/calendars/eventsJson?start=${day(now + DATES_FROM)}T00:00:00Z&end=${day(now + DATES_TO)}T00:00:00Z&timeZone=UTC&theme=0&category=0&keywords=`,
    );
    return http.read(() => parseEurostatDates(body));
  },
  ons: async (http, now) => {
    const page = (type: string, from: number, to: number) =>
      http.text(`https://api.beta.ons.gov.uk/v1/search/releases?limit=500&release-type=${type}&sort=release_date_asc&fromDate=${day(from)}&toDate=${day(to)}`);
    const [past, coming] = await Promise.all([page('type-published', now + DATES_FROM, now), page('type-upcoming', now, now + DATES_TO)]);
    return http.read(() => [...parseOnsDates(past), ...parseOnsDates(coming)]);
  },
  statcan: async (http) => {
    const body = await http.text('https://www150.statcan.gc.ca/n1/dai-quo/ssi/homepage/schedule-key_indicators-eng.json');
    return http.read(() => parseStatcanDates(body));
  },
};

async function load(id: CalendarFeedId, fetch: Fetch, now: number, files: Map<string, { modified: string; body: string }>): Promise<unknown> {
  if (id === 'week') {
    const http = new Http(fetch, 'Forex Factory', files);
    const body = await http.text('https://nfs.faireconomy.media/ff_calendar_thisweek.json');
    return http.read(() => parseWeek(body));
  }
  const office = officeOf(id);
  const http = new Http(fetch, OFFICES[office].name, files);
  if (!id.startsWith('dates-')) return values(id as ValueFeed, http, now);
  return (await DATES[office](http, now)).filter((r) => r.ts >= now + DATES_FROM && r.ts <= now + DATES_TO);
}

/** Asks the sources, one feed of an office at a time, and keeps what they answered. */
export class CalendarFeeds {
  private readonly kept = new Map<CalendarFeedId, FeedAnswer & { at: number }>();
  private readonly asked = new Map<CalendarFeedId, number[]>();
  private readonly running = new Map<CalendarFeedId, Promise<FeedAnswer>>();
  private readonly failed = new Map<CalendarFeedId, string>();
  private readonly lanes = new Map<string, Promise<unknown>>();
  private readonly files = new Map<string, { modified: string; body: string }>();

  constructor(
    private readonly fetch: Fetch,
    private readonly now: () => number = Date.now,
  ) {}

  /** The feed's answer: one from `after` on if a time is given and the source may be asked, otherwise the kept one while it is young. */
  get(id: CalendarFeedId, after: number | null = null): Promise<FeedAnswer> {
    const running = this.running.get(id);
    if (running !== undefined) return running;
    const now = this.now();
    const manners = mannersOf(id);
    const kept = this.kept.get(id);
    if (kept !== undefined && (after === null ? now - kept.at < manners.keepMs : kept.at >= Math.min(after, now))) return Promise.resolve(kept);
    const asked = (this.asked.get(id) ?? []).filter((at) => now - at < DAY);
    if (asked.length >= manners.perDay || now - (asked[asked.length - 1] ?? Number.NEGATIVE_INFINITY) < manners.spacingMs) {
      const error = this.failed.get(id) ?? null;
      return Promise.resolve(kept === undefined ? { at: null, value: null, error: error ?? 'This source was asked a moment ago' } : { ...kept, error });
    }
    this.asked.set(id, [...asked, now]);
    const run = this.ask(id).finally(() => this.running.delete(id));
    this.running.set(id, run);
    return run;
  }

  private async ask(id: CalendarFeedId): Promise<FeedAnswer> {
    const lane = id === 'week' ? id : officeOf(id);
    const turn = (this.lanes.get(lane) ?? Promise.resolve()).then(() => load(id, this.fetch, this.now(), this.files));
    this.lanes.set(
      lane,
      turn.catch(() => undefined),
    );
    try {
      const answer = { at: this.now(), value: await turn, error: null };
      this.kept.set(id, answer);
      this.failed.delete(id);
      return answer;
    } catch (error) {
      const message = error instanceof SourceError ? error.message : `${id} could not be read`;
      this.failed.set(id, message);
      return { ...(this.kept.get(id) ?? { at: null, value: null }), error: message };
    }
  }
}

/** Answers `/calendar/<feed>.json`, with `?after=<epoch ms>` for an answer from then on. */
export function serveCalendar(feeds: CalendarFeeds): Connect.NextHandleFunction {
  const known = new Set<string>(CALENDAR_FEEDS);
  return (req, res, next) => {
    const [, id = '', after] = /^\/calendar\/([a-z0-9-]+)\.json(?:\?after=(\d{1,15}))?$/.exec(req.url ?? '') ?? [];
    if (!known.has(id) || req.method !== 'GET') {
      next();
      return;
    }
    void feeds.get(id as CalendarFeedId, after === undefined ? null : Number(after)).then((answer) => {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.end(JSON.stringify(answer));
    });
  };
}
