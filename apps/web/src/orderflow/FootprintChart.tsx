import type { DeltaBars, Footprint, PriceProfile } from '@quantterminal/quant-wasm';
import {
  CandlestickSeries,
  ColorType,
  createChart,
  type IChartApi,
  type DeepPartial,
  type ISeriesApi,
  type MouseEventParams,
  type SeriesOptionsCommon,
  type WhitespaceData,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts';
import { useEffect, useMemo, useRef, useState } from 'react';

import { groupedPriceFormat } from '../chart/priceFormat.ts';
import { FootprintSeries, type FootprintData, type FootprintOptions, type FootprintPaintStats } from './footprintSeries.ts';
import { footprintItems, formatSize, type FootprintItem } from './model.ts';
import { OrderflowOverlay } from './overlay.ts';

interface Props {
  footprint: Footprint | null;
  delta: DeltaBars | null;
  profile: PriceProfile | null;
  showZones: boolean;
  showProfile: boolean;
  /** Clicking a bar moves the DOM ladder to the bar's close. */
  onPickTime?: (ms: number) => void;
  /** Time shown on the ladder, marked on the chart. */
  cursorMs?: number | null;
}

interface Handles {
  chart: IChartApi;
  footprint: ISeriesApi<'Custom', Time, FootprintData | WhitespaceData<Time>, FootprintOptions, DeepPartial<FootprintOptions & SeriesOptionsCommon>>;
  cvd: ISeriesApi<'Candlestick'>;
  overlay: OrderflowOverlay;
  view: FootprintSeries;
}

const decimalsOf = (step: number) => Math.max(0, Math.min(10, Math.ceil(-Math.log10(step) - 1e-9)));

/**
 * Footprint candles over the loaded tape with stacked imbalance zones and the composite profile,
 * and the cumulative volume delta as candles in a pane below.
 */
export function FootprintChart({ footprint, delta, profile, showZones, showProfile, onPickTime, cursorMs = null }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const handlesRef = useRef<Handles | null>(null);
  const [stats, setStats] = useState<FootprintPaintStats>({ bars: 0, cells: 0, imbalances: 0, text: false });
  const [hover, setHover] = useState<FootprintItem | null>(null);
  const items = useMemo(() => (footprint === null ? [] : footprintItems(footprint)), [footprint]);
  const live = useRef({ items, onPickTime, timeframeMs: 60_000 });
  live.current = { items, onPickTime, timeframeMs: footprint === null || items.length < 2 ? 60_000 : ((items[1]?.time ?? 0) - (items[0]?.time ?? 0)) * 1000 };

  useEffect(() => {
    const container = containerRef.current;
    if (container === null) return undefined;
    const chart = createChart(container, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: '#0f0f0f' }, textColor: '#8a8f9c', fontFamily: '"IBM Plex Sans", ui-sans-serif, system-ui, sans-serif', fontSize: 11, attributionLogo: false, panes: { separatorColor: '#1e222d' } },
      grid: { vertLines: { color: '#17191f' }, horzLines: { color: '#17191f' } },
      timeScale: { timeVisible: true, secondsVisible: true, barSpacing: 64, minBarSpacing: 2 },
      rightPriceScale: { scaleMargins: { top: 0.04, bottom: 0.06 } },
    });
    const view = new FootprintSeries();
    let frame = 0;
    view.onPaint = (s) => {
      // Stats go to React at most once per frame.
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => setStats(s));
    };
    const footprintSeries = chart.addCustomSeries(view, {});
    const overlay = new OrderflowOverlay();
    footprintSeries.attachPrimitive(overlay);
    const cvd = chart.addSeries(
      CandlestickSeries,
      { upColor: '#26a69a', downColor: '#ef5350', wickUpColor: '#26a69a', wickDownColor: '#ef5350', borderVisible: false, title: 'CVD' },
      1,
    );
    chart.panes()[1]?.setStretchFactor(0.28);
    handlesRef.current = { chart, footprint: footprintSeries, cvd, overlay, view };

    const onMove = (param: MouseEventParams<Time>) => {
      const t = typeof param.time === 'number' ? param.time : null;
      setHover(t === null ? null : (live.current.items.find((i) => i.time === t) ?? null));
    };
    const onClick = (param: MouseEventParams<Time>) => {
      if (typeof param.time !== 'number') return;
      live.current.onPickTime?.(param.time * 1000 + live.current.timeframeMs - 1);
    };
    chart.subscribeCrosshairMove(onMove);
    chart.subscribeClick(onClick);
    return () => {
      cancelAnimationFrame(frame);
      chart.unsubscribeCrosshairMove(onMove);
      chart.unsubscribeClick(onClick);
      handlesRef.current = null;
      chart.remove();
    };
  }, []);

  useEffect(() => {
    const h = handlesRef.current;
    if (h === null) return;
    h.footprint.setData(items.map(({ time, ...rest }) => ({ time: time as UTCTimestamp, ...rest })));
    if (footprint !== null) {
      const precision = decimalsOf(footprint.tick_size);
      h.footprint.applyOptions({ priceFormat: groupedPriceFormat(precision, footprint.tick_size) });
    }
    h.chart.timeScale().fitContent();
  }, [items, footprint]);

  useEffect(() => {
    const h = handlesRef.current;
    if (h === null) return;
    h.cvd.setData(
      delta === null
        ? []
        : delta.ts_open_ms.map((t, i) => ({
            time: (t / 1000) as UTCTimestamp,
            open: delta.open[i] ?? 0,
            high: delta.high[i] ?? 0,
            low: delta.low[i] ?? 0,
            close: delta.close[i] ?? 0,
          })),
    );
  }, [delta]);

  useEffect(() => {
    handlesRef.current?.overlay.setScene({
      zones: footprint?.zones ?? [],
      profile,
      tickSize: footprint?.tick_size ?? 1,
      rowSize: footprint?.row_size ?? 1,
      showZones,
      showProfile,
    });
  }, [footprint, profile, showZones, showProfile]);

  const cursorBar = cursorMs === null ? null : items.findLast((i) => i.time * 1000 <= cursorMs) ?? null;
  const shown = hover ?? cursorBar ?? items[items.length - 1] ?? null;
  const zones = footprint?.zones ?? [];
  return (
    <div className="relative h-full min-h-0">
      <div
        ref={containerRef}
        data-testid="footprint-chart"
        data-bars={items.length}
        data-painted-bars={stats.bars}
        data-cells={stats.cells}
        data-imbalances={stats.imbalances}
        data-text={stats.text ? 'yes' : 'no'}
        data-zones={zones.length}
        data-open-zones={zones.filter((z) => z.mitigated_ts_ms === null).length}
        className="h-full w-full"
      />
      {shown !== null && (
        <div data-testid="footprint-legend" className="pointer-events-none absolute left-2 top-1 z-10 rounded bg-panel/80 px-2 py-0.5 font-mono text-[11px] text-ink-muted">
          {new Date(shown.time * 1000).toISOString().slice(11, 19)} · O {shown.open} H {shown.high} L {shown.low} C {shown.close} · vol {formatSize(shown.volume)} ·{' '}
          <span className={shown.delta >= 0 ? 'text-up' : 'text-down'}>Δ {shown.delta >= 0 ? '+' : ''}{formatSize(shown.delta)}</span> · {shown.trades} trades · POC {shown.poc ?? '—'}
        </div>
      )}
    </div>
  );
}
