/**
 * A dated value curve with its drawdown in a pane below (Lightweight Charts): the equity of a
 * backtest, or a portfolio's value.
 */

import { AreaSeries, ColorType, LineSeries, createChart, type IChartApi, type ISeriesApi, type UTCTimestamp } from 'lightweight-charts';
import { useEffect, useRef } from 'react';
import { alpha, CANVAS_SANS, PALETTE } from './palette.ts';

interface Props {
  ts: readonly number[];
  values: readonly number[];
  /** Drawdown per point, a fraction `<= 0` (or currency when `drawdownCurrency`). */
  drawdown: readonly number[];
  valueTitle: string;
  drawdownCurrency?: boolean;
  height?: number;
  testId?: string;
}

interface Handles {
  chart: IChartApi;
  value: ISeriesApi<'Line'>;
  drawdown: ISeriesApi<'Area'>;
}

/** Points with strictly increasing whole-second times (LWC refuses repeats). */
function points(ts: readonly number[], values: readonly number[], scale = 1) {
  const out: { time: UTCTimestamp; value: number }[] = [];
  ts.forEach((t, i) => {
    const time = Math.floor(t / 1000) as UTCTimestamp;
    const value = (values[i] ?? Number.NaN) * scale;
    if (!Number.isFinite(value)) return;
    const last = out[out.length - 1];
    if (last !== undefined && last.time >= time) last.value = value;
    else out.push({ time, value });
  });
  return out;
}

export function CurveChart({ ts, values, drawdown, valueTitle, drawdownCurrency = false, height = 260, testId }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const handles = useRef<Handles | null>(null);

  useEffect(() => {
    const container = ref.current;
    if (container === null) return undefined;
    const chart = createChart(container, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: PALETTE.panel }, textColor: PALETTE.muted, fontFamily: CANVAS_SANS, fontSize: 12, attributionLogo: false, panes: { separatorColor: PALETTE.line } },
      grid: { vertLines: { color: PALETTE.grid }, horzLines: { color: PALETTE.grid } },
      timeScale: { timeVisible: true },
      rightPriceScale: { scaleMargins: { top: 0.08, bottom: 0.06 } },
    });
    const value = chart.addSeries(LineSeries, {
      color: PALETTE.ink,
      lineWidth: 2,
      title: valueTitle,
      priceLineVisible: false,
      ...(drawdownCurrency ? { priceFormat: { type: 'price', precision: 0, minMove: 1 } } : {}),
    });
    const dd = chart.addSeries(
      AreaSeries,
      {
        lineColor: PALETTE.down,
        topColor: alpha(PALETTE.down, 0.04),
        bottomColor: alpha(PALETTE.down, 0.4),
        lineWidth: 1,
        title: 'Drawdown',
        priceLineVisible: false,
        priceFormat: drawdownCurrency ? { type: 'price', precision: 0, minMove: 1 } : { type: 'percent', precision: 1 },
      },
      1,
    );
    chart.panes()[1]?.setStretchFactor(0.4);
    handles.current = { chart, value, drawdown: dd };
    // The panel may lay out after the data arrives: show the whole curve at every size.
    const fit = () => chart.timeScale().fitContent();
    chart.timeScale().subscribeSizeChange(fit);
    return () => {
      chart.timeScale().unsubscribeSizeChange(fit);
      handles.current = null;
      chart.remove();
    };
  }, [valueTitle, drawdownCurrency]);

  useEffect(() => {
    const h = handles.current;
    if (h === null) return;
    h.value.setData(points(ts, values));
    h.drawdown.setData(points(ts, drawdown, drawdownCurrency ? 1 : 100));
    h.chart.timeScale().fitContent();
  }, [ts, values, drawdown, drawdownCurrency, valueTitle]);

  return <div ref={ref} data-testid={testId} data-points={ts.length} style={{ height }} className="w-full" />;
}
