/**
 * A dated value curve with its drawdown in a pane below (Lightweight Charts): the equity of a
 * backtest, or a portfolio's value.
 */

import { AreaSeries, ColorType, LineSeries, createChart, type IChartApi, type ISeriesApi, type UTCTimestamp } from 'lightweight-charts';
import { useEffect, useRef } from 'react';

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
      layout: { background: { type: ColorType.Solid, color: '#0f0f0f' }, textColor: '#8a8f9c', fontFamily: '"IBM Plex Sans", ui-sans-serif, system-ui, sans-serif', fontSize: 11, attributionLogo: false, panes: { separatorColor: '#1e222d' } },
      grid: { vertLines: { color: '#17191f' }, horzLines: { color: '#17191f' } },
      timeScale: { timeVisible: true },
      rightPriceScale: { scaleMargins: { top: 0.08, bottom: 0.06 } },
    });
    const value = chart.addSeries(LineSeries, {
      color: '#4fc3f7',
      lineWidth: 2,
      title: valueTitle,
      priceLineVisible: false,
      ...(drawdownCurrency ? { priceFormat: { type: 'price', precision: 0, minMove: 1 } } : {}),
    });
    const dd = chart.addSeries(
      AreaSeries,
      {
        lineColor: '#ef5350',
        topColor: 'rgba(239,83,80,0.05)',
        bottomColor: 'rgba(239,83,80,0.45)',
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
