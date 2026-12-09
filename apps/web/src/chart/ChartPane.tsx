import type { IndicatorSeries, IndicatorSpec } from '@quantterminal/quant-wasm';
import { timeframeDurationMs, type NormalizedBar } from '@quantterminal/sdk';
import {
  CandlestickSeries,
  ColorType,
  HistogramSeries,
  LineSeries,
  createChart,
  type IChartApi,
  type ISeriesApi,
} from 'lightweight-charts';
import { useEffect, useRef, useState } from 'react';

import { toLineData } from '../indicators/series.ts';
import { toCandles, toVolume } from './adapters.ts';

const COLORS = {
  background: '#0f141a',
  text: '#8695a5',
  grid: '#1a232d',
  up: '#26a69a',
  down: '#ef5350',
  upVolume: 'rgba(38, 166, 154, 0.45)',
  downVolume: 'rgba(239, 83, 80, 0.45)',
  lines: ['#f5a623', '#4fc3f7', '#ba68c8', '#81c784', '#e57373'],
} as const;

/** An indicator computed for the pane's bars. */
export interface ChartIndicator {
  spec: IndicatorSpec;
  series: IndicatorSeries[];
}

interface ChartPaneProps {
  bars: readonly NormalizedBar[];
  indicator?: ChartIndicator | null;
}

interface ChartHandles {
  chart: IChartApi;
  candles: ISeriesApi<'Candlestick'>;
  volume: ISeriesApi<'Histogram'>;
}

/**
 * One Lightweight Charts v5 chart: candles plus a volume overlay, and optionally one
 * indicator drawn over price (overlay indicators) or in a second pane below it.
 */
export function ChartPane({ bars, indicator = null }: ChartPaneProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const handlesRef = useRef<ChartHandles | null>(null);
  const linesRef = useRef<ISeriesApi<'Line'>[]>([]);
  const [paneCount, setPaneCount] = useState(1);

  useEffect(() => {
    const container = containerRef.current;
    if (container === null) return undefined;
    const chart = createChart(container, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: COLORS.background }, textColor: COLORS.text },
      grid: { vertLines: { color: COLORS.grid }, horzLines: { color: COLORS.grid } },
      timeScale: { timeVisible: true, secondsVisible: false },
    });
    const candles = chart.addSeries(CandlestickSeries, {
      upColor: COLORS.up,
      downColor: COLORS.down,
      wickUpColor: COLORS.up,
      wickDownColor: COLORS.down,
      borderVisible: false,
    });
    const volume = chart.addSeries(HistogramSeries, { priceFormat: { type: 'volume' }, priceScaleId: '' });
    volume.priceScale().applyOptions({ scaleMargins: { top: 0.8, bottom: 0 } });
    handlesRef.current = { chart, candles, volume };
    return () => {
      handlesRef.current = null;
      linesRef.current = [];
      chart.remove();
    };
  }, []);

  useEffect(() => {
    const handles = handlesRef.current;
    if (handles === null) return;
    handles.candles.setData(toCandles(bars));
    handles.volume.setData(toVolume(bars, { up: COLORS.upVolume, down: COLORS.downVolume }));
    handles.chart.timeScale().fitContent();
  }, [bars]);

  useEffect(() => {
    const handles = handlesRef.current;
    if (handles === null) return;
    const { chart } = handles;
    for (const line of linesRef.current) chart.removeSeries(line);
    linesRef.current = [];
    while (chart.panes().length > 1) chart.removePane(chart.panes().length - 1);
    if (indicator !== null && bars.length > 0) {
      const pane = indicator.spec.overlay ? 0 : 1;
      const times = bars.map((bar) => bar.ts_open);
      const first = bars[0];
      const stepMs = (first && timeframeDurationMs(first.timeframe)) ?? 60_000;
      indicator.series.forEach((series, i) => {
        const line = chart.addSeries(
          LineSeries,
          {
            color: COLORS.lines[i % COLORS.lines.length] ?? COLORS.text,
            lineWidth: 2,
            title: series.name,
            priceLineVisible: false,
            lastValueVisible: false,
          },
          pane,
        );
        line.setData(toLineData(series, times, stepMs));
        linesRef.current.push(line);
      });
    }
    setPaneCount(chart.panes().length);
  }, [bars, indicator]);

  return (
    <div
      ref={containerRef}
      data-testid="chart-pane"
      data-panes={paneCount}
      data-indicator-lines={indicator?.series.length ?? 0}
      className="h-full w-full"
    />
  );
}
