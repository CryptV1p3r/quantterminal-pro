/**
 * The live feed of the workstation: one `LiveHub` (Binance spot through its market-data-only
 * hosts, Hyperliquid perpetuals; no API key) for every series on screen, with
 *
 * - bars in a `LiveSeriesStore`: cached lake bars, the REST backfill and the forming bar; panes
 *   read ticks through its tap, React gets a snapshot after each close or REST page and at most
 *   once a second while a bar forms (indicators, sessions, alerts recompute on it);
 * - a rolling tape (trades and book rows) of the active market for the footprint and CVD, and its
 *   order book itself, which the DOM ladder and the order book read on every frame;
 * - persistence to the browser lake: closed bars, every trade as a `NormalizedTick`, and the
 *   order flow market's book once a second as a `book_updates` snapshot;
 * - the window's `online`/`offline` events passed to the hub, so it waits instead of retrying
 *   and fills the gap over REST when the network returns. With Live off or offline the store
 *   and the lake keep charting and backtesting going.
 */

import {
  LiveHub,
  LiveTape,
  browserSocketFactory,
  bookRowToUpdate,
  liveKey,
  newestHole,
  tradeToTick,
  type HistoryUpdate,
  type LiveBookView,
  type LiveVenue,
  type LiveVenueStatus,
  type LiveWant,
} from '@quantterminal/sdk/live';
import { OrderFlowStore, type BookColumns, type DataLake, type TradeColumns } from '@quantterminal/sdk';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { BarSeries } from '../data/loadBars.ts';
import { LiveSaver } from './saver.ts';
import { LiveSeriesStore, type Change, type LiveTap } from './store.ts';

/** React hears about a forming bar at most this often; closes and REST pages come at once. */
const SNAPSHOT_MS = 1_000;
const PERSIST_MS = 2_000;
const CHECKPOINT_MS = 15_000;
const BOOK_SAMPLE_MS = 1_000;
const TAPE_WINDOW_MS = 5 * 60_000;
/** Before a hole whose request failed is asked for again. */
const STITCH_RETRY_MS = 30_000;

/** The best bid and ask with their sizes; `null` before the first quote. */
export interface BestQuote {
  bid: number | null;
  ask: number | null;
  bidSize: number | null;
  askSize: number | null;
}

/** The order flow market's rolling tape, as the order flow panel reads it. */
export interface LiveTapeSource {
  /** `symbol@venue` */
  market: string;
  changes(): number;
  trades(): TradeColumns;
  book(): BookColumns;
  /** Best bid and ask now (`null` before the first quote). */
  best(): BestQuote;
  /** The market's order book, to read at any moment (`null` until the market streams). */
  depth(): LiveBookView | null;
  /** Visits the trades after `sinceMs`, newest first (`side`: 1 bought, -1 sold), until `visit` returns false. */
  recentTrades(sinceMs: number, visit: (tsMs: number, price: number, size: number, side: number) => boolean | void): void;
}

export interface LivePersisted {
  bars: number;
  ticks: number;
  book: number;
}

export interface LiveFeed {
  series: readonly BarSeries[];
  tap: LiveTap;
  status: Partial<Record<LiveVenue, LiveVenueStatus>>;
  online: boolean;
  error: string | null;
  persisted: LivePersisted;
  tape: LiveTapeSource | null;
  /** Pages backward from the oldest bar held for `key` (scrolling left). */
  loadOlder(key: string): void;
}

export interface LiveFeedOptions {
  enabled: boolean;
  wants: readonly LiveWant[];
  /** `symbol@venue` whose trades and book feed the order flow and order book panels (the active pane's market). */
  tapeMarket: string | null;
  /** Save the tape market's book to the lake (once a second) while its depth streams. */
  recordBook: boolean;
  lake: DataLake | null;
  persistent: boolean;
  /** After closed bars were written to the lake. */
  onBarsSaved?: () => void;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function useLiveFeed({ enabled, wants, tapeMarket, recordBook, lake, persistent, onBarsSaved }: LiveFeedOptions): LiveFeed {
  const store = useMemo(() => new LiveSeriesStore(), []);
  const [series, setSeries] = useState<readonly BarSeries[]>([]);
  const [status, setStatus] = useState<Partial<Record<LiveVenue, LiveVenueStatus>>>({});
  const [online, setOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine));
  const [error, setError] = useState<string | null>(null);
  const [persisted, setPersisted] = useState<LivePersisted>({ bars: 0, ticks: 0, book: 0 });
  const [tape, setTape] = useState<LiveTapeSource | null>(null);
  const hubRef = useRef<LiveHub | null>(null);
  const tapeRef = useRef<{ market: string; tape: LiveTape; sampledAt: number; sampledChanges: number } | null>(null);
  const saver = useMemo(() => new LiveSaver(), []);
  const seeded = useRef(new Set<string>());
  /** Series whose first REST page arrived, and holes already stitched (`key after before`). */
  const initialized = useRef(new Set<string>());
  const stitched = useRef(new Set<string>());
  const loading = useRef(new Set<string>());
  const lakeRef = useRef(lake);
  lakeRef.current = lake;
  const recordBookRef = useRef(recordBook);
  recordBookRef.current = recordBook;
  const savedRef = useRef(onBarsSaved);
  savedRef.current = onBarsSaved;

