import { readFileSync } from 'node:fs';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

import { expect, test, type Page, type Route, type WebSocketRoute } from '@playwright/test';

import { SCREENSHOT_DIR } from './fixtures.ts';
import { activeSymbol, openPanel, pickSymbol } from './shell.ts';

/**
 * Live data end to end on the recorded Binance session (`fixtures/live`): the market-data-only
 * REST host and the combined-stream WebSocket are routed to the fixture, replayed in real time
 * on a clock that starts when Live is switched on. Every other host stays blocked.
 */

interface RestPage {
  sent_ms: number;
  recv_ms: number;
  rows: unknown[][];
}
interface Rest {
  time: { body: { serverTime: number } };
  '1m': RestPage;
  '3m': RestPage;
  gap_1m: RestPage & { from_ms: number };
  /** Order book snapshots, `GET /api/v3/depth`. */
  depth: { at_ms: number; body: { lastUpdateId: number; bids: [string, string][]; asks: [string, string][] } }[];
}
interface Frame {
  recv_ms: number;
  frame: string;
}

const FIXTURES = new URL('../../../fixtures/live/', import.meta.url);
const REST = JSON.parse(readFileSync(new URL('binance-btcusdt-rest.json', FIXTURES), 'utf8')) as Rest;
const FRAMES = readFileSync(new URL('binance-btcusdt.jsonl', FIXTURES), 'utf8')
  .split('\n')
  .filter((l) => l.trim() !== '')
  .map((l) => JSON.parse(l) as Frame);
interface MarketsFixture {
  binance: { exchange_info: unknown; tickers_24h: unknown };
  hyperliquid: { perp_dexs: unknown; meta_and_asset_ctxs: Record<string, unknown>; spot_meta_and_asset_ctxs: unknown };
  truth: Record<'binance' | 'hyperliquid', { symbol: string; base: string; quote: string; dex?: string | null }[]>;
}
const MARKETS = JSON.parse(readFileSync(new URL('markets.json', FIXTURES), 'utf8')) as MarketsFixture;
/** Hyperliquid's `l2` messages: a whole book, then changes by position, some of them deflated. */
interface L2Diff {
  c: string;
  t: number;
  l: { p: string; s: string }[][];
  r: number[][];
}
interface L2Book {
  coin: string;
  time: number;
  levels: { px: string; sz: string; n: number }[][];
}
interface CandleRow {
  t: number;
  T: number;
  s: string;
  [field: string]: unknown;
}
const HL_REST = JSON.parse(readFileSync(new URL('hyperliquid-btc-rest.json', FIXTURES), 'utf8')) as { sent_ms: number; recv_ms: number; rows: CandleRow[] };
const HL_FRAMES = readFileSync(new URL('hyperliquid-btc.jsonl', FIXTURES), 'utf8')
  .split('\n')
  .filter((l) => l.trim() !== '')
  .map((l) => JSON.parse(l) as Frame);
/** The fixture's REST snapshot time: the replay clock's zero. */
const T0 = REST['1m'].sent_ms;
const CORS = { 'access-control-allow-origin': '*', 'content-type': 'application/json' };

/** Klines before `endTime` (scrolling left): a deterministic flat walk under the fixture history. */
function olderRows(endTime: number, limit: number): unknown[][] {
  const first = REST['1m'].rows[0] as [number];
  const rows: unknown[][] = [];
  // The newest row is the bar that contains endTime (Binance returns rows opening at or before it).
  for (let open = Math.min(first[0] - 60_000, endTime - (endTime % 60_000)), n = 0; n < limit && open > first[0] - 2_500 * 60_000; open -= 60_000, n += 1) {
    const k = (open / 60_000) % 97;
    const close = (96_990 + k / 10).toFixed(2);
    rows.unshift([open, '96990.00', (96_991 + k / 10).toFixed(2), '96989.00', close, '12.50000000', open + 59_999, '1212375.00000000', 40, '6.20000000', '601346.00000000', '0']);
  }
  return rows;
}

/** Replays the recorded session: REST routes, and a WebSocket that streams what each client subscribed to. */
class Replay {
  anchor: number | null = null;
  readonly klineQueries: URLSearchParams[] = [];
  readonly bookQueries: URLSearchParams[] = [];
  readonly sockets: { route: WebSocketRoute; streams: Set<string>; open: boolean }[] = [];
  private cursor = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  /** Fixture time now. */
  now(): number {
    return this.anchor === null ? T0 : T0 + (Date.now() - this.anchor);
  }

  async install(page: Page): Promise<void> {
    await page.route('https://data-api.binance.vision/**', (route: Route) => this.rest(route));
    await page.routeWebSocket(/^wss:\/\/data-stream\.binance\.vision/, (ws) => this.connect(ws));
  }

