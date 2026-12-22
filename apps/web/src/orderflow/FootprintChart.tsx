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

import { groupedPriceFormat, priceFormatter } from '../chart/priceFormat.ts';
import { FootprintSeries, type FootprintData, type FootprintOptions, type FootprintPaintStats } from './footprintSeries.ts';
import { footprintItems, formatSize, type FootprintItem } from './model.ts';
import { OrderflowOverlay } from './overlay.ts';
import { CANVAS_SANS, PALETTE } from '../ui/palette.ts';

interface Props {
  /** What the bars are of (market and bar length): another one shows its whole tape again. */
  tape: string;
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
export function FootprintChart({ tape, footprint, delta, profile, showZones, showProfile, onPickTime, cursorMs = null }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const handlesRef = useRef<Handles | null>(null);
  const [stats, setStats] = useState<FootprintPaintStats>({ bars: 0, cells: 0, imbalances: 0, text: false });
  const [hover, setHover] = useState<FootprintItem | null>(null);
  const items = useMemo(() => (footprint === null ? [] : footprintItems(footprint)), [footprint]);
  const live = useRef({ items, onPickTime, timeframeMs: 60_000 });
  /** The user zoomed or panned: new bars no longer refit the chart. A double click shows everything again. */
  const moved = useRef(false);
  live.current = { items, onPickTime, timeframeMs: footprint === null || items.length < 2 ? 60_000 : ((items[1]?.time ?? 0) - (items[0]?.time ?? 0)) * 1000 };

  useEffect(() => {
    const container = containerRef.current;
    if (container === null) return undefined;
    const chart = createChart(container, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: PALETTE.panel }, textColor: PALETTE.muted, fontFamily: CANVAS_SANS, fontSize: 12, attributionLogo: false, panes: { separatorColor: PALETTE.line } },
      grid: { vertLines: { color: PALETTE.grid }, horzLines: { color: PALETTE.grid } },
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
    const footprintSeries = chart.addCustomSeries(view, { color: PALETTE.edge, priceLineColor: PALETTE.muted });
    const overlay = new OrderflowOverlay();
    footprintSeries.attachPrimitive(overlay);
    const cvd = chart.addSeries(
      CandlestickSeries,
      { upColor: PALETTE.up, downColor: PALETTE.down, wickUpColor: PALETTE.up, wickDownColor: PALETTE.down, borderVisible: false, title: 'CVD' },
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
    const onZoom = () => {
      moved.current = true;
    };
    const onDrag = (e: PointerEvent) => {
      if (e.buttons !== 0) moved.current = true;
    };
    const onShowAll = () => {
      moved.current = false;
      chart.timeScale().fitContent();
    };
    container.addEventListener('wheel', onZoom, { passive: true, capture: true });
    container.addEventListener('pointermove', onDrag, true);
    container.addEventListener('dblclick', onShowAll);
    return () => {
      cancelAnimationFrame(frame);
      container.removeEventListener('wheel', onZoom, true);
      container.removeEventListener('pointermove', onDrag, true);
      container.removeEventListener('dblclick', onShowAll);
      chart.unsubscribeCrosshairMove(onMove);
      chart.unsubscribeClick(onClick);
      handlesRef.current = null;
      chart.remove();
    };
  }, []);

  useEffect(() => {
    moved.current = false;
  }, [tape]);

  useEffect(() => {
    const h = handlesRef.current;
    if (h === null) return;
    h.footprint.setData(items.map(({ time, ...rest }) => ({ time: time as UTCTimestamp, ...rest })));
    if (footprint !== null) {
      const precision = decimalsOf(footprint.tick_size);
      h.footprint.applyOptions({ priceFormat: groupedPriceFormat(precision, footprint.tick_size) });
    }
    if (!moved.current) h.chart.timeScale().fitContent();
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
    <div className="flex h-full min-h-0 flex-col">
      {shown !== null && (
        <div data-testid="footprint-legend" className="flex h-6 shrink-0 items-center gap-3 overflow-hidden px-2 text-[12px] whitespace-nowrap tabular-nums text-ink-muted">
          <span className="text-ink">{new Date(shown.time * 1000).toISOString().slice(11, 19)}</span>
          <span>
            Close <span className="text-ink">{priceFormatter(decimalsOf(footprint?.tick_size ?? 0.01))(shown.close)}</span>
          </span>
          <span>
            Volume <span className="text-ink">{formatSize(shown.volume)}</span>
          </span>
          <span>
            Delta{' '}
            <span className={shown.delta >= 0 ? 'text-up' : 'text-down'}>
              {shown.delta >= 0 ? '+' : ''}
              {formatSize(shown.delta)}
            </span>
          </span>
          <span>
            Trades <span className="text-ink">{shown.trades}</span>
          </span>
        </div>
      )}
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
        className="min-h-0 w-full flex-1"
      />
    </div>
  );
}
