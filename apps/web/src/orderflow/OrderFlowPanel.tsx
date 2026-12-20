import {
  absorption,
  bookSnapshots,
  classifyTrades,
  deltaBars,
  footprint,
  icebergs,
  prevailingQuotes,
  tradeProfile,
  type FootprintConfig,
} from '@quantterminal/quant-wasm';
import { OrderFlowStore, type BookColumns, type DataLake, type TradeColumns } from '@quantterminal/sdk';
import { Upload } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type ChangeEvent } from 'react';

import type { LiveTapeSource } from '../live/useLiveFeed.ts';
import { DomLadder } from './DomLadder.tsx';
import { FootprintChart } from './FootprintChart.tsx';
import { inferTickSize, parseBookFile, parseTicksJson, snapshotTimes } from './model.ts';

interface Props {
  lake: DataLake | null;
  coreReady: boolean;
  /** After a write: make it durable. */
  onWritten: () => void;
  /** The live market's rolling tape (trades and book), when Live is on. */
  live?: LiveTapeSource | null;
}

interface Market {
  symbol: string;
  venue: string;
  trades: number;
  book: number;
}

interface Tape {
  key: string;
  trades: TradeColumns;
  book: BookColumns;
}

const TIMEFRAMES = [
  ['15s', 15_000],
  ['30s', 30_000],
  ['1m', 60_000],
  ['5m', 300_000],
  ['15m', 900_000],
] as const;
const TICK_IMPORT = '.csv,.csv.gz,.parquet,.arrow,.arrows,.ipc,.feather,.json';
/** Market value of the live tape in the market picker. */
const LIVE_PREFIX = 'live:';
/** How often the live footprint, CVD and ladder are recomputed. */
const LIVE_REFRESH_MS = 1_000;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

const CONTROL = 'h-7 rounded border border-panel-edge bg-panel px-1.5';
const NUMBER = 'h-6 rounded border border-panel-edge bg-panel px-1 text-ink tnum';

/**
 * The order flow workspace: footprint candles with imbalances and stacked zones, CVD, the
 * composite profile and the DOM ladder, computed by the Rust core over ticks and level-2 book
 * updates stored in the browser lake. Aggressor sides come from the feed, or from the Lee-Ready
 * rule against the replayed book.
 */