  private async rest(route: Route): Promise<void> {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/v3/time') {
      this.anchor ??= Date.now();
      return route.fulfill({ headers: CORS, body: JSON.stringify({ serverTime: this.now() }) });
    }
    if (url.pathname === '/api/v3/exchangeInfo') return route.fulfill({ headers: CORS, body: JSON.stringify(MARKETS.binance.exchange_info) });
    if (url.pathname === '/api/v3/ticker/24hr') return route.fulfill({ headers: CORS, body: JSON.stringify(MARKETS.binance.tickers_24h) });
    if (url.pathname === '/api/v3/klines') {
      this.klineQueries.push(url.searchParams);
      const interval = url.searchParams.get('interval') ?? '';
      const limit = Number(url.searchParams.get('limit') ?? '1000');
      const end = url.searchParams.get('endTime');
      const start = url.searchParams.get('startTime');
      let rows: unknown[][];
      if (end !== null) rows = interval === '1m' ? olderRows(Number(end), limit) : [];
      else if (start !== null) rows = (interval === '1m' ? REST.gap_1m.rows : REST['3m'].rows).filter((r) => (r[0] as number) >= Number(start));
      else rows = interval === '1m' ? REST['1m'].rows : interval === '3m' ? REST['3m'].rows : [];
      return route.fulfill({ headers: CORS, body: JSON.stringify(rows) });
    }
    if (url.pathname === '/api/v3/depth') {
      this.bookQueries.push(url.searchParams);
      return route.fulfill({ headers: CORS, body: JSON.stringify(this.book()) });
    }
    return route.fulfill({ status: 404, headers: CORS, body: '{"code":-1,"msg":"not routed"}' });
  }

  private connect(route: WebSocketRoute): void {
    const streams = new Set((new URL(route.url()).searchParams.get('streams') ?? '').split('/').filter((s) => s !== ''));
    const socket = { route, streams, open: true };
    this.sockets.push(socket);
    route.onMessage((message) => {
      const control = JSON.parse(String(message)) as { method: string; params?: string[]; id: number };
      if (control.method === 'SUBSCRIBE') for (const s of control.params ?? []) streams.add(s);
      if (control.method === 'UNSUBSCRIBE') for (const s of control.params ?? []) streams.delete(s);
      route.send(JSON.stringify({ result: control.method === 'LIST_SUBSCRIPTIONS' ? [...streams] : null, id: control.id }));
    });
    route.onClose(() => {
      socket.open = false;
    });
    this.pump();
  }

  /** Sends every frame whose time has come to every open socket subscribed to its stream. */
  private pump(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    const now = this.now();
    while (this.cursor < FRAMES.length && (FRAMES[this.cursor] as Frame).recv_ms <= now) {
      const { frame } = FRAMES[this.cursor] as Frame;
      const stream = (JSON.parse(frame) as { stream: string }).stream;
      for (const s of this.sockets) if (s.open && (s.streams.has(stream) || stream === '!serverShutdown')) s.route.send(frame);
      this.cursor += 1;
    }
    const next = FRAMES[this.cursor];
    if (next !== undefined) this.timer = setTimeout(() => this.pump(), Math.max(5, next.recv_ms - this.now()));
  }

  /** The full book now: the recorded snapshot with every change sent so far. */
  book(): { lastUpdateId: number; bids: [string, string][]; asks: [string, string][] } {
    const first = REST.depth[0]?.body;
    if (first === undefined) throw new Error('the fixture has no book snapshot');
    const sides = { b: new Map(first.bids), a: new Map(first.asks) };
    let last = first.lastUpdateId;
    for (const { frame } of FRAMES.slice(0, this.cursor)) {
      if (!frame.includes('@depth@100ms')) continue;
      const { data } = JSON.parse(frame) as { data: { u: number; b: [string, string][]; a: [string, string][] } };
      if (data.u <= last) continue;
      last = data.u;
      for (const side of ['b', 'a'] as const) {
        for (const [price, size] of data[side]) {
          if (Number(size) === 0) sides[side].delete(price);
          else sides[side].set(price, size);
        }
      }
    }
    const sorted = (side: Map<string, string>, sign: number) => [...side].sort((x, y) => sign * (Number(x[0]) - Number(y[0])));
    return { lastUpdateId: last, bids: sorted(sides.b, -1), asks: sorted(sides.a, 1) };
  }

  /** Drops every open connection, as a network blip would. */
  drop(): void {
    for (const s of this.sockets) {
      if (!s.open) continue;
      s.open = false;
      void s.route.close({ code: 1006, reason: 'network blip' }).catch(() => undefined);
    }
  }

  stop(): void {
    if (this.timer !== null) clearTimeout(this.timer);
  }
}

/**
 * Answers a Hyperliquid info request: the market lists (`perpDexs`, `metaAndAssetCtxs` of each
 * dex, `spotMetaAndAssetCtxs`), and `candles` for `candleSnapshot`. Dexes in `down` answer 503.
 */
function hyperliquidInfo(
  route: Route,
  candles: (req: { coin: string; interval: string; startTime: number; endTime: number }) => unknown[] = () => [],
  down: ReadonlySet<string> = new Set(),
): Promise<void> {
  if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { ...CORS, 'access-control-allow-headers': 'content-type' } });
  const body = JSON.parse(route.request().postData() ?? '{}') as { type?: string; dex?: string; req?: { coin: string; interval: string; startTime: number; endTime: number } };
  if (body.type === 'perpDexs') return route.fulfill({ headers: CORS, body: JSON.stringify(MARKETS.hyperliquid.perp_dexs) });
  const dex = body.type === 'metaAndAssetCtxs' ? MARKETS.hyperliquid.meta_and_asset_ctxs[body.dex ?? ''] : undefined;
  if (dex !== undefined && body.dex !== '' && !down.has(body.dex ?? '')) return route.fulfill({ headers: CORS, body: JSON.stringify(dex) });
  if (body.type === 'spotMetaAndAssetCtxs') return route.fulfill({ headers: CORS, body: JSON.stringify(MARKETS.hyperliquid.spot_meta_and_asset_ctxs) });
  if (body.type === 'candleSnapshot' && body.req !== undefined) return route.fulfill({ headers: CORS, body: JSON.stringify(candles(body.req)) });
  return route.fulfill({ status: 503, headers: CORS, body: '{}' });
}

