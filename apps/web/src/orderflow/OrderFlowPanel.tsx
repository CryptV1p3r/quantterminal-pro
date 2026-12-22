import type { FootprintConfig } from '@quantterminal/quant-wasm';
import { OrderFlowStore, type BookColumns, type DataLake, type TradeColumns } from '@quantterminal/sdk';
import { ChartColumnStacked, SlidersHorizontal, Upload } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type ChangeEvent } from 'react';

import { venueLabel } from '../live/markets.ts';
import type { LiveTapeSource } from '../live/useLiveFeed.ts';
import { EmptyState } from '../ui/EmptyState.tsx';
import { Tip } from '../ui/primitives.tsx';
import { useFlow, useFlowClient } from './client.ts';
import { DomLadder } from './DomLadder.tsx';
import type { FlowTape } from './flow.ts';
import { FootprintChart } from './FootprintChart.tsx';
import { LiveLadder } from './LiveLadder.tsx';
import { inferTickSize, parseBookFile, parseTicksJson, rowTicksFor } from './model.ts';

interface Props {
  lake: DataLake | null;
  coreReady: boolean;
  /** After a write: make it durable. */
  onWritten: () => void;
  /** The live market's rolling tape (trades and book), when Live is on. */
  live?: LiveTapeSource | null;
  /** The live venue's connection is up. */
  connected?: boolean;
}

interface Market {
  symbol: string;
  venue: string;
  trades: number;
  book: number;
}

