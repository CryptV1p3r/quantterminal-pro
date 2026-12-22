/**
 * Real-network smoke test of the live feed: connects to Binance's market-data-only hosts and to
 * Hyperliquid with no API key, backfills, streams for a while and checks what came back.
 *
 *   pnpm --filter @quantterminal/sdk live:smoke [--venue binance|hyperliquid|both]
 *       [--symbol BTCUSDT] [--coin BTC] [--timeframe 1m] [--seconds 70] [--record DIR]
 *
 * `--coin xyz:SP500` (or `xyz:XYZ100`) streams a builder-dex perp, here Trade[XYZ]'s S&P 500
 * (or Nasdaq-100) perp.
 *
 * Checks, per venue: the market list (`fetchLiveMarkets`, listing the streamed symbol), the
 * initial REST page (1,000 bars on Binance), backward paging, trades,
 * a ticking forming bar, a book, a measured latency, and the keepalive (Binance: at least one
 * protocol ping answered with an echoing pong, the server pings every 20 s; Hyperliquid: the
 * application ping's round trip, sent every 50 s). `--record DIR` writes every frame as
 * `{"recv_ms", "frame"}` lines and every REST answer, in the shape of `fixtures/live`.
 * `HTTPS_PROXY` is honoured for both the sockets and REST. Exit status 0 when every check passes.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpsProxyAgent } from 'https-proxy-agent';
import type { FetchLike } from '../src/live/backfill.ts';
import { BinanceHistory, HyperliquidHistory } from '../src/live/backfill.ts';
import type { SocketFactory } from '../src/live/connection.ts';
import { LiveHub, liveKey, type LiveVenueStatus } from '../src/live/hub.ts';
import { nodeFetch, nodeSocketFactory } from '../src/live/node.ts';
import type { LiveVenue } from '../src/live/types.ts';
import { fetchLiveMarkets } from '../src/live/universe.ts';

interface Options {
  venues: LiveVenue[];
  symbol: string;
  coin: string;
  timeframe: string;
  seconds: number;
  record: string | null;
}

function parseArgs(argv: string[]): Options {
  const options: Options = { venues: ['binance', 'hyperliquid'], symbol: 'BTCUSDT', coin: 'BTC', timeframe: '1m', seconds: 70, record: null };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (value === undefined) throw new Error(`${flag ?? ''} needs a value`);
    i += 1;
    if (flag === '--venue') options.venues = value === 'both' ? ['binance', 'hyperliquid'] : [value as LiveVenue];
    else if (flag === '--symbol') options.symbol = value.toUpperCase();
    else if (flag === '--coin') options.coin = value;
    else if (flag === '--timeframe') options.timeframe = value;
    else if (flag === '--seconds') options.seconds = Number(value);
    else if (flag === '--record') options.record = value;
    else throw new Error(`unknown option ${flag ?? ''}`);
  }
  for (const v of options.venues) if (v !== 'binance' && v !== 'hyperliquid') throw new Error(`unknown venue ${v}`);
  if (!Number.isFinite(options.seconds) || options.seconds < 5) throw new Error('--seconds must be at least 5');
  return options;
}

interface VenueTally {
  initialBars: number;
  olderBars: number;
  trades: number;
  forming: number;
  finals: number;
  bookRows: number;
  crossed: number;
  pongs: number;
  frames: number;
  lastPrice: number | null;
  status: LiveVenueStatus | null;
  errors: string[];
}

const tally = (): VenueTally => ({ initialBars: 0, olderBars: 0, trades: 0, forming: 0, finals: 0, bookRows: 0, crossed: 0, pongs: 0, frames: 0, lastPrice: null, status: null, errors: [] });

async function main(): Promise<number> {
  const options = parseArgs(process.argv.slice(2));
  const proxy = process.env['HTTPS_PROXY'] ?? process.env['https_proxy'];
  const agent = proxy === undefined || proxy === '' ? undefined : new HttpsProxyAgent(proxy);
  const tallies: Record<LiveVenue, VenueTally> = { binance: tally(), hyperliquid: tally() };
  const listed: Record<LiveVenue, { count: number; has: boolean; unavailable: string[]; error: string | null }> = {
    binance: { count: 0, has: false, unavailable: [], error: null },
    hyperliquid: { count: 0, has: false, unavailable: [], error: null },
  };
  const recorded: Record<LiveVenue, string[]> = { binance: [], hyperliquid: [] };
  const restLog: Record<LiveVenue, unknown[]> = { binance: [], hyperliquid: [] };
  const venueOfUrl = (url: string): LiveVenue => (url.includes('hyperliquid') ? 'hyperliquid' : 'binance');

  const baseFetch = nodeFetch(agent === undefined ? {} : { agent });
  const fetcher: FetchLike = async (url, init) => {
    const sent = Date.now();
    const response = await baseFetch(url, init);
    if (options.record === null) return response;
    const json = await response.json();
    restLog[venueOfUrl(url)].push({ url, body: init?.body ?? null, status: response.status, sent_ms: sent, recv_ms: Date.now(), json });
    return { ...response, json: () => Promise.resolve(json) };
  };

  const baseSockets = nodeSocketFactory({
    ...(agent === undefined ? {} : { agent }),
    onPong: () => {
      tallies.binance.pongs += 1;
    },
  });
  const sockets: SocketFactory = (url, handlers) =>
    baseSockets(url, {
      ...handlers,
      message: (data) => {
        const venue = venueOfUrl(url);
        tallies[venue].frames += 1;
        if (options.record !== null) recorded[venue].push(JSON.stringify({ recv_ms: Date.now(), frame: data }));
        handlers.message(data);
      },
    });

  const symbolOf = (venue: LiveVenue): string => (venue === 'binance' ? options.symbol : options.coin);
  const hub = new LiveHub(
    {
      sockets,
      history: { binance: new BinanceHistory({ fetch: fetcher }), hyperliquid: new HyperliquidHistory({ fetch: fetcher }) },
    },
    {
      history: (key, update) => {
        const venue: LiveVenue = key.includes('@hyperliquid') ? 'hyperliquid' : 'binance';
        if (update.reason === 'initial') tallies[venue].initialBars = update.bars.length;
        if (update.reason === 'older') tallies[venue].olderBars += update.bars.length;
      },
      bars: (key, updates) => {
        const venue: LiveVenue = key.includes('@hyperliquid') ? 'hyperliquid' : 'binance';
        for (const u of updates) {
          if (u.final) tallies[venue].finals += 1;
          else tallies[venue].forming += 1;
          tallies[venue].lastPrice = u.bar.close;
        }
      },
      trades: (venue, _symbol, trades) => {
        tallies[venue].trades += trades.length;
      },
      book: (venue, _symbol, rows, top) => {
        tallies[venue].bookRows += rows.length;
        if (top.bid !== null && top.ask !== null && top.bid.price >= top.ask.price) tallies[venue].crossed += 1;
      },
      status: (s) => {
        tallies[s.venue].status = s;
      },
      error: (message) => {
        const venue: LiveVenue = message.includes('hyperliquid') ? 'hyperliquid' : 'binance';
        tallies[venue].errors.push(message);
      },
    },
  );

  for (const venue of options.venues) {
    try {
      const { markets, unavailable } = await fetchLiveMarkets(venue, { fetch: fetcher });
      const skipped = unavailable.map((u) => `${u.dex} (${u.reason})`);
      listed[venue] = { count: markets.length, has: markets.some((m) => m.symbol === symbolOf(venue)), unavailable: skipped, error: null };
    } catch (error) {
      listed[venue].error = (error as Error).message;
    }
  }
  hub.setWants(options.venues.map((venue) => ({ venue, symbol: symbolOf(venue), timeframes: [options.timeframe], book: true })));
  const started = Date.now();
  const tick = setInterval(() => {
    const line = options.venues
      .map((v) => {
        const t = tallies[v];
        const s = hub.venueStatus(v);
        return `${v}: ${s.state} ${s.latencyMs === null ? '-' : `${Math.round(s.latencyMs)} ms`} trades ${t.trades} last ${t.lastPrice ?? '-'}`;
      })
      .join(' | ');
    process.stderr.write(`[${Math.round((Date.now() - started) / 1000)} s] ${line}\n`);
  }, 5_000);

  await new Promise((resolve) => setTimeout(resolve, 8_000));
  for (const venue of options.venues) {
    try {
      await hub.loadOlder(liveKey(venue, symbolOf(venue), options.timeframe));
    } catch (error) {
      tallies[venue].errors.push(`older page: ${(error as Error).message}`);
    }
  }
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, options.seconds * 1000 - (Date.now() - started))));
  clearInterval(tick);
  const statuses = Object.fromEntries(options.venues.map((v) => [v, hub.venueStatus(v)]));
  const bookOf = (venue: LiveVenue): { synced: boolean; detail: string } => {
    const book = hub.book(venue, symbolOf(venue));
    if (book === null) return { synced: false, detail: 'no book' };
    return { synced: book.synced, detail: `${book.depth.bids} bids, ${book.depth.asks} asks, ${book.resyncs} resyncs, tick ${book.tick ?? '-'}` };
  };
  const books = { binance: bookOf('binance'), hyperliquid: bookOf('hyperliquid') };
  hub.stop();

  if (options.record !== null) {
    mkdirSync(options.record, { recursive: true });
    for (const venue of options.venues) {
      const name = `${venue}-${symbolOf(venue).toLowerCase().replace(':', '-')}-recorded`;
      writeFileSync(join(options.record, `${name}.jsonl`), recorded[venue].join('\n') + '\n');
      writeFileSync(join(options.record, `${name}-rest.json`), JSON.stringify(restLog[venue], null, 1) + '\n');
    }
  }

  const checks: { venue: LiveVenue; check: string; ok: boolean; detail: string }[] = [];
  for (const venue of options.venues) {
    const t = tallies[venue];
    const s = statuses[venue] as LiveVenueStatus;
    const add = (check: string, ok: boolean, detail: string | number): void => {
      checks.push({ venue, check, ok, detail: String(detail) });
    };
    const l = listed[venue];
    const gaps = l.unavailable.length === 0 ? '' : `; dexes unavailable: ${l.unavailable.join(', ')}`;
    add('market list names the symbol', l.error === null && l.has, l.error ?? `${l.count} markets, ${symbolOf(venue)} ${l.has ? 'listed' : 'missing'}${gaps}`);
    add('initial backfill', venue === 'binance' ? t.initialBars === 1000 : t.initialBars > 0, t.initialBars);
    add('older page', t.olderBars > 0, t.olderBars);
    add('trades', t.trades > 0, t.trades);
    add('forming bar ticks', t.forming > 0, t.forming);
    add('book rows', t.bookRows > 0, t.bookRows);
    add('order book in sequence', books[venue].synced === true, books[venue].detail);
    add('order book never crossed', t.crossed === 0, t.crossed);
    add('connection live at the end', s.state === 'live', s.state);
    add('latency measured', s.latencyMs !== null, s.latencyMs === null ? 'none' : `${s.latencyMs.toFixed(1)} ms (${s.latencyKind})`);
    if (venue === 'binance' && options.seconds >= 25) add('protocol pings answered', t.pongs > 0, t.pongs);
    add('no parse errors', s.parseErrors === 0, s.parseErrors);
  }
  const report = { venues: options.venues, seconds: options.seconds, tallies: Object.fromEntries(options.venues.map((v) => [v, { ...tallies[v], status: statuses[v] }])), checks };
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  const failed = checks.filter((c) => !c.ok);
  for (const c of checks) process.stderr.write(`${c.ok ? 'PASS' : 'FAIL'} ${c.venue} ${c.check}: ${c.detail}\n`);
  return failed.length === 0 ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    process.stderr.write(`${(error as Error).stack ?? String(error)}\n`);
    process.exit(2);
  },
);