/**
 * The recorded Hyperliquid BTC session as another coin streams it (a builder-dex perp such as
 * `xyz:XYZ100`), moved to the present: every venue time shifts by whole minutes so the
 * session starts within the next minute (Hyperliquid has no server clock to sync to), and the
 * frames follow on their recorded schedule from the first subscription.
 */
class HyperliquidReplay {
  readonly subscriptions: { type: string; coin: string }[] = [];
  readonly candleRequests: { coin: string; interval: string; startTime: number; endTime: number }[] = [];
  private readonly shift = Math.ceil((Date.now() - HL_REST.recv_ms) / 60_000) * 60_000;
  private readonly frames: Frame[];
  private readonly sockets: { route: WebSocketRoute; subs: Set<string>; open: boolean }[] = [];
  private started: number | null = null;
  private cursor = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  /** `down`: builder dexes whose market list requests fail. */
  constructor(
    readonly coin: string,
    private readonly down: ReadonlySet<string> = new Set(),
  ) {
    this.frames = HL_FRAMES.filter((f) => !f.frame.includes('"subscriptionResponse"')).map((f) => ({ recv_ms: f.recv_ms, frame: this.moved(f.frame) }));
  }

  private moved(frame: string): string {
    const message = JSON.parse(frame) as { channel: string; data: unknown };
    const d = message.data as Record<string, unknown> & { time?: number };
    if (message.channel === 'trades') for (const t of message.data as { coin: string; time: number }[]) Object.assign(t, { coin: this.coin, time: t.time + this.shift });
    else if (message.channel === 'bbo' || message.channel === 'l2Book') Object.assign(d, { coin: this.coin, time: (d.time ?? 0) + this.shift });
    else if (message.channel === 'l2') {
      const l2 = d as { s?: L2Book; u?: L2Diff; c?: string };
      if (l2.s !== undefined) Object.assign(l2.s, { coin: this.coin, time: l2.s.time + this.shift });
      const diff = l2.u ?? (l2.c === undefined ? null : (JSON.parse(inflateRawSync(Buffer.from(l2.c, 'base64')).toString()) as L2Diff));
      if (diff !== null) Object.assign(diff, { c: this.coin, t: diff.t + this.shift });
      if (l2.c !== undefined) l2.c = deflateRawSync(JSON.stringify(diff)).toString('base64');
    } else if (message.channel === 'candle') Object.assign(d, this.row(d as CandleRow));
    return JSON.stringify(message);
  }

  /** The book after every `l2` message sent so far, as a new subscriber gets it. */
  private book(): L2Book | null {
    let book: L2Book | null = null;
    for (const { frame } of this.frames.slice(0, this.cursor)) {
      if (!frame.startsWith('{"channel":"l2",')) continue;
      const { data } = JSON.parse(frame) as { data: { s?: L2Book; u?: L2Diff; c?: string } };
      if (data.s !== undefined) book = data.s;
      const diff = data.u ?? (data.c === undefined ? null : (JSON.parse(inflateRawSync(Buffer.from(data.c, 'base64')).toString()) as L2Diff));
      if (diff === null || book === null) continue;
      book = {
        ...book,
        time: diff.t,
        levels: book.levels.map((side, i) => {
          const added = (diff.l[i] ?? []).map(({ p, s }) => ({ px: p, sz: s, n: 1 }));
          const kept = side.filter((level, at) => !(diff.r[i] ?? []).includes(at) && !added.some((a) => a.px === level.px));
          return [...kept, ...added].sort((x, y) => (i === 0 ? -1 : 1) * (Number(x.px) - Number(y.px)));
        }),
      };
    }
    return book;
  }

  private row(r: CandleRow): CandleRow {
    return { ...r, s: this.coin, t: r.t + this.shift, T: r.T + this.shift };
  }

  async install(page: Page): Promise<void> {
    await page.route('https://api.hyperliquid.xyz/**', (route: Route) =>
      hyperliquidInfo(
        route,
        (req) => {
          this.candleRequests.push(req);
          return req.coin === this.coin ? HL_REST.rows.map((r) => this.row(r)).filter((r) => r.t >= req.startTime && r.t <= req.endTime) : [];
        },
        this.down,
      ),
    );
    await page.routeWebSocket(/^wss:\/\/api\.hyperliquid\.xyz/, (ws) => this.connect(ws));
  }

  private connect(route: WebSocketRoute): void {
    const socket = { route, subs: new Set<string>(), open: true };
    this.sockets.push(socket);
    route.onMessage((message) => {
      const request = JSON.parse(String(message)) as { method: string; subscription?: { type: string; coin?: string; c?: string } };
      if (request.method === 'ping') route.send('{"channel":"pong"}');
      if (request.method === 'subscribe' && request.subscription !== undefined) {
        const { type } = request.subscription;
        const coin = request.subscription.coin ?? request.subscription.c ?? '';
        this.subscriptions.push({ type, coin });
        route.send(JSON.stringify({ channel: 'subscriptionResponse', data: { method: 'subscribe', subscription: request.subscription } }));
        const book = type === 'l2' ? this.book() : null;
        if (book !== null) route.send(JSON.stringify({ channel: 'l2', data: { s: book } }));
        socket.subs.add(`${type} ${coin}`);
        this.started ??= Date.now();
        this.pump();
      }
    });
    route.onClose(() => {
      socket.open = false;
    });
  }