interface Tape {
  /** The market picker's value it belongs to. */
  market: string;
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
/** How often the live footprint, CVD, icebergs and absorption are recomputed (the ladder is painted every frame). */
const LIVE_REFRESH_MS = 1_000;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The order flow workspace: footprint candles with imbalances and stacked zones, CVD, the
 * composite profile and the DOM ladder, over the live tape or the ticks and level-2 book updates
 * stored in the browser lake. The Rust core works them out in a worker; the live ladder reads the
 * order book itself. Aggressor sides come from the feed, or from the Lee-Ready rule against the book.
 */
export function OrderFlowPanel({ lake, coreReady, onWritten, live = null, connected = false }: Props) {
  const client = useFlowClient();
  const [store, setStore] = useState<OrderFlowStore | null>(null);
  const [markets, setMarkets] = useState<Market[]>([]);
  const [market, setMarket] = useState<string>('');
  const [tape, setTape] = useState<Tape | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [timeframeMs, setTimeframeMs] = useState(60_000);
  /** Ticks per footprint row; `null` suits them to a live market's bars. */
  const [ownRowTicks, setRowTicks] = useState<number | null>(null);
  const [imbalance, setImbalance] = useState<FootprintConfig['imbalance']>('diagonal');
  const [ratio, setRatio] = useState(3);
  const [minVolume, setMinVolume] = useState(0);
  const [stacked, setStacked] = useState(3);
  const [sides, setSides] = useState<'feed' | 'lee-ready'>('feed');
  const [showZones, setShowZones] = useState(true);
  const [showProfile, setShowProfile] = useState(true);
  const [timeMs, setTimeMs] = useState(0);
  const [version, setVersion] = useState(0);
  /** The live tape as it was when the ladder went back in time (`null`: it shows the present). */
  const [paused, setPaused] = useState<Tape | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const liveValue = live === null ? null : `${LIVE_PREFIX}${live.market}`;
  const showingLive = liveValue !== null && market === liveValue;

  // A live tape appearing takes over the panel; it goes back to stored ticks when Live stops.
  useEffect(() => {
    if (liveValue !== null) {
      setMarket(liveValue);
    } else {
      setMarket((current) => (current.startsWith(LIVE_PREFIX) ? '' : current));
    }
  }, [liveValue]);
  useEffect(() => setPaused(null), [market]);

  useEffect(() => {
    if (!showingLive || live === null) return undefined;
    let seen = -1;
    const refresh = () => {
      const changes = live.changes();
      if (changes === seen) return;
      seen = changes;
      setTape({ market: `${LIVE_PREFIX}${live.market}`, trades: live.trades(), book: live.book() });
    };
    refresh();
    const timer = window.setInterval(refresh, LIVE_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [showingLive, live]);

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
        setTape({ market, trades, book });
        setTimeMs(trades.tsMs[trades.tsMs.length - 1] ?? 0);
      })
      .catch((e: unknown) => live && setError(message(e)));
    return () => {
      live = false;
    };
  }, [store, market, version]);

  // Inferred from the prices of a stored tape; a live book has learned it from every quote.
  const inferred = useMemo(() => {
    if (tape === null || tape.market.startsWith(LIVE_PREFIX)) return null;
    const sample = new Float64Array(Math.min(tape.trades.price.length, 20_000) + Math.min(tape.book.price.length, 20_000));
    sample.set(tape.trades.price.subarray(0, 20_000));
    sample.set(tape.book.price.subarray(0, 20_000), Math.min(tape.trades.price.length, 20_000));
    return inferTickSize(sample);
  }, [tape]);
  const tickSize = tape === null || tape.market !== market ? null : showingLive ? (live?.depth()?.tick ?? null) : inferred;

  // Suited once per market, bar length and tick, so the rows keep their height while bars grow.
  const suited = useMemo(
    () => (!showingLive || tape === null || tickSize === null ? 1 : rowTicksFor(tape.trades, tickSize, timeframeMs)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [showingLive, market, tickSize, timeframeMs, (tape?.trades.tsMs.length ?? 0) > 200],
  );
  const rowTicks = ownRowTicks ?? suited;

  const analysis = useFlow(
    client,
    'analyse',
    useMemo(
      () =>
        tape === null || tickSize === null || !coreReady || tape.trades.tsMs.length === 0
          ? null
          : { tape: { ...tape, tickSize }, config: { timeframeMs, rowTicks, imbalance, ratio, minVolume, stacked, sides } },
      [tape, tickSize, coreReady, timeframeMs, rowTicks, imbalance, ratio, minVolume, stacked, sides],
    ),
  );
  // A stored tape plays back as a whole, a live one from where the ladder left the present.
  const played = showingLive ? paused : tape;
  const playedArgs = useMemo<{ tape: FlowTape } | null>(
    () => (played === null || tickSize === null || !coreReady || played.trades.tsMs.length === 0 ? null : { tape: { ...played, tickSize } }),
    [played, tickSize, coreReady],
  );
  const book = useFlow(client, 'snapshots', playedArgs);

  const onTime = useCallback(
    (ms: number) => {
      setTimeMs(ms);
      if (showingLive) setPaused((p) => p ?? tape);
    },
    [showingLive, tape],
  );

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
  const shown = analysis.result !== null && analysis.args?.tape.market === market ? { ...analysis.result, tape: analysis.args.tape } : null;
  const playing = book.result !== null && book.args?.tape.market === market ? { snapshots: book.result, tape: book.args.tape } : null;
  const span = (t: FlowTape) => ({ start: t.trades.tsMs[0] ?? 0, end: t.trades.tsMs[t.trades.tsMs.length - 1] ?? 0 });
  const problem = error ?? analysis.error ?? book.error;
  const hasBook = showingLive || (tape?.book.tsMs.length ?? 0) > 0;
  return (
    <div data-testid="orderflow-panel" className="flex h-full min-h-0 flex-col gap-2 px-3 pb-3 text-[12px]">
      <div className="flex flex-wrap items-center gap-1.5">
        <select data-testid="orderflow-market" aria-label="Market" className="field max-w-[16rem] font-medium" value={market} onChange={(e) => setMarket(e.target.value)}>
          {liveValue !== null && <option value={liveValue}>{live?.market.split('@')[0]} on {venueLabel(live?.market.split('@')[1] ?? '')}, live</option>}
          {markets.length === 0 && liveValue === null && <option value="">No ticks in the lake</option>}
          {markets.map((m) => (
            <option key={`${m.symbol}@${m.venue}`} value={`${m.symbol}@${m.venue}`}>
              {m.symbol} on {venueLabel(m.venue)}, {m.trades.toLocaleString('en-US')} trades
            </option>
          ))}
        </select>
        <select data-testid="orderflow-timeframe" aria-label="Footprint timeframe" className="field" value={timeframeMs} onChange={(e) => setTimeframeMs(Number(e.target.value))}>
          {TIMEFRAMES.map(([label, ms]) => (
            <option key={ms} value={ms}>
              {label}
            </option>
          ))}
        </select>
        {showingLive && (
          <span data-testid="orderflow-live" className="ml-1 flex items-center gap-2 text-ink-muted">
            {paused === null ? 'Last 5 minutes' : 'The ladder is in the past'}
            {paused !== null && (
              <button type="button" data-testid="orderflow-follow" className="rounded-md bg-panel-raised px-2 py-1 text-ink hover:bg-panel-hover" onClick={() => setPaused(null)}>
                Back to live
              </button>
            )}
          </span>
        )}
        <span className="ml-auto flex items-center">
          <label className={`flex h-7 items-center gap-1.5 rounded-md px-2 text-ink-muted ${lake === null ? 'opacity-40' : 'cursor-pointer hover:bg-panel-hover hover:text-ink'}`} title="Import ticks (CSV, Parquet, Arrow or JSON)">
            <Upload className="size-3.5" />
            Ticks
            <input data-testid="orderflow-ticks-input" type="file" accept={TICK_IMPORT} className="hidden" disabled={lake === null} onChange={importTicks} />
          </label>
          <label className={`flex h-7 items-center gap-1.5 rounded-md px-2 text-ink-muted ${store === null ? 'opacity-40' : 'cursor-pointer hover:bg-panel-hover hover:text-ink'}`} title="Import level-2 book updates (CSV or JSON)">
            <Upload className="size-3.5" />
            Book
            <input data-testid="orderflow-book-input" type="file" accept=".csv,.json" className="hidden" disabled={store === null} onChange={importBook} />
          </label>
          <Tip label="Footprint settings">
            <button
              type="button"
              data-testid="orderflow-settings"
              aria-label="Footprint settings"
              aria-expanded={settingsOpen}
              className="grid size-7 place-items-center rounded-md text-ink-muted hover:bg-panel-hover hover:text-ink aria-expanded:bg-panel-raised aria-expanded:text-ink"
              onClick={() => setSettingsOpen((o) => !o)}
            >
              <SlidersHorizontal className="size-4" strokeWidth={1.6} />
            </button>
          </Tip>
        </span>
      </div>
      {settingsOpen && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg bg-panel-raised/60 px-3 py-2.5 whitespace-nowrap text-ink-muted">
          <label className="flex items-center gap-1.5">
            Rows of
            <input data-testid="orderflow-row-ticks" type="number" min={1} max={100000} className="field w-16" value={rowTicks} onChange={(e) => setRowTicks(Math.max(1, Math.round(Number(e.target.value) || 1)))} />
            ticks{tickSize !== null && ` of ${tickSize}`}
          </label>
          <select data-testid="orderflow-imbalance" aria-label="Imbalance" className="field" value={imbalance} onChange={(e) => setImbalance(e.target.value as FootprintConfig['imbalance'])}>
            <option value="diagonal">Diagonal imbalances</option>
            <option value="horizontal">Horizontal imbalances</option>
          </select>
          <label className="flex items-center gap-1.5">
            Ratio
            <input data-testid="orderflow-ratio" type="number" min={1} step={0.5} className="field w-14" value={ratio} onChange={(e) => setRatio(Math.max(1, Number(e.target.value) || 1))} />
          </label>
          <label className="flex items-center gap-1.5">
            Least volume
            <input data-testid="orderflow-min-volume" type="number" min={0} className="field w-14" value={minVolume} onChange={(e) => setMinVolume(Math.max(0, Number(e.target.value) || 0))} />
          </label>
          <label className="flex items-center gap-1.5">
            Rows in a zone
            <input data-testid="orderflow-stacked" type="number" min={2} max={20} className="field w-14" value={stacked} onChange={(e) => setStacked(Math.max(2, Math.round(Number(e.target.value) || 2)))} />
          </label>
          <select data-testid="orderflow-sides" aria-label="Aggressor sides" className="field" value={sides} onChange={(e) => setSides(e.target.value as 'feed' | 'lee-ready')}>
            <option value="feed">Sides from the feed</option>
            <option value="lee-ready" disabled={showingLive ? (tape?.book.tsMs.length ?? 0) === 0 : selected === undefined || selected.book === 0}>
              Sides by Lee-Ready (book)
            </option>
          </select>
          <label className="flex items-center gap-1.5">
            <input type="checkbox" className="accent-ink" checked={showZones} onChange={(e) => setShowZones(e.target.checked)} /> Zones
          </label>
          <label className="flex items-center gap-1.5">
            <input type="checkbox" className="accent-ink" checked={showProfile} onChange={(e) => setShowProfile(e.target.checked)} /> Profile
          </label>
        </div>
      )}
      <div className="flex min-h-0 flex-1 gap-3">
        <div className="min-w-0 flex-1">
          {shown === null ? (
            <EmptyState icon={ChartColumnStacked} testId="orderflow-empty" title={tape === null || tape.trades.tsMs.length === 0 ? 'No trades yet' : 'Working out the footprint'} className="h-full">
              Turn on Live for a crypto market, or import ticks and, for the ladder, level-2 book updates.
            </EmptyState>
          ) : (
            <FootprintChart tape={`${market} ${timeframeMs}`} footprint={shown.fp} delta={shown.delta} profile={shown.profile} showZones={showZones} showProfile={showProfile} onPickTime={onTime} cursorMs={showingLive && paused === null ? null : timeMs} />
          )}
        </div>
        {(shown !== null || showingLive) && (
          <div data-testid="dom-panel" className="w-[372px] shrink-0">
            {showingLive && live !== null && paused === null ? (
              <LiveLadder
                source={live}
                connected={connected}
                icebergs={shown?.ice ?? []}
                absorptions={shown?.absorbed ?? []}
                onRewind={() => onTime(tape?.trades.tsMs[tape.trades.tsMs.length - 1] ?? 0)}
              />
            ) : !hasBook ? (
              <div className="flex h-full items-center justify-center px-6 text-center text-ink-muted">Import book updates for this market to see the DOM ladder.</div>
            ) : (
              playing !== null &&
              shown !== null &&
              tickSize !== null && (
                <DomLadder
                  snapshots={playing.snapshots}
                  trades={shown.side === null || shown.side.length !== playing.tape.trades.side.length ? playing.tape.trades : { ...playing.tape.trades, side: shown.side }}
                  icebergs={shown.ice}
                  absorptions={shown.absorbed}
                  tickSize={tickSize}
                  timeMs={Math.min(Math.max(timeMs, span(playing.tape).start), span(playing.tape).end)}
                  startMs={span(playing.tape).start}
                  endMs={span(playing.tape).end}
                  onTime={onTime}
                />
              )
            )}
          </div>
        )}
      </div>
      {(shown !== null || note !== null || problem !== null) && (
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px]">
          {shown !== null && (
            <span data-testid="orderflow-summary" className="tnum text-ink-faint">
              {shown.tape.trades.tsMs.length} trades → {shown.fp.bars.length} bars, {shown.fp.zones.length} stacked zones, {shown.ice.length} icebergs, {shown.absorbed.length} absorptions in {shown.ms.toFixed(1)} ms
              {shown.agreement !== null && `. Lee-Ready agrees with the feed on ${(shown.agreement * 100).toFixed(1)}%`}
            </span>
          )}
          {note !== null && (
            <span data-testid="orderflow-note" className="text-ink-muted">
              {note}
            </span>
          )}
          {problem !== null && (
            <span data-testid="orderflow-error" className="text-down">
              {problem}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