  // React snapshots: closes and REST pages on the next frame, forming ticks at most once a second.
  const pending = useRef<{ frame: number | null; timer: number | null; last: number }>({ frame: null, timer: null, last: 0 });
  const flushSnapshot = useCallback(() => {
    const p = pending.current;
    if (p.frame !== null) cancelAnimationFrame(p.frame);
    if (p.timer !== null) window.clearTimeout(p.timer);
    p.frame = null;
    p.timer = null;
    p.last = performance.now();
    setSeries(store.snapshot());
  }, [store]);
  const publish = useCallback(
    (structural: boolean) => {
      const p = pending.current;
      if (structural) {
        if (p.frame === null) p.frame = requestAnimationFrame(flushSnapshot);
        // Hidden tabs get no frames: the timer still delivers.
        if (p.timer === null) p.timer = window.setTimeout(flushSnapshot, 250);
        return;
      }
      if (p.timer === null) p.timer = window.setTimeout(flushSnapshot, Math.max(0, SNAPSHOT_MS - (performance.now() - p.last)));
    },
    [flushSnapshot],
  );

  /**
   * Cached lake bars can end hours before the first REST page starts (the app was closed in
   * between): the chart would join them across the hole as one jump. Once both are in, the
   * newest hole is fetched over REST, once per hole; the stitched bars reach the lake like any
   * closed bar.
   */
  const stitchHole = (key: string) => {
    const hub = hubRef.current;
    if (hub === null || !initialized.current.has(key)) return;
    const hole = newestHole(store.bars(key), key.slice(key.lastIndexOf(' ') + 1));
    if (hole === null) return;
    const id = `${key} ${hole.afterOpenMs} ${hole.beforeOpenMs}`;
    if (stitched.current.has(id)) return;
    stitched.current.add(id);
    hub.stitch(key, hole.afterOpenMs, hole.beforeOpenMs).catch((e: unknown) => {
      setError(`${key} gap: ${message(e)}`);
      stitched.current.delete(id);
      window.setTimeout(() => stitchHole(key), STITCH_RETRY_MS);
    });
  };

  const queueClosed = (change: Change) => {
    for (const bar of change.closed) saver.addBar(bar);
  };

  // The hub lives while Live is on.
  useEffect(() => {
    if (!enabled) {
      setStatus({});
      return undefined;
    }
    const hub = new LiveHub(
      { sockets: browserSocketFactory() },
      {
        history: (key: string, update: HistoryUpdate) => {
          const change = store.history(key, update);
          queueClosed(change);
          publish(true);
          if (update.reason === 'initial') {
            initialized.current.add(key);
            stitchHole(key);
          }
        },
        bars: (key, updates) => {
          const change = store.updates(key, updates);
          queueClosed(change);
          publish(change.structural);
        },
        trades: (venue, symbol, trades) => {
          for (const t of trades) saver.addTick(tradeToTick(t));
          const tr = tapeRef.current;
          if (tr !== null && tr.market === `${symbol}@${venue}`) for (const t of trades) tr.tape.addTrade(t);
        },
        book: (venue, symbol, rows) => {
          const tr = tapeRef.current;
          if (tr === null || tr.market !== `${symbol}@${venue}`) return;
          tr.tape.addBook(rows);
          // One full snapshot a second goes to the lake (the tape keeps every row for the ladder).
          const last = rows[rows.length - 1];
          if (!recordBookRef.current || last === undefined || last.tsMs - tr.sampledAt < BOOK_SAMPLE_MS || tr.tape.changes === tr.sampledChanges) return;
          tr.sampledAt = last.tsMs;
          tr.sampledChanges = tr.tape.changes;
          const levels = tr.tape.currentLevels(20);
          let seq = 0;
          for (const [side, list] of [
            ['BID', levels.bids],
            ['ASK', levels.asks],
          ] as const) {
            for (const l of list) {
              saver.addBook(bookRowToUpdate(venue, symbol, { tsMs: last.tsMs, seq: last.seq * 64 + seq, side, price: l.price, size: l.size, snapshot: true }));
              seq += 1;
            }
          }
        },
        status: (s) => setStatus((current) => ({ ...current, [s.venue]: s })),
        error: (text) => setError(text),
      },
    );
    hubRef.current = hub;
    setError(null);
    hub.setNetwork(navigator.onLine);
    // Latency moves without status changes: refresh the badge every second.
    const poll = window.setInterval(() => {
      const next: Partial<Record<LiveVenue, LiveVenueStatus>> = {};
      for (const venue of ['binance', 'hyperliquid'] as const) {
        const s = hub.venueStatus(venue);
        if (s.streams > 0) next[venue] = s;
      }
      setStatus(next);
    }, 1_000);
    return () => {
      window.clearInterval(poll);
      hub.stop();
      hubRef.current = null;
      initialized.current.clear();
    };
  }, [enabled, store, saver, publish]);