  private pump(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    const first = (this.frames[0] as Frame).recv_ms;
    const now = first + (Date.now() - (this.started ?? Date.now()));
    while (this.cursor < this.frames.length && (this.frames[this.cursor] as Frame).recv_ms <= now) {
      const { frame } = this.frames[this.cursor] as Frame;
      const channel = (JSON.parse(frame) as { channel: string }).channel;
      for (const s of this.sockets) if (s.open && [...s.subs].some((k) => k.startsWith(`${channel} `))) s.route.send(frame);
      this.cursor += 1;
    }
    const next = this.frames[this.cursor];
    if (next !== undefined) this.timer = setTimeout(() => this.pump(), Math.max(5, next.recv_ms - now));
  }

  stop(): void {
    if (this.timer !== null) clearTimeout(this.timer);
  }
}

test('live Binance feed: backfill, ticking candles, bar closes, lake persistence, paging, reconnect gap fill and live order flow', async ({ page }) => {
  test.setTimeout(150_000);
  await page.setViewportSize({ width: 1600, height: 1000 });
  const replay = new Replay();
  await replay.install(page);
  await page.goto('/');
  await expect(page.getByTestId('lake-status')).toContainText('Lake:', { timeout: 60_000 });

  // Off by default; switching it on points the active pane at BTCUSDT@binance 1m.
  const badge = page.getByTestId('live-badge');
  await expect(badge).toHaveAttribute('data-state', 'off');
  await page.getByTestId('live-toggle').click();
  await expect(page.getByTestId('live-toggle')).toHaveAttribute('aria-checked', 'true');

  // The REST backfill is charted at once, then the stream connects.
  await expect(page.getByTestId('status')).toContainText('BTCUSDT@binance 1m', { timeout: 30_000 });
  await expect(badge).toHaveAttribute('data-state', 'live', { timeout: 15_000 });
  await expect(page.getByTestId('live-latency')).toHaveText(/^\d+ ms$/);
  const first = replay.klineQueries[0];
  expect(first?.get('symbol')).toBe('BTCUSDT');
  expect(first?.get('interval')).toBe('1m');
  expect(first?.get('limit')).toBe('1000');
  // The client asks for wss://data-stream.binance.vision:443/...; the browser drops the default port.
  expect(replay.sockets[0]?.route.url()).toBe('wss://data-stream.binance.vision/stream?streams=btcusdt@aggTrade/btcusdt@bookTicker/btcusdt@kline_1m');

  // Every trade ticks the forming candle (batched per frame) and flashes the live price line.
  const pane = page.getByTestId('chart-pane').first();
  await expect(pane).toHaveAttribute('data-live', 'on');
  await expect.poll(async () => Number(await pane.getAttribute('data-live-updates')), { timeout: 15_000 }).toBeGreaterThan(20);
  await expect(pane).toHaveAttribute('data-live-flash', /^(up|down)$/);
  await expect(page.getByTestId('live-price')).toHaveText(/^9\d,\d{3}\.\d+$/);
  const closeBefore = await pane.getAttribute('data-live-close');
  await expect.poll(async () => pane.getAttribute('data-live-close'), { timeout: 15_000 }).not.toBe(closeBefore);

  // The 20:58 bar closes about 20 s in (its final kline): it and the backfill are saved to the lake, with every trade.
  const formingAtStart = Number(await pane.getAttribute('data-live-open'));
  await expect.poll(async () => Number(await pane.getAttribute('data-live-open')), { timeout: 40_000 }).toBeGreaterThan(formingAtStart);
  const persisted = page.getByTestId('live-persisted');
  await expect.poll(async () => Number(await persisted.getAttribute('data-bars')), { timeout: 15_000 }).toBeGreaterThanOrEqual(REST['1m'].rows.length);
  await expect(page.getByTestId('lake-status')).toContainText(/Lake: [1-9]\d* bars/);
  expect(Number(await persisted.getAttribute('data-ticks'))).toBeGreaterThan(50);
  await page.screenshot({ path: `${SCREENSHOT_DIR}/live-chart.png` });

  // Live order flow: the panel subscribes the book and computes footprint, CVD and the DOM ladder from the tape.
  await page.getByTestId('panel-orderflow').click();
  await expect(page.getByTestId('orderflow-live')).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => replay.sockets.some((s) => s.streams.has('btcusdt@depth@100ms')), { timeout: 10_000 }).toBe(true);
  // The tape has run since Live came on: the footprint covers minutes of trades at once.
  const tradesOnTape = async () => Number(/^(\d+) trades/.exec((await page.getByTestId('orderflow-summary').textContent()) ?? '')?.[1] ?? 0);
  await expect.poll(tradesOnTape, { timeout: 15_000 }).toBeGreaterThan(50);
  await expect(page.getByTestId('orderflow-summary')).toContainText(/trades → [2-9]\d* bars/);
  await expect(page.getByTestId('dom-panel')).not.toContainText('Import book updates', { timeout: 15_000 });
  await expect(page.getByTestId('dom-panel')).toContainText(/Bid 9\d,\d{3}\.\d+/, { timeout: 15_000 });
  await expect.poll(async () => Number(await persisted.getAttribute('data-book')), { timeout: 15_000 }).toBeGreaterThan(0);
  // The ladder follows the market until it is taken back in time, and returns to it.
  await expect(page.getByTestId('dom-state')).toHaveAttribute('data-state', 'live');
  await page.getByTestId('dom-rewind').click();
  await expect(page.getByTestId('dom-slider')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId('dom-ladder')).toHaveAttribute('data-rows', /^[1-9]\d+$/);
  await page.getByTestId('orderflow-follow').click();
  await expect(page.getByTestId('dom-rewind')).toBeVisible();
  await page.screenshot({ path: `${SCREENSHOT_DIR}/live-orderflow.png` });

  // The order book: one snapshot asked for, every level behind it, the venue's own best prices.
  await page.getByTestId('panel-book').click();
  const book = page.getByTestId('order-book-canvas');
  await expect(page.getByTestId('order-book-state')).toHaveAttribute('data-state', 'live', { timeout: 15_000 });
  await expect.poll(async () => Number(await book.getAttribute('data-levels')), { timeout: 10_000 }).toBeGreaterThan(100);
  await expect(book).toHaveAttribute('data-resyncs', '0');
  // It is painted as the book changes (about ten times a second), not on a timer.
  const paints = Number(await book.getAttribute('data-paints'));
  await expect.poll(async () => Number(await book.getAttribute('data-paints')) - paints, { timeout: 5_000 }).toBeGreaterThan(20);
  // What it shows is the venue's book at that moment: no crossed prices, both on the fixture's book.
  const [bid, ask] = await book.evaluate((el: HTMLElement) => [Number(el.dataset.bestBid), Number(el.dataset.bestAsk)]);
  expect(bid).toBeLessThan(ask as number);
  const venue = replay.book();
  expect(Math.abs((bid as number) - Number(venue.bids[0]?.[0]))).toBeLessThan(5);
  // Coarser rows gather the same book.
  await page.getByTestId('order-book-step').click();
  await page.getByTestId('order-book-step-0.05').click();
  await expect(page.getByTestId('order-book-step')).toHaveText('0.05');
  await page.screenshot({ path: `${SCREENSHOT_DIR}/live-order-book.png` });
  await page.getByTestId('panel-book').click();

  // The 29 backfilled bars did not fill the view, so the chart already paged back once
  // (endTime = oldest - 1); scrolling (zooming) out past the first bar pages again.
  const endTimes = () => replay.klineQueries.filter((q) => q.has('endTime')).map((q) => Number(q.get('endTime')));
  expect(endTimes()[0]).toBe((REST['1m'].rows[0] as [number])[0] - 1);
  const barsShown = async () => Number(/^(\d+) bars/.exec((await page.getByTestId('status').textContent()) ?? '')?.[1] ?? 0);
  const before = await barsShown();
  const pagesBefore = endTimes().length;
  const box = await page.getByTestId('chart-surface').first().boundingBox();
  if (box === null) throw new Error('no chart surface');
  // Zoom out (wheel) and drag the chart to the right (back in time) until it asks for more.
  for (let i = 0; i < 30 && (await barsShown()) === before; i += 1) {
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    for (let k = 0; k < 4; k += 1) await page.mouse.wheel(0, 500);
    await page.mouse.move(box.x + 100, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width - 150, box.y + box.height / 2, { steps: 8 });
    await page.mouse.up();
    await page.waitForTimeout(100);
  }
  await expect.poll(barsShown, { timeout: 15_000 }).toBeGreaterThan(before);
  const pages = endTimes();
  expect(pages.length).toBeGreaterThan(pagesBefore);
  // The first page brought 1,000 bars: the next one ends just before them.
  expect(pages[pagesBefore]).toBe((pages[0] as number) - 1_000 * 60_000);

  // A dropped socket reconnects with backoff and fills the gap over REST from the newest closed bar.
  replay.drop();
  await expect(badge).toHaveAttribute('data-state', 'reconnecting', { timeout: 10_000 });
  await expect(badge).toHaveAttribute('data-state', 'live', { timeout: 20_000 });
  await expect.poll(() => replay.klineQueries.some((q) => q.has('startTime')), { timeout: 10_000 }).toBe(true);
  expect(replay.sockets.length).toBeGreaterThanOrEqual(2);

  // Live off: the chart stays on the cached bars.
  await page.getByTestId('live-toggle').click();
  await expect(badge).toHaveAttribute('data-state', 'off');
  await expect(page.getByTestId('status')).toContainText('BTCUSDT@binance 1m');
  replay.stop();
});

