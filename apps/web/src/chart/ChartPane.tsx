import type { IndicatorSeries, IndicatorSpec } from '@quantterminal/quant-wasm';
import { timeframeDurationMs, type NormalizedBar } from '@quantterminal/sdk';
import {
  CandlestickSeries,
  ColorType,
  HistogramSeries,
  LineSeries,
  LineStyle,
  createChart,
  createSeriesMarkers,
  type IChartApi,
  type ISeriesApi,
  type IPriceLine,
  type ISeriesMarkersPluginApi,
  type MouseEventParams,
  type SeriesMarker,
  type Time,
} from 'lightweight-charts';
import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';

import { ANCHOR_COUNT, TimeIndex, hitTest, moveDrawing, type Anchor, type Drawing, type DrawingKind, type Point } from '../drawings/model.ts';
import { CollabLayer, EMPTY_COLLAB_SCENE, type CollabScene } from '../collab/primitive.ts';
import { DrawingsPrimitive } from '../drawings/primitive.ts';
import { breakAtGaps, toLineData } from '../indicators/series.ts';
import { EMPTY_SCENE, type OverlayLine, type SessionScene } from '../sessions/model.ts';
import { SessionLayer } from '../sessions/primitive.ts';
import type { LiveTap } from '../live/store.ts';
import { indexAtOrBefore, type SyncHub } from '../workspace/sync.ts';
import { priceDecimals, toCandles, toChartTime, toVolume } from './adapters.ts';

const COLORS = {
  background: '#0f141a',
  text: '#8695a5',
  grid: '#1a232d',
  up: '#26a69a',
  down: '#ef5350',
  upVolume: 'rgba(38, 166, 154, 0.45)',
  downVolume: 'rgba(239, 83, 80, 0.45)',
  lines: ['#f5a623', '#4fc3f7', '#ba68c8', '#81c784', '#e57373'],
  live: '#d7dee6',
} as const;

/** How long the live price line stays green or red after a trade moves it. */
const FLASH_MS = 300;
/** Scrolling to within this many bars of the first one asks for older bars. */
const OLDER_MARGIN_BARS = 3;

/** Milliseconds a pane ignores its own crosshair and range events after a synced change. */
const SYNC_SETTLE_MS = 150;

/** An indicator computed for the pane's bars. */
export interface ChartIndicator {
  spec: IndicatorSpec;
  series: IndicatorSeries[];
}

/** A marker at a time (epoch ms); placed on the bar that contains it. */
export interface ChartMarker {
  time: number;
  position: 'aboveBar' | 'belowBar' | 'inBar';
  shape: 'circle' | 'square' | 'arrowUp' | 'arrowDown';
  color: string;
  text?: string;
}

/** A horizontal price line (working orders, position average). */
export interface ChartPriceLine {
  price: number;
  color: string;
  title: string;
  dashed?: boolean;
}

/** A new drawing, before the workspace gives it an id and owner. */
export type NewDrawing = Pick<Drawing, 'kind' | 'anchors' | 'text'>;

interface ChartPaneProps {
  paneId?: string;
  instrument?: string | null;
  bars: readonly NormalizedBar[];
  /** Identity of the data shown: the chart fits its content when it changes. */
  dataKey?: string;
  indicators?: readonly ChartIndicator[];
  markers?: readonly ChartMarker[];
  priceLines?: readonly ChartPriceLine[];
  drawings?: readonly Drawing[];
  /** Session shading, session profiles and initial balance ranges. */
  sessionScene?: SessionScene;
  /** Lines over the price (session VWAP and its bands), one value per bar. */
  overlayLines?: readonly OverlayLine[];
  selectedDrawing?: string | null;
  tool?: DrawingKind | null;
  hub?: SyncHub | null;
  active?: boolean;
  syncDateRange?: boolean;
  onActivate?: () => void;
  onDrawingCreate?: (drawing: NewDrawing) => void;
  onDrawingChange?: (drawing: Drawing) => void;
  onDrawingSelect?: (id: string | null) => void;
  /** Other people's cursors and the room's comment pins. */
  collab?: CollabScene;
  /** A click picks a point (to anchor a comment) instead of drawing or panning. */
  pickMode?: boolean;
  onPick?: (anchor: Anchor) => void;
  onPinSelect?: (id: string) => void;
  /** Live ticks for the series `liveKey`, applied per animation frame without a re-render. */
  liveTap?: LiveTap | null;
  liveKey?: string | null;
  /** The view reached the first bar (live series page backward). */
  onNeedOlder?: () => void;
}

