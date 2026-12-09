import type { NormalizedBar } from '@quantterminal/sdk';
import {
  CandlestickSeries,
  ColorType,
  HistogramSeries,
  createChart,
  type IChartApi,
  type ISeriesApi,
} from 'lightweight-charts';
import { useEffect, useRef } from 'react';

import { toCandles, toVolume } from './adapters.ts';

const COLORS = {
  background: '#0f141a',
  text: '#8695a5',
  grid: '#1a232d',
  up: '#26a69a',
  down: '#ef5350',
  upVolume: 'rgba(38, 166, 154, 0.45)',
  downVolume: 'rgba(239, 83, 80, 0.45)',
} as const;

interface ChartPaneProps {
  bars: readonly NormalizedBar[];
}

interface ChartHandles {
  chart: IChartApi;
  candles: ISeriesApi<'Candlestick'>;
  volume: ISeriesApi<'Histogram'>;
}

/** One Lightweight Charts v5 pane: candles plus a volume overlay. */
export function ChartPane({ bars }: ChartPaneProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const handlesRef = useRef<ChartHandles | null>(null);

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

  return <div ref={containerRef} data-testid="chart-pane" className="h-full w-full" />;
}