test('an own script runs on as prices come in, and rings while a bar trades', async ({ page }) => {
  test.setTimeout(90_000);
  const replay = new Replay();
  await replay.install(page);
  await page.goto('/');
  await expect(page.getByTestId('lake-status')).toContainText('Lake:', { timeout: 60_000 });
  await page.getByTestId('live-toggle').click();
  await expect(page.getByTestId('live-badge')).toHaveAttribute('data-state', 'live', { timeout: 30_000 });
  await openPanel(page, 'scripts');
  const source = '//@version=6\nindicator("Ticks", overlay = true)\nplot(close, "Last")\nalertcondition(true, "Traded", "{{ticker}} trades")';
  await page.getByTestId('script-file').setInputFiles({ name: 'ticks.pine', mimeType: 'text/plain', buffer: Buffer.from(source) });
  await page.getByTestId('script-apply').click();
  const legend = page.getByTestId('legend-indicator');
  await expect(legend).toHaveText(/^Ticks\s*9\d,\d{3}\.\d+$/);

  // The value follows the bar that trades, run after run.
  const seen = new Set<string>();
  await expect.poll(async () => seen.add(await legend.innerText()).size, { timeout: 20_000 }).toBeGreaterThan(3);
  const pane = page.getByTestId('chart-pane').first();
  await expect
    .poll(async () => Math.abs(Number((await legend.innerText()).replace(/[^\d.]/g, '')) - Number(await pane.getAttribute('data-live-close'))), { timeout: 10_000 })
    .toBeLessThan(20);

  // "At once": the next bar rings as it opens, long before it closes.
  await legend.hover();
  await page.getByTestId('legend-indicator-settings').click();
  await page.getByTestId('settings-tab-alerts').click();
  await page.getByTestId('script-alert').selectOption('now');
  await page.getByTestId('settings-done').click();
  await expect(page.getByTestId('script-toast')).toHaveCount(0);
  const open = Number(await pane.getAttribute('data-live-open'));
  await expect(page.getByTestId('script-toast')).toHaveText('BTCUSDT 1m: BTCUSDT trades', { timeout: 65_000 });
  expect(Number(await pane.getAttribute('data-live-open'))).toBeGreaterThan(open);
  replay.stop();
});

