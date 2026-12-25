import type { ServerResponse } from 'node:http';

import type { Connect, Plugin, ViteDevServer } from 'vite';

import { CalendarFeeds, serveCalendar } from './calendarFeeds.ts';

/**
 * Index funds whose holdings files the heatmaps read for members, sectors and sizes. iShares
 * publishes them without a key but refuses pages of other sites, so the app's own server fetches
 * them when a heatmap asks. They are for personal use: nothing of them is stored in the repository.
 */
const FUNDS: Record<string, string> = {
  sp500: '239726/ishares-core-s-p-500-etf',
  sp100: '239723/ishares-sp-100-etf',
  nasdaq100: '351653/ishares-nasdaq-100-etf',
  usmarket: '239724/ishares-core-s-p-total-u-s-stock-market-etf',
};
const address = (fund: string) => `https://www.ishares.com/us/products/${fund}/latest-holdings.csv`;

/** The files change once a day. */
const KEEP_MS = 60 * 60_000;
const TIMEOUT_MS = 20_000;
const MAX_BYTES = 8 * 1024 * 1024;

interface File {
  /** The session its prices are the closes of, epoch ms. */
  session: number;
  body: string;
}

interface Kept {
  at: number;
  newest: File;
  /** An earlier session's file, if one was seen: two of them tell what every member did in between. */
  before: File | null;
}

const kept = new Map<string, Kept>();
const running = new Map<string, Promise<Kept>>();

async function download(url: string): Promise<File> {
  const response = await fetch(url, { headers: { Accept: 'text/csv' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) throw new Error(`iShares answered ${response.status}`);
  const body = await response.text();
  const session = Date.parse(/^Fund Holdings as of,"([^"]+)"/m.exec(body)?.[1] ?? '');
  if (body.length > MAX_BYTES || !/^Ticker,/m.test(body) || !Number.isFinite(session)) throw new Error('iShares sent something other than a holdings file');
  return { session, body };
}

async function load(id: string, fund: string): Promise<Kept> {
  const known = kept.get(id);
  if (known !== undefined && Date.now() - known.at < KEEP_MS) return known;
  // The plain address is answered from caches that can be a session behind; one with today's date
  // is answered by iShares itself. Together they often hold the last two sessions.
  const today = new Date().toISOString().slice(0, 10).replaceAll('-', '');
  const [fresh, cached] = await Promise.allSettled([download(`${address(fund)}?day=${today}`), download(address(fund))]);
  const files = [fresh, cached].flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
  if (known !== undefined) files.push(known.newest, ...(known.before === null ? [] : [known.before]));
  files.sort((a, b) => b.session - a.session);
  const newest = files[0];
  if (newest === undefined) throw fresh.status === 'rejected' ? fresh.reason : new Error('iShares could not be reached');
  const next = { at: Date.now(), newest, before: files.find((f) => f.session < newest.session) ?? null };
  kept.set(id, next);
  return next;
}

function holdings(id: string, fund: string): Promise<Kept> {
  const known = running.get(id);
  if (known !== undefined) return known;
  const run = load(id, fund).finally(() => running.delete(id));
  running.set(id, run);
  return run;
}

function answer(res: ServerResponse, status: number, type: string, body: string): void {
  res.statusCode = status;
  res.setHeader('Content-Type', `${type}; charset=utf-8`);
  res.setHeader('Cache-Control', status === 200 ? 'private, max-age=3600' : 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(body);
}

const serve: Connect.NextHandleFunction = (req, res, next) => {
  const [, id = '', before] = /^\/ishares\/([a-z0-9]+?)(-before)?\.csv(?:\?|$)/.exec(req.url ?? '') ?? [];
  const fund = Object.hasOwn(FUNDS, id) ? FUNDS[id] : undefined;
  if (fund === undefined || req.method !== 'GET') {
    next();
    return;
  }
  holdings(id, fund).then(
    ({ newest, before: earlier }) => (before === undefined ? answer(res, 200, 'text/csv', newest.body) : answer(res, 200, 'text/csv', earlier?.body ?? '')),
    (error: unknown) => answer(res, 502, 'text/plain', error instanceof Error ? error.message : 'iShares could not be reached'),
  );
};

/**
 * Hands the page what sites refuse to answer it themselves, and nothing else: the holdings files of
 * {@link FUNDS}, the newest under `/feeds/ishares/<id>.csv` and one of an earlier session under
 * `<id>-before.csv` (empty when none was seen), and the economic calendar's sources under
 * `/feeds/calendar/<feed>.json`.
 */
export function feeds(): Plugin {
  const attach = ({ middlewares }: Pick<ViteDevServer, 'middlewares'>) => {
    middlewares.use('/feeds', serve);
    middlewares.use('/feeds', serveCalendar(new CalendarFeeds(fetch)));
  };
  return { name: 'quantterminal-feeds', configureServer: attach, configurePreviewServer: attach };
}