  // What is on screen.
  const wantsKey = JSON.stringify(wants);
  useEffect(() => {
    const list = JSON.parse(wantsKey) as LiveWant[];
    hubRef.current?.setWants(enabled ? list : []);
    // Cached bars from the lake first, so the chart shows something before (or without) REST.
    const opened = lakeRef.current;
    if (opened === null) return;
    for (const w of list) {
      for (const tf of w.timeframes) {
        const key = liveKey(w.venue, w.symbol, tf);
        if (seeded.current.has(key)) continue;
        seeded.current.add(key);
        opened
          .fetchBars(w.symbol, w.venue, tf)
          .then((bars) => {
            if (bars.length > 0) {
              store.seed(key, bars);
              publish(true);
              stitchHole(key);
            }
          })
          .catch((e: unknown) => {
            seeded.current.delete(key); // read again when the charts change
            setError(`lake: ${message(e)}`);
          });
      }
    }
  }, [wantsKey, enabled, store, publish, lake]);

  // The order flow market's tape.
  useEffect(() => {
    if (!enabled || tapeMarket === null) {
      tapeRef.current = null;
      setTape(null);
      return;
    }
    if (tapeRef.current?.market === tapeMarket) return;
    const t = new LiveTape({ windowMs: TAPE_WINDOW_MS });
    const [symbol = '', venue = ''] = tapeMarket.split('@');
    const depth = () => hubRef.current?.book(venue as LiveVenue, symbol) ?? null;
    tapeRef.current = { market: tapeMarket, tape: t, sampledAt: 0, sampledChanges: -1 };
    setTape({
      market: tapeMarket,
      changes: () => t.changes,
      trades: () => t.tradeColumns(),
      book: () => t.bookColumns(),
      best: () => {
        const top = depth()?.top();
        return { bid: top?.bid?.price ?? null, ask: top?.ask?.price ?? null, bidSize: top?.bid?.size ?? null, askSize: top?.ask?.size ?? null };
      },
      depth,
      recentTrades: (sinceMs, visit) => t.recentTrades(sinceMs, visit),
    });
  }, [enabled, tapeMarket]);

  // Online / offline.
  useEffect(() => {
    const onOnline = () => {
      setOnline(true);
      hubRef.current?.setNetwork(true);
    };
    const onOffline = () => {
      setOnline(false);
      hubRef.current?.setNetwork(false);
    };
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  // Persistence: closed bars, ticks and sampled book snapshots, every two seconds.
  useEffect(() => {
    if (lake === null) return undefined;
    let flowStore: OrderFlowStore | null = null;
    let lastCheckpoint = performance.now();
    const flush = async () => {
      const saved = await saver.flush({
        bars: (rows) => lake.ingest('NormalizedBar', rows),
        ticks: (rows) => lake.ingest('NormalizedTick', rows),
        book: async (rows) => {
          flowStore ??= await OrderFlowStore.open(lake.engine);
          return flowStore.ingestBook(rows);
        },
      });
      if (saved === null) return;
      if (saved.errors.length > 0) setError(`lake: ${saved.errors.join('; ')}`);
      if (saved.bars + saved.ticks + saved.book > 0) setPersisted((p) => ({ bars: p.bars + saved.bars, ticks: p.ticks + saved.ticks, book: p.book + saved.book }));
      if (saved.bars > 0) savedRef.current?.();
      if (persistent && performance.now() - lastCheckpoint > CHECKPOINT_MS) {
        lastCheckpoint = performance.now();
        await lake.checkpoint().catch((e: unknown) => setError(`lake: ${message(e)}`));
      }
    };
    const timer = window.setInterval(() => void flush(), PERSIST_MS);
    return () => {
      window.clearInterval(timer);
      void flush();
    };
  }, [lake, persistent, saver]);

  const loadOlder = useCallback(
    (key: string) => {
      const hub = hubRef.current;
      if (hub === null || loading.current.has(key)) return;
      loading.current.add(key);
      hub
        .loadOlder(key, store.oldest(key) ?? undefined)
        .catch((e: unknown) => setError(`older bars: ${message(e)}`))
        .finally(() => loading.current.delete(key));
    },
    [store],
  );

  return { series, tap: store, status, online, error, persisted, tape, loadOlder };
}