test('bid and ask lines follow the stream, and the price label can name the market and its change', async ({ page }) => {
  test.setTimeout(90_000);
  const replay = new Replay();
  await replay.install(page);
  await page.goto('/');
  await expect(page.getByTestId('lake-status')).toContainText('Lake:', { timeout: 60_000 });
  await page.getByTestId('live-toggle').click();
  await expect(page.getByTestId('live-badge')).toHaveAttribute('data-state', 'live', { timeout: 30_000 });
  const pane = page.getByTestId('chart-pane').first();
  await expect(pane).not.toHaveAttribute('data-bid-ask');
  await expect(pane).toHaveAttribute('data-live-title', '');

  await page.getByTestId('chart-surface').first().click({ button: 'right', position: { x: 420, y: 260 } });
  await page.getByTestId('menu-chart-settings').click();
  await page.getByTestId('settings-section-scales').click();
  for (const key of ['bidAsk', 'nameLabel', 'percentLabel']) await page.getByTestId(`setting-${key}`).click();
  await page.getByTestId('chart-settings').getByRole('button', { name: 'Done' }).click();

  await expect(pane).toHaveAttribute('data-live-title', /^BTCUSDT  [+−]\d+\.\d\d%$/);
  const quotes = async () => ((await pane.getAttribute('data-bid-ask')) ?? '').split(' ').map(Number);
  await expect.poll(async () => (await quotes()).filter((price) => price > 90_000).length).toBe(2);
  const before = await quotes();
  expect(before[0]).toBeLessThan(before[1] as number);
  await expect.poll(quotes, { timeout: 15_000 }).not.toEqual(before);
  await page.screenshot({ path: `${SCREENSHOT_DIR}/live-bid-ask.png` });

  // Without the stream there is nothing to quote: the lines go rather than stand at an old price.
  await page.getByTestId('live-toggle').click();
  await expect.poll(async () => ((await pane.getAttribute('data-bid-ask')) ?? '').trim()).toBe('');
  replay.stop();
});

test('the live controls and badge follow the active chart', async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1600, height: 1000 });
  const replay = new Replay();
  await replay.install(page);
  // Hyperliquid answers nothing here: a chart on it can connect but never goes live.
  await page.route('https://api.hyperliquid.xyz/**', (route: Route) => route.fulfill({ status: 503, headers: CORS, body: '{}' }));
  await page.routeWebSocket(/^wss:\/\/api\.hyperliquid\.xyz/, (ws) => {
    void ws.close({ code: 1013, reason: 'try again later' }).catch(() => undefined);
  });
  await page.goto('/');
  await expect(page.getByTestId('lake-status')).toContainText('Lake:', { timeout: 60_000 });

  const badge = page.getByTestId('live-badge');
  const symbol = activeSymbol(page);
  await page.getByTestId('live-toggle').click();
  await expect(badge).toHaveAttribute('data-state', 'live', { timeout: 30_000 });
  await expect(symbol).toHaveAttribute('data-instrument', 'BTCUSDT@binance');

  // In the interval menu every interval that moves with the market has a green dot, those built from another one too.
  const dot = (tf: string) => page.getByTestId(`timeframe-option-${tf}`);
  await page.getByTestId('timeframe-button').click();
  for (const tf of ['1s', '1m', '45m', '3h', '1M', '12M']) await expect(dot(tf)).toHaveAttribute('data-live', 'true');
  await page.screenshot({ path: `${SCREENSHOT_DIR}/interval-menu-live.png` });
  await page.keyboard.press('Escape');
  // With Live off they turn grey, and what only the stream could show cannot be chosen.
  await page.getByTestId('live-toggle').click();
  await page.getByTestId('timeframe-button').click();
  await expect(dot('5m')).toHaveAttribute('data-live', 'false');
  await expect(page.locator('[data-interval][data-live=true]')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.getByTestId('live-toggle').click();
  await expect(badge).toHaveAttribute('data-state', 'live', { timeout: 30_000 });

  // Picking the Hyperliquid perp in the watchlist moves the active chart there; that venue cannot
  // connect, so the badge leaves Live.
  await page.locator('[data-testid="watchlist-row"][data-instrument="BTC@hyperliquid"]').click();
  await expect(symbol).toHaveAttribute('data-instrument', 'BTC@hyperliquid');
  await expect(badge).toHaveAttribute('data-state', /^(connecting|reconnecting)$/, { timeout: 15_000 });

  // The symbol search goes back to Binance, which still streams: the badge follows the chart
  // (it once kept describing Hyperliquid and stayed yellow).
  await pickSymbol(page, 'BTCUSDT@binance');
  await expect(symbol).toHaveAttribute('data-instrument', 'BTCUSDT@binance');
  await expect(page.getByTestId('timeframe-button')).toHaveAttribute('data-timeframe', '1m');
  await expect(badge).toHaveAttribute('data-state', 'live', { timeout: 20_000 });
  await expect(page.getByTestId('live-latency')).toHaveText(/^\d+ ms$/);
  replay.stop();
});

