import { AreaSeries, BaselineSeries, ColorType, CrosshairMode, LineSeries, LineStyle, createChart, type IChartApi, type ISeriesApi, type UTCTimestamp } from 'lightweight-charts';
import { useEffect, useRef, useState } from 'react';

import { CANVAS_SANS, PALETTE, alpha } from '../ui/palette.ts';
import { formatCompact, formatNumber, formatPercent, formatTime } from '../ui/format.ts';

interface EquityChartProps {
  /** Epoch ms of each point. */
  times: readonly number[];
  equity: readonly number[];
  /** Buying and holding instead, drawn while it is not `null`. */
  hold: readonly number[] | null;
  /** Share of the peak lost, `0` or below. */
  drawdown: readonly number[];
  initial: number;
  /** As profit in percent of the starting capital instead of money. */
  percent: boolean;
}

interface Handles {
  chart: IChartApi;
  equity: ISeriesApi<'Baseline'>;
  hold: ISeriesApi<'Line'>;
  drawdown: ISeriesApi<'Area'>;
}

/** The account over time, green above the starting capital and red below it, with its drawdown underneath. */
export function EquityChart({ times, equity, hold, drawdown, initial, percent }: EquityChartProps) {
  const container = useRef<HTMLDivElement>(null);
  const handles = useRef<Handles | null>(null);
  /** The bar under the pointer. */
  const [hovered, setHovered] = useState<number | null>(null);
  const indexOf = useRef(new Map<number, number>());

  useEffect(() => {
    if (container.current === null) return undefined;
    const line = { color: PALETTE.faint, width: 1, style: LineStyle.Dashed, labelBackgroundColor: PALETTE.edge } as const;
    const chart = createChart(container.current, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: PALETTE.panel },
        textColor: PALETTE.muted,
        fontFamily: CANVAS_SANS,
        fontSize: 12,
        attributionLogo: false,
        panes: { separatorColor: PALETTE.line, enableResize: false },
      },
      grid: { vertLines: { visible: false }, horzLines: { color: PALETTE.line } },
      crosshair: { mode: CrosshairMode.Magnet, vertLine: line, horzLine: line },
      rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.08, bottom: 0.06 } },
      timeScale: { borderVisible: false, timeVisible: true, minBarSpacing: 0.001 },
      // The report scrolls under the wheel; the chart always shows the whole run.
      handleScroll: false,
      handleScale: false,
    });
    const shared = { lastValueVisible: false, priceLineVisible: false } as const;
    const equitySeries = chart.addSeries(BaselineSeries, {
      ...shared,
      lineWidth: 2,
      topLineColor: PALETTE.up,
      topFillColor1: alpha(PALETTE.up, 0.26),
      topFillColor2: alpha(PALETTE.up, 0.02),
      bottomLineColor: PALETTE.down,
      bottomFillColor1: alpha(PALETTE.down, 0.02),
      bottomFillColor2: alpha(PALETTE.down, 0.26),
    });
    const holdSeries = chart.addSeries(LineSeries, { ...shared, lineWidth: 1, color: PALETTE.muted });
    const drawdownSeries = chart.addSeries(
      AreaSeries,
      {
        ...shared,
        lineWidth: 1,
        lineColor: alpha(PALETTE.down, 0.8),
        topColor: alpha(PALETTE.down, 0.05),
        bottomColor: alpha(PALETTE.down, 0.28),
        invertFilledArea: true,
        priceFormat: { type: 'custom', minMove: 0.0001, formatter: (value: number) => formatPercent(value, 0) },
      },
      1,
    );
    chart.panes()[0]?.setStretchFactor(3);
    chart.panes()[1]?.setStretchFactor(1);
    chart.subscribeCrosshairMove((at) => setHovered(typeof at.time === 'number' ? (indexOf.current.get(at.time) ?? null) : null));
    handles.current = { chart, equity: equitySeries, hold: holdSeries, drawdown: drawdownSeries };
    return () => {
      handles.current = null;
      chart.remove();
    };
  }, []);

  useEffect(() => {
    const h = handles.current;
    if (h === null) return;
    const seconds = times.map((t) => Math.floor(t / 1000) as UTCTimestamp);
    indexOf.current = new Map(seconds.map((t, i) => [t, i]));
    const shown = (value: number) => (percent ? value / initial - 1 : value);
    const points = (values: readonly number[], change = (v: number) => v) => seconds.map((time, i) => ({ time, value: change(values[i] ?? 0) }));
    const priceFormat = { type: 'custom', minMove: 0.0001, formatter: (value: number) => (percent ? formatPercent(value, 0) : formatCompact(value)) } as const;
    h.equity.applyOptions({ baseValue: { type: 'price', price: shown(initial) }, priceFormat });
    h.hold.applyOptions({ visible: hold !== null, priceFormat });
    h.equity.setData(points(equity, shown));
    h.hold.setData(hold === null ? [] : points(hold, shown));
    h.drawdown.setData(points(drawdown));
    h.chart.timeScale().fitContent();
  }, [times, equity, hold, drawdown, initial, percent]);

  const at = hovered ?? times.length - 1;
  const money = (value: number | undefined) => (value === undefined ? '—' : percent ? formatPercent(value / initial - 1, 2, true) : formatNumber(value));
  return (
    <div className="flex flex-col gap-1.5">
      <div data-testid="tester-equity-legend" className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px] text-ink-muted">
        <span>
          Account <b className="tnum font-medium text-ink">{money(equity[at])}</b>
        </span>
        {hold !== null && (
          <span>
            Buy and hold <b className="tnum font-medium text-ink">{money(hold[at])}</b>
          </span>
        )}
        <span>
          Drawdown <b className="tnum font-medium text-ink">{formatPercent(drawdown[at])}</b>
        </span>
        <span className="tnum ml-auto text-ink-faint">{times[at] === undefined ? '' : formatTime(times[at])}</span>
      </div>
      <div ref={container} data-testid="tester-backtest-equity" data-points={times.length} className="h-60" />
    </div>
  );
}