interface ChartHandles {
  chart: IChartApi;
  candles: ISeriesApi<'Candlestick'>;
  volume: ISeriesApi<'Histogram'>;
  markers: ISeriesMarkersPluginApi<Time>;
  drawings: DrawingsPrimitive;
  sessions: SessionLayer;
  collab: CollabLayer;
}

interface Placing {
  kind: DrawingKind;
  anchors: Anchor[];
  start: Point;
}

interface Dragging {
  original: Drawing;
  current: Drawing;
  anchor: number | null;
  start: Anchor;
}

interface NoteEditor {
  drawing: Drawing;
  x: number;
  y: number;
}

const NO_INDICATORS: readonly ChartIndicator[] = [];
const NO_MARKERS: readonly ChartMarker[] = [];
const NO_PRICE_LINES: readonly ChartPriceLine[] = [];
const NO_DRAWINGS: readonly Drawing[] = [];
const NO_LINES: readonly OverlayLine[] = [];

/**
 * One Lightweight Charts v5 chart: candles, a volume overlay, any number of indicators (over
 * price, or each in its own pane below), event markers, and the drawings layer with its
 * pointer interactions. The pane publishes its crosshair and visible range to the sync hub and
 * follows what other panes publish.
 */
export function ChartPane({
  paneId = 'p0',
  instrument = null,
  bars,
  dataKey = '',
  indicators = NO_INDICATORS,
  markers = NO_MARKERS,
  priceLines = NO_PRICE_LINES,
  drawings = NO_DRAWINGS,
  sessionScene = EMPTY_SCENE,
  overlayLines = NO_LINES,
  selectedDrawing = null,
  tool = null,
  hub = null,
  active = false,
  syncDateRange = false,
  onActivate,
  onDrawingCreate,
  onDrawingChange,
  onDrawingSelect,
  collab = EMPTY_COLLAB_SCENE,
  pickMode = false,
  onPick,
  onPinSelect,
  liveTap = null,
  liveKey = null,
  onNeedOlder,
}: ChartPaneProps) {
  const wrapperRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const handlesRef = useRef<ChartHandles | null>(null);
  const linesRef = useRef<ISeriesApi<'Line'>[]>([]);
  const priceLinesRef = useRef<IPriceLine[]>([]);
  const shownRef = useRef<{ key: string; bars: readonly NormalizedBar[] }>({ key: '\u0000', bars: [] });
  /** `ts_open` of the newest candle the series holds (React data or live ticks). */
  const lastTimeRef = useRef<number | null>(null);
  const livePriceRef = useRef<IPriceLine | null>(null);
  /** Indicator line series and the layout they were made for, reused while it stays the same. */
  const lineLayoutRef = useRef('');
  const placingRef = useRef<Placing | null>(null);
  const draggingRef = useRef<Dragging | null>(null);
  const settleUntilRef = useRef(0);
  const [paneCount, setPaneCount] = useState(1);
  const [editor, setEditor] = useState<NoteEditor | null>(null);

  const times = useMemo(() => bars.map((bar) => bar.ts_open), [bars]);
  const stepMs = useMemo(() => {
    const first = bars[0];
    return (first && timeframeDurationMs(first.timeframe)) ?? 60_000;
  }, [bars]);
  const index = useMemo(() => (times.length > 0 ? new TimeIndex(times, stepMs) : null), [times, stepMs]);
  const decimals = useMemo(() => priceDecimals(bars), [bars]);

  // Everything the event handlers read, kept current without re-subscribing them.
  const live = useRef({ bars, times, index, instrument, paneId, hub, drawings, selectedDrawing, tool, decimals, pickMode });
  live.current = { bars, times, index, instrument, paneId, hub, drawings, selectedDrawing, tool, decimals, pickMode };
  const callbacks = useRef({ onActivate, onDrawingCreate, onDrawingChange, onDrawingSelect, onPick, onPinSelect, onNeedOlder });
  callbacks.current = { onActivate, onDrawingCreate, onDrawingChange, onDrawingSelect, onPick, onPinSelect, onNeedOlder };

  /** Repaints the drawings layer from the props plus any drag or placement in progress. */
  const paintDrawings = () => {
    const handles = handlesRef.current;
    if (handles === null) return;
    const { drawings: list, selectedDrawing: selected, index: idx, times: barTimes, decimals: d } = live.current;
    const dragging = draggingRef.current;
    const placing = placingRef.current;
    handles.drawings.setScene({
      drawings: dragging === null ? list : list.map((x) => (x.id === dragging.current.id ? dragging.current : x)),
      preview:
        placing === null
          ? null
          : { id: '__preview__', kind: placing.kind, anchors: placing.anchors, paneId: live.current.paneId, instrument: '' },
      selected: dragging?.current.id ?? selected,
      index: idx,
      barTimes,
      priceDecimals: d,
    });
  };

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
    const sessionLayer = new SessionLayer();
    candles.attachPrimitive(sessionLayer);
    const drawingsLayer = new DrawingsPrimitive();
    candles.attachPrimitive(drawingsLayer);
    const collabLayer = new CollabLayer();
    candles.attachPrimitive(collabLayer);
    collabLayer.onPlaced = (pins, cursors) => {
      const wrapper = wrapperRef.current;
      if (wrapper === null) return;
      wrapper.dataset.cursors = String(cursors);
      wrapper.dataset.pins = JSON.stringify(pins.map((pin) => ({ id: pin.id, x: Math.round(pin.x), y: Math.round(pin.y) })));
    };
    const markerApi = createSeriesMarkers(candles, []);
    handlesRef.current = { chart, candles, volume, markers: markerApi, drawings: drawingsLayer, sessions: sessionLayer, collab: collabLayer };

    const onCrosshair = (param: MouseEventParams<Time>) => {
      const { hub: h, index: idx, instrument: inst, paneId: id } = live.current;
      if (h === null) return;
      const fromUser = param.sourceEvent !== undefined;
      if (param.point === undefined || param.logical === undefined) {
        if (fromUser || performance.now() > settleUntilRef.current) h.publishCrosshair({ source: id, instrument: inst, time: null, price: null });
        return;
      }
      if (!fromUser || idx === null) return;
      h.publishCrosshair({
        source: id,
        instrument: inst,
        time: idx.toTime(param.logical),
        price: candles.coordinateToPrice(param.point.y),
      });
    };
    chart.subscribeCrosshairMove(onCrosshair);

    const onRange = () => {
      const range = chart.timeScale().getVisibleLogicalRange();
      const { hub: h, index: idx, paneId: id } = live.current;
      if (range !== null && range.from < OLDER_MARGIN_BARS) callbacks.current.onNeedOlder?.();
      if (range === null || idx === null) return;
      const from = idx.toTime(range.from);
      const to = idx.toTime(range.to);
      if (from === null || to === null) return;
      container.dataset.rangeFrom = String(Math.round(from));
      container.dataset.rangeTo = String(Math.round(to));
      if (h === null || performance.now() < settleUntilRef.current) return;
      h.publishRange({ source: id, from, to });
    };
    chart.timeScale().subscribeVisibleLogicalRangeChange(onRange);

    return () => {
      chart.unsubscribeCrosshairMove(onCrosshair);
      chart.timeScale().unsubscribeVisibleLogicalRangeChange(onRange);
      handlesRef.current = null;
      linesRef.current = [];
      lineLayoutRef.current = '';
      priceLinesRef.current = [];
      livePriceRef.current = null;
      lastTimeRef.current = null;
      shownRef.current = { key: '\u0000', bars: [] };
      chart.remove();
    };
  }, []);

  // Follow the other panes.
  useEffect(() => {
    if (hub === null) return undefined;
    return hub.subscribe(paneId, {
      crosshair: (event) => {
        const handles = handlesRef.current;
        const container = containerRef.current;
        if (handles === null || container === null) return;
        const { bars: list, times: barTimes, instrument: inst } = live.current;
        const at = event.time === null ? -1 : indexAtOrBefore(barTimes, event.time);
        const bar = list[at];
        settleUntilRef.current = performance.now() + SYNC_SETTLE_MS;
        if (bar === undefined) {
          handles.chart.clearCrosshairPosition();
          delete container.dataset.crosshair;
          return;
        }
        const price = event.instrument === inst && event.price !== null ? event.price : bar.close;
        handles.chart.setCrosshairPosition(price, toChartTime(bar.ts_open), handles.candles);
        container.dataset.crosshair = String(bar.ts_open);
      },
      range: (event) => {
        const handles = handlesRef.current;
        const idx = live.current.index;
        if (handles === null || idx === null) return;
        const from = idx.toLogical(event.from);
        const to = idx.toLogical(event.to);
        if (from === null || to === null || !(to > from)) return;
        settleUntilRef.current = performance.now() + SYNC_SETTLE_MS;
        handles.chart.timeScale().setVisibleLogicalRange({ from, to });
      },
    });
  }, [hub, paneId]);

  // Joining date-range sync aligns the other panes with the active one.
  useEffect(() => {
    const handles = handlesRef.current;
    if (!syncDateRange || !active || hub === null || handles === null || index === null) return;
    const range = handles.chart.timeScale().getVisibleLogicalRange();
    if (range === null) return;
    const from = index.toTime(range.from);
    const to = index.toTime(range.to);
    if (from !== null && to !== null) hub.publishRange({ source: paneId, from, to });
  }, [syncDateRange, active, hub, index, paneId]);

  useEffect(() => {
    const handles = handlesRef.current;
    if (handles === null) return;
    const shown = shownRef.current;
    const prev = shown.bars;
    const sameData = shown.key === dataKey;
    const grewByAtMostOne =
      sameData &&
      prev.length > 0 &&
      bars.length >= prev.length &&
      bars.length - prev.length <= 1 &&
      (prev.length < 2 || bars[prev.length - 2] === prev[prev.length - 2]);
    const volumeColors = { up: COLORS.upVolume, down: COLORS.downVolume };
    const changed = grewByAtMostOne ? bars.slice(prev.length - 1) : [];
    const firstChanged = changed[0]?.ts_open ?? Number.POSITIVE_INFINITY;
    // Live ticks may already have drawn a newer candle: `update` cannot go back in time.
    if (grewByAtMostOne && (lastTimeRef.current === null || firstChanged >= lastTimeRef.current)) {
      // Replay steps and live bars: update the forming bar and append the next one without a full reload.
      for (const point of toCandles(changed)) handles.candles.update(point);
      for (const point of toVolume(changed, volumeColors)) handles.volume.update(point);
    } else {
      handles.candles.setData(toCandles(bars));
      handles.volume.setData(toVolume(bars, volumeColors));
      if (!sameData) handles.chart.timeScale().fitContent();
    }
    lastTimeRef.current = bars.at(-1)?.ts_open ?? null;
    shownRef.current = { key: dataKey, bars };
    // A tick newer than this render's data is drawn again on top of it.
    const newest = liveTap !== null && liveKey !== null && liveKey === dataKey ? liveTap.latest(liveKey) : null;
    if (newest !== null && lastTimeRef.current !== null && newest.ts_open >= lastTimeRef.current && newest !== bars.at(-1)) {
      const [candle] = toCandles([newest]);
      const [vol] = toVolume([newest], volumeColors);
      if (candle !== undefined) handles.candles.update(candle);
      if (vol !== undefined) handles.volume.update(vol);
      lastTimeRef.current = newest.ts_open;
    }
    handles.candles.applyOptions({ priceFormat: { type: 'price', precision: decimals, minMove: 10 ** -decimals } });
  }, [bars, dataKey, decimals, liveTap, liveKey]);

  // Live ticks: the newest bar, applied once per animation frame however fast trades arrive,
  // with a price line that flashes green or red when a trade moves the close.
  useEffect(() => {
    const handles = handlesRef.current;
    const wrapper = wrapperRef.current;
    if (handles === null || liveTap === null || liveKey === null || liveKey !== dataKey) return undefined;
    const { candles, volume } = handles;
    // The LIVE line carries the price label: the series' own last-value line and label step aside.
    candles.applyOptions({ priceLineVisible: false, lastValueVisible: false });
    const line = candles.createPriceLine({ price: liveTap.latest(liveKey)?.close ?? 0, color: COLORS.live, lineWidth: 1, lineStyle: LineStyle.Solid, axisLabelVisible: true, title: 'LIVE' });
    livePriceRef.current = line;
    let previous = liveTap.latest(liveKey)?.close ?? null;
    let frame = 0;
    let flash = 0;
    let updates = 0;
    const volumeColors = { up: COLORS.upVolume, down: COLORS.downVolume };
    const apply = () => {
      frame = 0;
      const bar = liveTap.latest(liveKey);
      if (bar === null || handlesRef.current === null) return;
      if (lastTimeRef.current !== null && bar.ts_open < lastTimeRef.current) return;
      const [candle] = toCandles([bar]);
      const [vol] = toVolume([bar], volumeColors);
      if (candle !== undefined) candles.update(candle);
      if (vol !== undefined) volume.update(vol);
      lastTimeRef.current = bar.ts_open;
      updates += 1;
      const moved = previous !== null && bar.close !== previous;
      const up = previous !== null && bar.close > previous;
      line.applyOptions({ price: bar.close, ...(moved ? { color: up ? COLORS.up : COLORS.down, lineWidth: 2 } : {}) });
      if (moved) {
        window.clearTimeout(flash);
        flash = window.setTimeout(() => line.applyOptions({ color: COLORS.live, lineWidth: 1 }), FLASH_MS);
      }
      previous = bar.close;
      if (wrapper !== null) {
        wrapper.dataset.liveClose = String(bar.close);
        wrapper.dataset.liveOpen = String(bar.ts_open);
        wrapper.dataset.liveUpdates = String(updates);
        if (moved) wrapper.dataset.liveFlash = up ? 'up' : 'down';
      }
    };
    const unsubscribe = liveTap.subscribe(liveKey, () => {
      if (frame === 0) frame = requestAnimationFrame(apply);
    });
    if (wrapper !== null) wrapper.dataset.live = 'on';
    return () => {
      unsubscribe();
      cancelAnimationFrame(frame);
      window.clearTimeout(flash);
      if (wrapper !== null) delete wrapper.dataset.live;
      if (handlesRef.current !== null) {
        candles.removePriceLine(line);
        candles.applyOptions({ priceLineVisible: true, lastValueVisible: true });
      }
      livePriceRef.current = null;
    };
  }, [liveTap, liveKey, dataKey]);

  useEffect(() => {
    const handles = handlesRef.current;
    if (handles === null) return;
    const { chart } = handles;
    // Same indicators and overlays on new bars (a live tick, a replay step): new data only.
    const layout =
      bars.length === 0
        ? ''
        : JSON.stringify([
            overlayLines.map((o) => [o.name, o.color, o.width, o.dashed === true]),
            indicators.map((i) => [i.spec.id, i.spec.overlay, i.series.map((x) => x.name)]),
          ]);
    if (layout !== '' && layout === lineLayoutRef.current) {
      let k = 0;
      for (const overlay of overlayLines) {
        linesRef.current[k++]?.setData(breakAtGaps(toLineData({ name: overlay.name, offset: 0, values: Float64Array.from(overlay.values) }, times, stepMs)));
      }
      for (const indicator of indicators) for (const series of indicator.series) linesRef.current[k++]?.setData(toLineData(series, times, stepMs));
      return;
    }
    lineLayoutRef.current = layout;
    for (const line of linesRef.current) chart.removeSeries(line);
    linesRef.current = [];
    while (chart.panes().length > 1) chart.removePane(chart.panes().length - 1);
    if (bars.length > 0) {
      for (const overlay of overlayLines) {
        const line = chart.addSeries(LineSeries, {
          color: overlay.color,
          lineWidth: overlay.width as 1 | 2 | 3 | 4,
          lineStyle: overlay.dashed ? LineStyle.Dashed : LineStyle.Solid,
          title: overlay.name,
          priceLineVisible: false,
          lastValueVisible: false,
          crosshairMarkerVisible: false,
        });
        line.setData(breakAtGaps(toLineData({ name: overlay.name, offset: 0, values: Float64Array.from(overlay.values) }, times, stepMs)));
        linesRef.current.push(line);
      }
      let colour = 0;
      let nextPane = 1;
      for (const indicator of indicators) {
        const pane = indicator.spec.overlay ? 0 : nextPane++;
        for (const series of indicator.series) {
          const line = chart.addSeries(
            LineSeries,
            {
              color: COLORS.lines[colour++ % COLORS.lines.length] ?? COLORS.text,
              lineWidth: 2,
              title: series.name,
              priceLineVisible: false,
              lastValueVisible: false,
            },
            pane,
          );
          line.setData(toLineData(series, times, stepMs));
          linesRef.current.push(line);
        }
      }
    }
    setPaneCount(chart.panes().length);
    if (wrapperRef.current !== null) wrapperRef.current.dataset.overlayLines = String(bars.length > 0 ? overlayLines.length : 0);
  }, [bars, times, stepMs, indicators, overlayLines]);

  useEffect(() => {
    handlesRef.current?.sessions.setScene(sessionScene, index);
    const wrapper = wrapperRef.current;
    if (wrapper !== null) {
      wrapper.dataset.sessionWindows = String(sessionScene.shading.length);
      wrapper.dataset.sessionProfiles = String(sessionScene.profiles.length);
      wrapper.dataset.ibRanges = String(sessionScene.ib.length);
    }
  }, [sessionScene, index]);

  useEffect(() => {
    const handles = handlesRef.current;
    if (handles === null) return;
    const placed: SeriesMarker<Time>[] = [];
    for (const marker of [...markers].sort((a, b) => a.time - b.time)) {
      const bar = bars[indexAtOrBefore(times, marker.time)];
      if (bar === undefined || marker.time >= bar.ts_open + stepMs) continue;
      placed.push({
        time: toChartTime(bar.ts_open),
        position: marker.position,
        shape: marker.shape,
        color: marker.color,
        ...(marker.text === undefined ? {} : { text: marker.text }),
      });
    }
    handles.markers.setMarkers(placed);
    if (wrapperRef.current !== null) wrapperRef.current.dataset.markers = String(placed.length);
  }, [markers, bars, times, stepMs]);

  useEffect(() => {
    const handles = handlesRef.current;
    if (handles === null) return;
    for (const line of priceLinesRef.current) handles.candles.removePriceLine(line);
    priceLinesRef.current = priceLines.map((line) =>
      handles.candles.createPriceLine({
        price: line.price,
        color: line.color,
        title: line.title,
        lineWidth: 1,
        lineStyle: line.dashed === true ? LineStyle.Dashed : LineStyle.Solid,
        axisLabelVisible: true,
      }),
    );
    if (wrapperRef.current !== null) wrapperRef.current.dataset.priceLines = String(priceLines.length);
  }, [priceLines]);

  useEffect(paintDrawings, [drawings, selectedDrawing, index, times, decimals]);

  useEffect(() => {
    handlesRef.current?.collab.setScene(collab, index);
  }, [collab, index]);

  // The chart must not pan while a tool places points.
  useEffect(() => {
    const handles = handlesRef.current;
    if (handles === null) return;
    const free = tool === null && !pickMode;
    handles.chart.applyOptions({ handleScroll: free, handleScale: free });
    if (tool === null && placingRef.current !== null) {
      placingRef.current = null;
      paintDrawings();
    }
  }, [tool, pickMode]);

  useEffect(() => {
    if (tool === null) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && placingRef.current !== null) {
        placingRef.current = null;
        paintDrawings();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [tool]);

  /** The pointer position over the main pane, or `null` over the scales or lower panes. */
  function pointOf(event: ReactPointerEvent): Point | null {
    const handles = handlesRef.current;
    const container = containerRef.current;
    if (handles === null || container === null) return null;
    const rect = container.getBoundingClientRect();
    const p = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    const size = handles.chart.paneSize(0);
    return p.x >= 0 && p.y >= 0 && p.x <= size.width && p.y <= size.height ? p : null;
  }

  function finishPlacing(anchors: Anchor[]) {
    const placing = placingRef.current;
    placingRef.current = null;
    if (placing === null) return;
    callbacks.current.onDrawingCreate?.({ kind: placing.kind, anchors });
    paintDrawings();
  }

  function onPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    callbacks.current.onActivate?.();
    const handles = handlesRef.current;
    const p = pointOf(event);
    if (handles === null || p === null || event.button !== 0) return;
    const anchor = handles.drawings.toAnchor(p);
    if (anchor === null) return;
    if (live.current.pickMode) {
      event.stopPropagation();
      callbacks.current.onPick?.(anchor);
      return;
    }
    const currentTool = live.current.tool;
    if (currentTool !== null) {
      event.stopPropagation();
      const placing = placingRef.current;
      if (ANCHOR_COUNT[currentTool] === 1) {
        const text = currentTool === 'note' ? 'Note' : undefined;
        callbacks.current.onDrawingCreate?.({ kind: currentTool, anchors: [anchor], ...(text === undefined ? {} : { text }) });
        return;
      }
      if (placing === null) {
        placingRef.current = { kind: currentTool, anchors: [anchor, anchor], start: p };
        event.currentTarget.setPointerCapture(event.pointerId);
      } else {
        finishPlacing([placing.anchors[0] ?? anchor, anchor]);
      }
      paintDrawings();
      return;
    }
    const pin = handles.collab.pinAt(p);
    if (pin !== null) {
      event.stopPropagation();
      callbacks.current.onPinSelect?.(pin);
      return;
    }
    const hit = hitTest(handles.drawings.place(), p, live.current.selectedDrawing);
    const drawing = hit === null ? undefined : live.current.drawings.find((d) => d.id === hit.id);
    if (hit === null || drawing === undefined) {
      if (live.current.selectedDrawing !== null) callbacks.current.onDrawingSelect?.(null);
      return;
    }
    event.stopPropagation();
    callbacks.current.onDrawingSelect?.(drawing.id);
    draggingRef.current = { original: drawing, current: drawing, anchor: hit.anchor, start: anchor };
    handles.chart.applyOptions({ handleScroll: false, handleScale: false });
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function onPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    const handles = handlesRef.current;
    if (handles === null) return;
    const container = containerRef.current;
    const rect = container?.getBoundingClientRect();
    const p = rect === undefined ? null : { x: event.clientX - rect.left, y: event.clientY - rect.top };
    const anchor = p === null ? null : handles.drawings.toAnchor(p);
    const placing = placingRef.current;
    const dragging = draggingRef.current;
    if (placing !== null && anchor !== null) {
      placing.anchors = [placing.anchors[0] ?? anchor, anchor];
      paintDrawings();
      return;
    }
    if (dragging !== null && anchor !== null) {
      dragging.current = moveDrawing(
        dragging.original,
        dragging.anchor,
        { time: anchor.time - dragging.start.time, price: anchor.price - dragging.start.price },
        anchor,
      );
      paintDrawings();
      return;
    }
    if (container !== null && p !== null) {
      const over = live.current.tool === null && hitTest(handles.drawings.place(), p, live.current.selectedDrawing) !== null;
      const overPin = handles.collab.pinAt(p) !== null;
      container.style.cursor = live.current.tool !== null || live.current.pickMode ? 'crosshair' : overPin ? 'pointer' : over ? 'move' : '';
    }
  }

  function onPointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    const handles = handlesRef.current;
    const placing = placingRef.current;
    if (placing !== null) {
      const container = containerRef.current;
      const rect = container?.getBoundingClientRect();
      const moved = rect !== undefined && Math.hypot(event.clientX - rect.left - placing.start.x, event.clientY - rect.top - placing.start.y) > 5;
      // Press, drag and release places both points; a click without moving waits for a second click.
      if (moved) finishPlacing([...placing.anchors]);
      return;
    }
    const dragging = draggingRef.current;
    if (dragging === null || handles === null) return;
    draggingRef.current = null;
    const free = live.current.tool === null && !live.current.pickMode;
    handles.chart.applyOptions({ handleScroll: free, handleScale: free });
    if (dragging.current !== dragging.original) callbacks.current.onDrawingChange?.(dragging.current);
    paintDrawings();
  }

  function onDoubleClick(event: React.MouseEvent<HTMLDivElement>) {
    const handles = handlesRef.current;
    const container = containerRef.current;
    if (handles === null || container === null) return;
    const rect = container.getBoundingClientRect();
    const p = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    const hit = hitTest(handles.drawings.place(), p, null);
    const drawing = hit === null ? undefined : live.current.drawings.find((d) => d.id === hit.id);
    if (drawing?.kind !== 'note') return;
    const at = handles.drawings.place().find((x) => x.drawing.id === drawing.id)?.box;
    setEditor({ drawing, x: at?.x ?? p.x, y: at?.y ?? p.y });
  }

  // A new note opens its editor at once.
  const lastNote = drawings.findLast((d) => d.kind === 'note');
  const openedFor = useRef<string | null>(null);
  useEffect(() => {
    const handles = handlesRef.current;
    if (lastNote === undefined || handles === null || lastNote.id !== selectedDrawing || openedFor.current === lastNote.id) return;
    if (lastNote.text !== 'Note') return;
    openedFor.current = lastNote.id;
    const box = handles.drawings.place().find((x) => x.drawing.id === lastNote.id)?.box;
    if (box !== undefined) setEditor({ drawing: lastNote, x: box.x, y: box.y });
  }, [lastNote, selectedDrawing]);

  function commitNote(text: string) {
    if (editor === null) return;
    const trimmed = text.trim();
    callbacks.current.onDrawingChange?.({ ...editor.drawing, text: trimmed === '' ? 'Note' : trimmed });
    setEditor(null);
  }

  return (
    <div
      ref={wrapperRef}
      data-testid="chart-pane"
      data-pane-id={paneId}
      data-series={dataKey}
      data-bars={bars.length}
      data-panes={paneCount}
      data-indicator-lines={indicators.reduce((n, i) => n + i.series.length, 0)}
      data-drawings={drawings.length}
      className="relative h-full w-full"
    >
      <div
        ref={containerRef}
        data-testid="chart-surface"
        className="h-full w-full"
        onPointerDownCapture={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onDoubleClick={onDoubleClick}
      />
      {editor !== null && (
        <input
          data-testid="note-editor"
          aria-label="Annotation text"
          // The editor exists only while the user is writing the note.
          autoFocus
          defaultValue={editor.drawing.text === 'Note' ? '' : editor.drawing.text}
          placeholder="Annotation"
          className="absolute z-10 rounded border border-accent bg-panel px-1 text-xs text-ink"
          style={{ left: editor.x, top: editor.y, width: 160 }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commitNote(e.currentTarget.value);
            if (e.key === 'Escape') setEditor(null);
            e.stopPropagation();
          }}
          onBlur={(e) => commitNote(e.currentTarget.value)}
        />
      )}
    </div>
  );
}

