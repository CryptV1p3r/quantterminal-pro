import { coinGeckoMarketsUrl, parseCoinGeckoMarkets, type MarketStore, type SnapshotRow, type UniverseSummary } from '@quantterminal/sdk';
import { LayoutGrid } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { pairIcon } from '../coins/pair.ts';
import { PairMark } from '../coins/PairMark.tsx';
import type { CatalogSeries } from '../data/lakeSeries.ts';
import { cn } from '../ui/cn.ts';
import { EMPTY_ACTION, EmptyState } from '../ui/EmptyState.tsx';
import { formatCompact, formatNumber, formatPercent, formatTime } from '../ui/format.ts';
import { changeColor, changeRange } from './colors.ts';
import { MarketImport } from './MarketImport.tsx';
import { lakeSnapshot } from './snapshot.ts';
import { groupedTreemap } from './treemap.ts';

interface HeatmapPanelProps {
  store: MarketStore | null;
  /** Every series, for the heatmap of the lake's own instruments. */
  series: readonly CatalogSeries[];
  /** Instruments that can be charted (`symbol@venue`). */
  instruments: readonly string[];
  /** Shows an instrument in the active pane. */
  onSelect: (instrument: string) => void;
  /** Bumped by the app after market writes elsewhere. */
  version: number;
  onWritten: () => void;
}

/** The ticker an instrument trades: `AAPL@nasdaq` -> AAPL, `BTCUSDT@binance` -> BTC. */
export function baseOf(instrument: string): string {
  const symbol = (instrument.split('@')[0] ?? '').toUpperCase();
  const base = symbol.replace(/[-/]?(USDT|USDC|USD|PERP)$/, '');
  return base === '' ? symbol : base;
}

const UNIVERSE_LABELS: Record<string, string> = { lake: 'Lake instruments (24h)', sp500: 'S&P 500', crypto: 'Crypto' };
const button = 'rounded-md bg-panel-raised px-2 py-0.5 hover:bg-panel-hover disabled:opacity-40';

function useSize<T extends HTMLElement>() {
  const ref = useRef<T | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null) return;
    const observer = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    observer.observe(el);
    setSize({ w: el.clientWidth, h: el.clientHeight });
    return () => observer.disconnect();
  }, []);
  return [ref, size] as const;
}