test('the market browser lists every market, searches them and opens one live', async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1600, height: 1000 });
  const replay = new Replay();
  await replay.install(page);
  // Hyperliquid answers its market lists (allPerpMetas, spotMetaAndAssetCtxs) and nothing else here.
  await page.route('https://api.hyperliquid.xyz/**', (route: Route) => hyperliquidInfo(route));
  await page.routeWebSocket(/^wss:\/\/api\.hyperliquid\.xyz/, (ws) => {
    void ws.close({ code: 1013, reason: 'try again later' }).catch(() => undefined);
  });
  await page.goto('/');
  await expect(page.getByTestId('lake-status')).toContainText('Lake:', { timeout: 60_000 });

  // Live is off: opening the browser still loads every Binance spot market, by 24 h dollar volume.
  await page.getByTestId('live-markets').click();
  const browser = page.getByTestId('market-browser');
  await expect(browser).toBeVisible();
  await expect(page.getByTestId('market-venue-binance')).toHaveAttribute('aria-pressed', 'true');
  const count = page.getByTestId('market-count');
  await expect(count).toHaveAttribute('data-total', String(MARKETS.truth.binance.length), { timeout: 15_000 });
  const rows = page.getByTestId('market-row');
  await expect(rows).toHaveCount(MARKETS.truth.binance.length);
  await expect(rows.first()).toHaveAttribute('data-symbol', MARKETS.truth.binance[0]?.symbol ?? '');
  // Halted, spot-disabled, delisted and non-ASCII symbols are not offered.
  for (const gone of ['LUNAUSDT', 'OLDBTC', 'MARGINUSDT', 'GONEUSDT']) await expect(browser.locator(`[data-symbol="${gone}"]`)).toHaveCount(0);

  // Search by base asset: every PEPE pair, in volume order.
  const search = page.getByTestId('market-search');
  await search.fill('pepe');
  const pepe = MARKETS.truth.binance.filter((m) => m.base === 'PEPE').map((m) => m.symbol);
  expect(pepe.length).toBeGreaterThan(1);
  await expect.poll(async () => rows.evaluateAll((els) => els.map((e) => e.getAttribute('data-symbol')))).toEqual(pepe);
  // Quote filter: only the BTC-quoted pairs.
  await search.fill('');
  await page.getByTestId('market-quote').selectOption('BTC');
  const inBtc = MARKETS.truth.binance.filter((m) => m.quote === 'BTC').map((m) => m.symbol);
  await expect.poll(async () => rows.evaluateAll((els) => els.map((e) => e.getAttribute('data-symbol')))).toEqual(inBtc);
  await page.getByTestId('market-quote').selectOption('all');

  // Hyperliquid perps on every perp dex: listed coins with funding, open interest and leverage (the delisted coins are gone).
  await page.getByTestId('market-venue-hyperliquid').click();
  await expect(count).toHaveAttribute('data-total', String(MARKETS.truth.hyperliquid.length), { timeout: 15_000 });
  await expect(rows.first()).toHaveAttribute('data-symbol', MARKETS.truth.hyperliquid[0]?.symbol ?? '');
  for (const gone of ['LUNA', 'xyz:OLD']) await expect(browser.locator(`[data-symbol="${gone}"]`)).toHaveCount(0);
  await expect(browser).toContainText('Funding /h');
  // The index perps answer to the futures tickers and index names.
  await search.fill('nq');
  await expect(rows.first()).toHaveAttribute('data-symbol', 'xyz:XYZ100');
  await expect(rows.first().getByTestId('market-title')).toContainText('Nasdaq-100');
  await search.fill('S&P 500');
  await expect(rows.first()).toHaveAttribute('data-symbol', 'xyz:SP500');
  await search.fill('');
  // The dex filter: the builder dex xyz lists stocks, indices and commodities.
  await page.getByTestId('market-dex').selectOption('xyz');
  const onXyz = MARKETS.truth.hyperliquid.filter((m) => m.dex === 'xyz').map((m) => m.symbol);
  expect(onXyz).toEqual(expect.arrayContaining(['xyz:SP500', 'xyz:XYZ100']));
  await expect.poll(async () => rows.evaluateAll((els) => els.map((e) => e.getAttribute('data-symbol')))).toEqual(onXyz);
  await page.screenshot({ path: `${SCREENSHOT_DIR}/live-index-perps.png` });
  await page.getByTestId('market-dex').selectOption('all');
  const kpepe = browser.locator('[data-symbol="kPEPE"]');
  await kpepe.getByTestId('market-star').click();
  await expect(kpepe.getByTestId('market-star')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-testid="watchlist-row"][data-instrument="kPEPE@hyperliquid"]')).toHaveCount(1);
  await page.screenshot({ path: `${SCREENSHOT_DIR}/live-markets.png` });

  // Back to Binance: Enter on a search opens the best match on the chart and switches Live on.
  await page.getByTestId('market-venue-binance').click();
  await search.fill('ethusdt');
  await expect(rows.first()).toHaveAttribute('data-symbol', 'ETHUSDT');
  await search.press('Enter');
  await expect(browser).toBeHidden();
  await expect(page.getByTestId('live-toggle')).toHaveAttribute('aria-checked', 'true');
  await expect(activeSymbol(page)).toHaveAttribute('data-instrument', 'ETHUSDT@binance');
  await expect.poll(() => replay.klineQueries.some((q) => q.get('symbol') === 'ETHUSDT'), { timeout: 15_000 }).toBe(true);
  // The symbol search finds every listed market, not only the defaults: the last pair by volume.
  const quietest = MARKETS.truth.binance.at(-1)?.symbol ?? '';
  await page.getByTestId('symbol-search').click();
  await page.getByTestId('symbol-source-binance').click();
  await page.getByTestId('symbol-search-input').fill(quietest);
  await expect(page.locator(`[data-testid="symbol-option"][data-instrument="${quietest}@binance"]`)).toHaveCount(1);
  await page.keyboard.press('Escape');
  replay.stop();
});