export function OrderFlowPanel({ lake, coreReady, onWritten, live = null }: Props) {
  const [store, setStore] = useState<OrderFlowStore | null>(null);
  const [markets, setMarkets] = useState<Market[]>([]);
  const [market, setMarket] = useState<string>('');
  const [tape, setTape] = useState<Tape | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [timeframeMs, setTimeframeMs] = useState(60_000);
  const [rowTicks, setRowTicks] = useState(1);
  const [imbalance, setImbalance] = useState<FootprintConfig['imbalance']>('diagonal');
  const [ratio, setRatio] = useState(3);
  const [minVolume, setMinVolume] = useState(0);
  const [stacked, setStacked] = useState(3);
  const [sides, setSides] = useState<'feed' | 'lee-ready'>('feed');
  const [showZones, setShowZones] = useState(true);
  const [showProfile, setShowProfile] = useState(true);
  const [timeMs, setTimeMs] = useState(0);
  const [version, setVersion] = useState(0);
  const [follow, setFollow] = useState(true);
  const liveValue = live === null ? null : `${LIVE_PREFIX}${live.market}`;
  const showingLive = liveValue !== null && market === liveValue;

  // A live tape appearing takes over the panel; it goes back to stored ticks when Live stops.
  useEffect(() => {
    if (liveValue !== null) {
      setMarket(liveValue);
      setFollow(true);
    } else {
      setMarket((current) => (current.startsWith(LIVE_PREFIX) ? '' : current));
    }
  }, [liveValue]);

  useEffect(() => {
    if (!showingLive || live === null) return undefined;
    let seen = -1;
    const refresh = () => {
      const changes = live.changes();
      if (changes === seen) return;
      seen = changes;
      const trades = live.trades();
      setTape({ key: `${LIVE_PREFIX}${live.market}#${changes}`, trades, book: live.book() });
      if (follow) setTimeMs(trades.tsMs[trades.tsMs.length - 1] ?? 0);
    };
    refresh();
    const timer = window.setInterval(refresh, LIVE_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [showingLive, live, follow]);

  useEffect(() => {
    if (lake === null) return undefined;
    let live = true;
    OrderFlowStore.open(lake.engine)
      .then((s) => live && setStore(s))
      .catch((e: unknown) => live && setError(message(e)));
    return () => {
      live = false;
    };
  }, [lake]);

  useEffect(() => {
    if (store === null) return undefined;
    let live = true;
    (async () => {
      const ticks = await store.engine.query('SELECT symbol, venue, count(*) AS n FROM normalized_ticks GROUP BY ALL ORDER BY n DESC, symbol');
      const books = await store.engine.query('SELECT symbol, venue, count(*) AS n FROM book_updates GROUP BY ALL');
      const bookCount = new Map(books.map((r) => [`${String(r.symbol)}@${String(r.venue)}`, Number(r.n)]));
      const list = ticks.map((r) => ({
        symbol: String(r.symbol),
        venue: String(r.venue),
        trades: Number(r.n),
        book: bookCount.get(`${String(r.symbol)}@${String(r.venue)}`) ?? 0,
      }));
      if (!live) return;
      setMarkets(list);
      setMarket((current) =>
        current.startsWith(LIVE_PREFIX) || list.some((m) => `${m.symbol}@${m.venue}` === current) ? current : list[0] ? `${list[0].symbol}@${list[0].venue}` : '',
      );
    })().catch((e: unknown) => live && setError(message(e)));
    return () => {
      live = false;
    };
  }, [store, version]);

  useEffect(() => {
    if (store === null || market === '' || market.startsWith(LIVE_PREFIX)) return undefined;
    let live = true;
    const [symbol = '', venue = ''] = market.split('@');
    Promise.all([store.trades(symbol, venue), store.book(symbol, venue)])
      .then(([trades, book]) => {
        if (!live) return;
        setTape({ key: `${market}#${version}`, trades, book });
        setTimeMs(trades.tsMs[trades.tsMs.length - 1] ?? 0);
      })
      .catch((e: unknown) => live && setError(message(e)));
    return () => {
      live = false;
    };
  }, [store, market, version]);

  const tickSize = useMemo(() => {
    if (tape === null) return null;
    const sample = new Float64Array(Math.min(tape.trades.price.length, 20_000) + Math.min(tape.book.price.length, 20_000));
    sample.set(tape.trades.price.subarray(0, 20_000));
    sample.set(tape.book.price.subarray(0, 20_000), Math.min(tape.trades.price.length, 20_000));
    return inferTickSize(sample);
  }, [tape]);

  /** Trades with the chosen aggressor sides, and how often Lee-Ready agrees with the feed. */
  const classified = useMemo(() => {
    if (tape === null || tickSize === null || !coreReady) return null;
    if (sides === 'feed' || tape.book.tsMs.length === 0) return { trades: tape.trades, agreement: null };
    const quotes = prevailingQuotes(tape.book, tickSize, tape.trades.tsMs);
    const result = classifyTrades(tape.trades.price, {
      bid: quotes.bid.map((b) => b ?? Number.NaN),
      ask: quotes.ask.map((a) => a ?? Number.NaN),
    });
    const side = Float64Array.from(result.side);
    let agree = 0;
    for (let i = 0; i < side.length; i++) if (side[i] === tape.trades.side[i]) agree++;
    return { trades: { ...tape.trades, side }, agreement: side.length > 0 ? agree / side.length : null };
  }, [tape, tickSize, sides, coreReady]);

  const analysis = useMemo(() => {
    if (classified === null || tickSize === null || tape === null || tape.trades.tsMs.length === 0) return null;
    const trades = classified.trades;
    const started = performance.now();
    try {
      const fp = footprint(trades, tickSize, {
        timeframe_ms: timeframeMs,
        row_ticks: rowTicks,
        imbalance,
        imbalance_ratio: ratio,
        min_imbalance_volume: minVolume,
        stacked_rows: stacked,
      });
      const delta = deltaBars(trades, timeframeMs);
      const profile = tradeProfile(trades, tickSize, rowTicks, 0.7);
      const start = trades.tsMs[0] ?? 0;
      const end = trades.tsMs[trades.tsMs.length - 1] ?? start;
      const hasBook = tape.book.tsMs.length > 0;
      const snapshots = hasBook ? bookSnapshots(tape.book, tickSize, snapshotTimes(Math.min(start, tape.book.tsMs[0] ?? start), end, 250), 40) : [];
      const ice = hasBook ? icebergs(tape.book, trades, tickSize) : [];
      const absorbed = absorption(trades, tickSize);
      return { fp, delta, profile, snapshots, ice, absorbed, start, end, ms: performance.now() - started, error: null };
    } catch (e) {
      return { error: message(e) };
    }
  }, [classified, tickSize, tape, timeframeMs, rowTicks, imbalance, ratio, minVolume, stacked]);

  const onTime = useCallback((ms: number) => {
    setTimeMs(ms);
    setFollow(false);
  }, []);

  async function importTicks(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (file === undefined || lake === null) return;
    setError(null);
    try {
      const count = /\.json$/i.test(file.name)
        ? await lake.ingest('NormalizedTick', parseTicksJson(file.name, await file.text()))
        : await lake.importFile('NormalizedTick', new Uint8Array(await file.arrayBuffer()), { fileName: file.name });
      setNote(`Imported ${count} ticks from ${file.name}`);
      onWritten();
      setVersion((v) => v + 1);
    } catch (e) {
      setError(message(e));
    }
  }

  async function importBook(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (file === undefined || store === null) return;
    setError(null);
    try {
      const count = await store.ingestBook(parseBookFile(file.name, await file.text()));
      setNote(`Imported ${count} book updates from ${file.name}`);
      onWritten();
      setVersion((v) => v + 1);
    } catch (e) {
      setError(message(e));
    }
  }

  const selected = markets.find((m) => `${m.symbol}@${m.venue}` === market);
  const ok = analysis !== null && analysis.error === null ? analysis : null;
  return (
    <div data-testid="orderflow-panel" className="flex h-full min-h-0 flex-col gap-2 p-3 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <select data-testid="orderflow-market" aria-label="Market" className={`${CONTROL} max-w-[16rem] font-medium`} value={market} onChange={(e) => setMarket(e.target.value)}>
          {liveValue !== null && <option value={liveValue}>● LIVE {live?.market}</option>}
          {markets.length === 0 && liveValue === null && <option value="">No ticks in the lake</option>}
          {markets.map((m) => (
            <option key={`${m.symbol}@${m.venue}`} value={`${m.symbol}@${m.venue}`}>
              {m.symbol}@{m.venue} ({m.trades} trades, {m.book} book rows)
            </option>
          ))}
        </select>
        <select data-testid="orderflow-timeframe" aria-label="Footprint timeframe" className={CONTROL} value={timeframeMs} onChange={(e) => setTimeframeMs(Number(e.target.value))}>
          {TIMEFRAMES.map(([label, ms]) => (
            <option key={ms} value={ms}>
              {label}
            </option>
          ))}
        </select>
        {showingLive && (
          <span data-testid="orderflow-live" className="flex items-center gap-1.5 text-up">
            <span className="size-1.5 rounded-full bg-up" />
            Live tape, last 5 minutes
            {!follow && (
              <button type="button" data-testid="orderflow-follow" className="rounded border border-panel-edge px-1.5 text-ink hover:bg-panel-edge" onClick={() => setFollow(true)}>
                Follow live
              </button>
            )}
          </span>
        )}
        <span className="ml-auto flex items-center gap-1.5">
          <label className={`${CONTROL} flex items-center gap-1.5 ${lake === null ? 'opacity-50' : 'cursor-pointer hover:bg-panel-edge'}`}>
            <Upload className="size-3.5 text-ink-muted" />
            Ticks
            <input data-testid="orderflow-ticks-input" type="file" accept={TICK_IMPORT} className="hidden" disabled={lake === null} onChange={importTicks} />
          </label>
          <label className={`${CONTROL} flex items-center gap-1.5 ${store === null ? 'opacity-50' : 'cursor-pointer hover:bg-panel-edge'}`}>
            <Upload className="size-3.5 text-ink-muted" />
            Book updates
            <input data-testid="orderflow-book-input" type="file" accept=".csv,.json" className="hidden" disabled={store === null} onChange={importBook} />
          </label>
        </span>
      </div>
      <div className="-mx-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 border-y border-panel-edge bg-panel-raised/40 px-3 py-1.5 whitespace-nowrap text-ink-muted">
        <label className="flex shrink-0 items-center gap-1">
          Rows of
          <input data-testid="orderflow-row-ticks" type="number" min={1} max={1000} className={`${NUMBER} w-12`} value={rowTicks} onChange={(e) => setRowTicks(Math.max(1, Math.round(Number(e.target.value) || 1)))} />
          ticks{tickSize !== null && ` (${tickSize})`}
        </label>
        <span className="h-4 w-px shrink-0 bg-panel-edge" />
        <select data-testid="orderflow-imbalance" aria-label="Imbalance" className={`${CONTROL} shrink-0 text-ink`} value={imbalance} onChange={(e) => setImbalance(e.target.value as FootprintConfig['imbalance'])}>
          <option value="diagonal">Diagonal imbalances</option>
          <option value="horizontal">Horizontal imbalances</option>
        </select>
        <label className="flex shrink-0 items-center gap-1">
          Ratio
          <input data-testid="orderflow-ratio" type="number" min={1} step={0.5} className={`${NUMBER} w-12`} value={ratio} onChange={(e) => setRatio(Math.max(1, Number(e.target.value) || 1))} />
        </label>
        <label className="flex shrink-0 items-center gap-1">
          Min vol
          <input data-testid="orderflow-min-volume" type="number" min={0} className={`${NUMBER} w-14`} value={minVolume} onChange={(e) => setMinVolume(Math.max(0, Number(e.target.value) || 0))} />
        </label>
        <label className="flex shrink-0 items-center gap-1">
          Stacked
          <input data-testid="orderflow-stacked" type="number" min={2} max={20} className={`${NUMBER} w-12`} value={stacked} onChange={(e) => setStacked(Math.max(2, Math.round(Number(e.target.value) || 2)))} />
        </label>
        <span className="h-4 w-px shrink-0 bg-panel-edge" />
        <select data-testid="orderflow-sides" aria-label="Aggressor sides" className={`${CONTROL} shrink-0 text-ink`} value={sides} onChange={(e) => setSides(e.target.value as 'feed' | 'lee-ready')}>
          <option value="feed">Sides from the feed</option>
          <option value="lee-ready" disabled={showingLive ? (tape?.book.tsMs.length ?? 0) === 0 : selected === undefined || selected.book === 0}>
            Sides by Lee-Ready (book)
          </option>
        </select>
        <span className="h-4 w-px shrink-0 bg-panel-edge" />
        <label className="flex shrink-0 items-center gap-1">
          <input type="checkbox" checked={showZones} onChange={(e) => setShowZones(e.target.checked)} /> Zones
        </label>
        <label className="flex shrink-0 items-center gap-1">
          <input type="checkbox" checked={showProfile} onChange={(e) => setShowProfile(e.target.checked)} /> Profile
        </label>
      </div>
      {(ok !== null || note !== null || (error ?? analysis?.error ?? null) !== null) && (
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[11px]">
          {ok !== null && (
            <span data-testid="orderflow-summary" className="tnum text-ink-muted">
              {classified?.trades.tsMs.length} trades → {ok.fp.bars.length} bars, {ok.fp.zones.length} stacked zones, {ok.ice.length} icebergs, {ok.absorbed.length} absorptions in{' '}
              {ok.ms.toFixed(1)} ms
              {classified?.agreement != null && ` · Lee-Ready agrees with the feed on ${(classified.agreement * 100).toFixed(1)}%`}
            </span>
          )}
          {note !== null && (
            <span data-testid="orderflow-note" className="text-ink-muted">
              {note}
            </span>
          )}
          {(error ?? analysis?.error ?? null) !== null && (
            <span data-testid="orderflow-error" className="text-down">
              {error ?? analysis?.error}
            </span>
          )}
        </div>
      )}
      <div className="flex min-h-0 flex-1 gap-2">
        <div className="min-w-0 flex-1">
          {ok === null ? (
            <div className="flex h-full flex-col items-center justify-center gap-1 text-center text-ink-muted">
              <span className="text-[13px] font-medium text-ink">No trades to build a footprint from</span>
              <span>Turn on Live for a crypto market, or import ticks (CSV, Parquet, Arrow or JSON) and, for the DOM ladder, level-2 book updates.</span>
            </div>
          ) : (
            <FootprintChart footprint={ok.fp} delta={ok.delta} profile={ok.profile} showZones={showZones} showProfile={showProfile} onPickTime={onTime} cursorMs={timeMs} />
          )}
        </div>
        {ok !== null && tickSize !== null && classified !== null && (
          <div data-testid="dom-panel" className="w-[360px] shrink-0">
            {ok.snapshots.length === 0 ? (
              <div className="flex h-full items-center justify-center text-center text-ink-muted">Import book updates for this market to see the DOM ladder.</div>
            ) : (
              <DomLadder
                snapshots={ok.snapshots}
                trades={classified.trades}
                icebergs={ok.ice}
                absorptions={ok.absorbed}
                tickSize={tickSize}
                timeMs={Math.min(Math.max(timeMs, ok.start), ok.end)}
                startMs={ok.start}
                endMs={ok.end}
                onTime={onTime}
              />
            )}
          </div>
        )}
      </div>
    </div>
  );
}