/** Market heatmap: tiles sized by weight and colored by change, grouped by sector. */
export function HeatmapPanel({ store, series, instruments, onSelect, version, onWritten }: HeatmapPanelProps) {
  const [universes, setUniverses] = useState<UniverseSummary[]>([]);
  const [universe, setUniverse] = useState('lake');
  const [stored, setStored] = useState<SnapshotRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [local, setLocal] = useState(0);
  const [ref, size] = useSize<HTMLDivElement>();

  useEffect(() => {
    if (store === null) return;
    let live = true;
    store
      .universes()
      .then((u) => live && setUniverses(u))
      .catch((e: unknown) => live && setError(String(e)));
    return () => {
      live = false;
    };
  }, [store, version, local]);

  useEffect(() => {
    if (store === null || universe === 'lake') return;
    let live = true;
    store
      .snapshot(universe)
      .then((rows) => live && setStored(rows))
      .catch((e: unknown) => live && setError(String(e)));
    return () => {
      live = false;
    };
  }, [store, universe, version, local]);

  const fromLake = useMemo(() => lakeSnapshot(series), [series]);
  const rows = universe === 'lake' ? fromLake.rows : stored;
  const range = useMemo(() => changeRange(rows.map((r) => r.change_pct), universe === 'sp500' ? 0.01 : 0.02), [rows, universe]);
  const groups = useMemo(() => {
    const bySector = new Map<string, SnapshotRow[]>();
    for (const row of rows) bySector.set(row.sector, [...(bySector.get(row.sector) ?? []), row]);
    return groupedTreemap(
      [...bySector.entries()].map(([label, items]) => ({ label, items: items.map((item) => ({ item, weight: item.weight })) })),
      { x: 0, y: 0, w: size.w, h: size.h },
    );
  }, [rows, size]);

  const chartable = (row: SnapshotRow): string | null => {
    if (instruments.includes(row.symbol)) return row.symbol;
    const ticker = row.symbol.toUpperCase();
    return instruments.find((i) => baseOf(i) === ticker) ?? null;
  };

  async function refreshCrypto() {
    if (store === null) return;
    setRefreshing(true);
    setError(null);
    try {
      const response = await fetch(coinGeckoMarketsUrl(100), { headers: { Accept: 'application/json' } });
      if (!response.ok) throw new Error(`CoinGecko answered ${response.status}`);
      await store.upsert('market_snapshot', parseCoinGeckoMarkets(await response.json()));
      onWritten();
      setUniverse('crypto');
      setLocal((n) => n + 1);
    } catch (e) {
      setError(`Crypto refresh failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setRefreshing(false);
    }
  }

  const summary = universe === 'lake' ? null : universes.find((u) => u.universe === universe);
  // One lake series would fill the panel with a single tile: explain instead.
  const sparse = universe === 'lake' ? rows.length < 2 : rows.length === 0;
  const options = ['lake', ...universes.map((u) => u.universe).filter((u) => u !== 'lake')];

  return (
    <div data-testid="heatmap-panel" className="flex h-full flex-col gap-2 p-3 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <select data-testid="heatmap-universe" className="rounded-md bg-panel-raised px-2 py-0.5" value={universe} onChange={(e) => setUniverse(e.target.value)}>
          {options.map((u) => (
            <option key={u} value={u}>
              {UNIVERSE_LABELS[u] ?? u}
            </option>
          ))}
        </select>
        <span data-testid="heatmap-summary" className="text-ink-muted">
          {rows.length} tiles ·{' '}
          {universe === 'lake'
            ? `change over ${formatNumber(fromLake.windowMs / 3_600_000, 1)}h, sized by traded value`
            : summary === null || summary === undefined
              ? ''
              : `as of ${formatTime(summary.as_of)} UTC, sized by ${universe === 'crypto' ? 'market cap' : 'index weight'}`}
        </span>
        <span className="flex items-center gap-1 text-ink-muted" data-testid="heatmap-legend">
          <span className="h-3 w-6" style={{ background: changeColor(-range, range) }} />
          {formatPercent(-range, 1)}
          <span className="h-3 w-6" style={{ background: changeColor(0, range) }} />
          <span className="h-3 w-6" style={{ background: changeColor(range, range) }} />
          {formatPercent(range, 1, true)}
        </span>
        <span className="ml-auto flex items-center gap-2">
          <button type="button" data-testid="heatmap-refresh-crypto" className={button} disabled={store === null || refreshing} onClick={refreshCrypto}>
            {refreshing ? 'Refreshing…' : 'Refresh crypto (CoinGecko)'}
          </button>
          <MarketImport
            store={store}
            label="Import snapshot / iShares holdings"
            testId="heatmap-import"
            onImported={(table) => {
              onWritten();
              if (table === 'market_snapshot') {
                setLocal((n) => n + 1);
                void store?.universes().then((u) => {
                  const newest = [...u].sort((a, b) => b.as_of - a.as_of)[0];
                  if (newest !== undefined) setUniverse(newest.universe);
                });
              }
            }}
          />
        </span>
      </div>
      {error !== null && (
        <span data-testid="heatmap-error" className="text-down">
          {error}
        </span>
      )}
      <div ref={ref} data-testid="heatmap" data-universe={universe} className="relative min-h-40 flex-1 overflow-hidden rounded bg-panel">
        {sparse && (
          <div className="absolute inset-0 grid place-items-center overflow-auto">
            {universe === 'lake' ? (
              <EmptyState
                icon={LayoutGrid}
                title={rows.length === 0 ? 'No series to compare yet' : 'A heatmap needs more than one series'}
                testId="heatmap-empty"
                action={
                  <button type="button" className={EMPTY_ACTION} disabled={store === null || refreshing} onClick={refreshCrypto}>
                    {refreshing ? 'Loading…' : 'Load the crypto top 100'}
                  </button>
                }
              >
                {rows.length === 0
                  ? 'Open bars for a few instruments to compare their last 24 hours, or load a market snapshot.'
                  : `${rows[0]?.symbol ?? 'One series'} is the only series loaded. Open more symbols, or load the crypto top 100 from CoinGecko.`}
              </EmptyState>
            ) : (
              <EmptyState
                icon={LayoutGrid}
                title={`No ${UNIVERSE_LABELS[universe] ?? universe} snapshot stored`}
                testId="heatmap-empty"
                cli="uv run quantterminal market LAKE sp500 --export sp500.parquet"
                action={
                  <label htmlFor="heatmap-import" aria-disabled={store === null} className={cn(EMPTY_ACTION, store === null && 'pointer-events-none opacity-45')}>
                    Import snapshot
                  </label>
                }
              >
                Import an iShares holdings CSV or a snapshot Parquet file.
              </EmptyState>
            )}
          </div>
        )}
        {!sparse && groups.map((g) => (
          <div key={g.label} data-testid="heatmap-group" data-sector={g.label} className="absolute border border-panel" style={{ left: g.rect.x, top: g.rect.y, width: g.rect.w, height: g.rect.h }}>
            {g.rect.h > 48 && g.rect.w > 40 && <div className="truncate px-1 text-[10px] leading-4 text-ink-muted">{g.label}</div>}
            {g.tiles.map(({ item, rect }) => {
              const target = chartable(item);
              const big = rect.w > 56 && rect.h > 30;
              const assetClass = universe === 'crypto' ? 'CRYPTO' : undefined;
              return (
                <button
                  key={`${item.symbol}`}
                  type="button"
                  data-testid="heatmap-tile"
                  data-symbol={item.symbol}
                  data-change={item.change_pct ?? ''}
                  data-chartable={target !== null}
                  title={`${item.name}\n${item.symbol}, ${formatPercent(item.change_pct, 2, true)}\nPrice ${formatNumber(item.price, 2)}, weight ${formatCompact(item.weight)}`}
                  className={`absolute flex flex-col items-center justify-center overflow-hidden border border-panel text-ink ${target === null ? 'cursor-default' : 'hover:brightness-125'}`}
                  style={{ left: rect.x - g.rect.x, top: rect.y - g.rect.y, width: rect.w, height: rect.h, background: changeColor(item.change_pct, range) }}
                  onClick={() => target !== null && onSelect(target)}
                >
                  {rect.w > 64 && rect.h > 66 && universe !== 'sp500' && pairIcon(item.symbol, assetClass).base !== null && (
                    <PairMark instrument={item.symbol} assetClass={assetClass} single size={Math.round(Math.min(44, Math.max(22, Math.min(rect.w, rect.h) * 0.24)))} className="mb-1.5" />
                  )}
                  {rect.w > 24 && rect.h > 14 && (
                    <span className={`max-w-full truncate px-0.5 font-semibold ${big ? 'text-xs' : 'text-[9px]'}`}>{item.symbol.split('@')[0]}</span>
                  )}
                  {big && <span className="text-[10px] tabular-nums">{formatPercent(item.change_pct, 2, true)}</span>}
                </button>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}