test('an index perp on a Hyperliquid builder dex streams live from the market browser', async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1600, height: 1000 });
  const binance = new Replay();
  await binance.install(page);
  // The abc dex does not answer its market list: the other dexes are listed and abc is named.
  const replay = new HyperliquidReplay('xyz:XYZ100', new Set(['abc']));
  await replay.install(page);
  await page.goto('/');
  await expect(page.getByTestId('lake-status')).toContainText('Lake:', { timeout: 60_000 });

  // Search NQ on the Hyperliquid tab and press Enter: the Nasdaq-100 perp opens and Live comes on.
  await page.getByTestId('live-markets').click();
  await page.getByTestId('market-venue-hyperliquid').click();
  const listed = MARKETS.truth.hyperliquid.filter((t) => !t.symbol.startsWith('abc:'));
  await expect(page.getByTestId('market-count')).toHaveAttribute('data-total', String(listed.length), { timeout: 15_000 });
  await expect(page.getByTestId('market-unavailable')).toHaveText('Dex not loaded: abc');
  await expect(page.getByTestId('market-error')).toHaveCount(0);
  const search = page.getByTestId('market-search');
  await search.fill('NQ');
  await expect(page.getByTestId('market-row').first()).toHaveAttribute('data-symbol', 'xyz:XYZ100');
  await search.press('Enter');
  await expect(page.getByTestId('market-browser')).toBeHidden();
  await expect(page.getByTestId('live-toggle')).toHaveAttribute('aria-checked', 'true');
  await expect(activeSymbol(page)).toHaveAttribute('data-instrument', 'xyz:XYZ100@hyperliquid');
  await expect(page.getByTestId('status')).toContainText('xyz:XYZ100@hyperliquid 1m', { timeout: 30_000 });

  // The backfill and every subscription carry the full builder-dex name.
  await expect.poll(() => replay.candleRequests.some((r) => r.coin === 'xyz:XYZ100' && r.interval === '1m'), { timeout: 15_000 }).toBe(true);
  await expect.poll(() => replay.subscriptions.map((s) => s.type).sort(), { timeout: 15_000 }).toEqual(expect.arrayContaining(['bbo', 'candle', 'trades']));
  expect(replay.subscriptions.every((s) => s.coin === 'xyz:XYZ100')).toBe(true);
  const badge = page.getByTestId('live-badge');
  await expect(badge).toHaveAttribute('data-state', 'live', { timeout: 20_000 });

  // Trades tick the chart, and the bars land in the lake under the builder-dex symbol.
  const pane = page.getByTestId('chart-pane').first();
  await expect(pane).toHaveAttribute('data-live', 'on');
  await expect.poll(async () => Number(await pane.getAttribute('data-live-updates')), { timeout: 20_000 }).toBeGreaterThan(10);
  await expect(page.getByTestId('live-price')).toHaveText(/^[\d,]+(\.\d+)?$/);
  const persisted = page.getByTestId('live-persisted');
  await expect.poll(async () => Number(await persisted.getAttribute('data-bars')), { timeout: 20_000 }).toBeGreaterThanOrEqual(HL_REST.rows.length - 1);
  // The streamed perp is a chartable series like any other.
  await page.getByTestId('symbol-search').click();
  await page.getByTestId('symbol-source-lake').click();
  await expect(page.locator('[data-testid="symbol-option"][data-instrument="xyz:XYZ100@hyperliquid"]')).toHaveCount(1);
  await page.keyboard.press('Escape');
  replay.stop();
  binance.stop();
});
