import type { IndicatorSeries, IndicatorSpec } from '@quantterminal/quant-wasm';
import { timeframeDurationMs, type NormalizedBar } from '@quantterminal/sdk';
import {
  AreaSeries,
  BarSeries,
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  HistogramSeries,
  LineSeries,
  LineStyle,
  PriceScaleMode,
  createChart,
  createSeriesMarkers,
  type IChartApi,
  type ISeriesApi,
  type IPriceLine,
  type ISeriesMarkersPluginApi,
  type MouseEventParams,
  type SeriesMarker,
  type SeriesType,
  type Time,
} from 'lightweight-charts';
import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';

import {
  ANCHOR_COUNT,
  TimeIndex,
  extendStroke,
  hitTest,
  magnetPrice,
  moveDrawing,
  type Anchor,
  type ChartTool,
  type Drawing,
  type DrawingKind,
  type Point,
} from '../drawings/model.ts';
import type { Measure } from '../drawings/primitive.ts';
import type { ChartType, DrawingPrefs } from '../workspace/state.ts';
import { ChartLegend, type LegendHandle, type LegendIndicator, type LegendInfo } from './ChartLegend.tsx';
import { DrawingQuickBar } from './DrawingQuickBar.tsx';
import { heikinAshi, heikinAshiNext, type HeikinAshiBar } from './heikinAshi.ts';
import { zonedFormatters } from './timeFormat.ts';
import { CollabLayer, EMPTY_COLLAB_SCENE, type CollabScene } from '../collab/primitive.ts';
import { DrawingsPrimitive } from '../drawings/primitive.ts';
import { breakAtGaps, changedFrom, toLineData, type DrawnLine } from '../indicators/series.ts';
import { EMPTY_SCENE, type OverlayLine, type SessionScene } from '../sessions/model.ts';
import { SessionLayer } from '../sessions/primitive.ts';
import type { LiveTap } from '../live/store.ts';
import { indexAtOrBefore, type SyncHub } from '../workspace/sync.ts';
import { priceDecimals, toCandles, toChartTime, toVolume } from './adapters.ts';
import { groupedPriceFormat } from './priceFormat.ts';
import { alpha, CANVAS_SANS, PALETTE } from '../ui/palette.ts';

const COLORS = {
  background: PALETTE.panel,
  text: PALETTE.muted,
  grid: '#17191b',
  edge: PALETTE.line,
  crosshair: PALETTE.faint,
  crosshairLabel: PALETTE.edge,
  up: PALETTE.up,
  down: PALETTE.down,
  upVolume: alpha(PALETTE.up, 0.22),
  downVolume: alpha(PALETTE.down, 0.22),
  lines: [PALETTE.warn, PALETTE.mark, '#ba68c8', '#81c784', '#e57373'],
  compare: ['#ff9800', '#ab47bc', '#26c6da', '#d4e157', '#ec407a'],
  line: PALETTE.ink,
  live: PALETTE.ink,
} as const;

const NO_PREFS: DrawingPrefs = { keep: false, magnet: false, locked: false, hidden: false };

/** Another instrument drawn over the pane as a percentage line. */
export interface CompareSeries {
  instrument: string;
  bars: readonly NormalizedBar[];
}

/** A request to show a time span (`null` ends: everything); a new `seq` applies it again. */
export interface RangeRequest {
  seq: number;
  fromMs: number | null;
  toMs: number | null;
}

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
  tool?: ChartTool | null;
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
  chartType?: ChartType;
  compare?: readonly CompareSeries[];
  drawingPrefs?: DrawingPrefs;
  rangeRequest?: RangeRequest | null;
  /** IANA zone of the time axis and crosshair labels (bars stay in UTC). */
  timeZone?: string;
  /** What the top-left legend shows; no legend without it. */
  legend?: LegendInfo | null;
  /** Extra controls under the legend (quick order pills). */
  legendExtra?: ReactNode;
  onRemoveIndicator?: (id: string) => void;
  onRemoveCompare?: (instrument: string) => void;
  /** A zoom or measurement finished (the workspace returns to the cursor unless tools stay on). */
  onToolDone?: () => void;
  onDrawingDelete?: (id: string) => void;
  onDrawingClone?: (drawing: Drawing) => void;
  onToggleLock?: () => void;
}

interface ChartHandles {
  chart: IChartApi;
  candles: ISeriesApi<'Candlestick'>;
  /** The series drawn in place of the candles for bars, line, area and Heikin Ashi charts. */
  display: ISeriesApi<SeriesType> | null;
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
  /** Pixel positions of a brush stroke's points. */
  points?: Point[];
}

interface Dragging {
  original: Drawing;
  current: Drawing;
  anchor: number | null;
  start: Anchor;
}

interface Measuring {
  measure: Measure;
  start: Point;
  /** A finished measurement stays on the chart until the next press. */
  done: boolean;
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
const NO_COMPARE: readonly CompareSeries[] = [];
const TRANSPARENT = 'rgba(0, 0, 0, 0)';
const VOLUME_COLORS = { up: COLORS.upVolume, down: COLORS.downVolume };
/** Pixels the pointer must travel for a press to count as a drag. */
const DRAG_PX = 5;

/** The compared instrument's close at or before each of the pane's bar times (`NaN` before its first). */
function alignCloses(name: string, compared: readonly NormalizedBar[], times: readonly number[]): IndicatorSeries {
  const opens = compared.map((b) => b.ts_open);
  return { name, offset: 0, values: Float64Array.from(times, (time) => compared[indexAtOrBefore(opens, time)]?.close ?? Number.NaN) };
}

/** Draws `series`, only its newest points when the rest of the line is on the chart already. */
function drawLine(line: ISeriesApi<'Line'>, drawn: DrawnLine | undefined, series: IndicatorSeries, times: readonly number[], stepMs: number, gaps = false): DrawnLine {
  const changed = changedFrom(drawn, series, times);
  // A value after a gap also breaks the line before it, which is drawn already: the whole line again.
  const resumes = gaps && changed !== null && changed > 0 && Number.isNaN(series.values[changed - 1]) && series.values.subarray(changed).some((v) => !Number.isNaN(v));
  const from = resumes ? null : changed;
  const tail = from === null ? toLineData(series, times, stepMs) : toLineData({ ...series, values: series.values.slice(from) }, times.slice(from), stepMs);
  const points = gaps ? breakAtGaps(tail) : tail;
  if (from === null) line.setData(points);
  else for (const point of points) line.update(point);
  return { series, times };
}

/** Series data for a chart type that is drawn by a second series. */
function displayData(type: ChartType, bars: readonly NormalizedBar[], ha: HeikinAshiBar[]) {
  if (type === 'heikin_ashi') {
    ha.splice(0, ha.length, ...heikinAshi(bars));
    return ha.map((b) => ({ time: toChartTime(b.ts_open), open: b.open, high: b.high, low: b.low, close: b.close }));
  }
  if (type === 'bars') return toCandles(bars);
  return bars.map((b) => ({ time: toChartTime(b.ts_open), value: b.close }));
}

/**
 * One Lightweight Charts v5 chart: candles (or bars, line, area, hollow or Heikin Ashi), a
 * volume overlay, compared instruments in percent, any number of indicators (over price, or
 * each in its own pane below), event markers, the top-left legend, and the drawings layer with
 * its pointer tools (drawings, brush, zoom, ruler; magnet, lock and hide). The pane publishes
 * its crosshair and visible range to the sync hub and follows what other panes publish.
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
  chartType = 'candles',
  compare = NO_COMPARE,
  drawingPrefs = NO_PREFS,
  rangeRequest = null,
  timeZone = 'UTC',
  legend = null,
  legendExtra,
  onRemoveIndicator,
  onRemoveCompare,
  onToolDone,
  onDrawingDelete,
  onDrawingClone,
  onToggleLock,
}: ChartPaneProps) {
  const wrapperRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const handlesRef = useRef<ChartHandles | null>(null);
  const linesRef = useRef<ISeriesApi<'Line'>[]>([]);
  /** What each line of `linesRef` shows. */
  const drawnRef = useRef<DrawnLine[]>([]);
  const compareRef = useRef<{ layout: string; series: ISeriesApi<'Line'>[]; drawn: DrawnLine[] }>({ layout: '', series: [], drawn: [] });
  const priceLinesRef = useRef<IPriceLine[]>([]);
  const shownRef = useRef<{ key: string; bars: readonly NormalizedBar[] }>({ key: '\u0000', bars: [] });
  /** `ts_open` of the newest candle the series holds (React data or live ticks). */
  const lastTimeRef = useRef<number | null>(null);
  const livePriceRef = useRef<IPriceLine | null>(null);
  /** Indicator line series and the layout they were made for, reused while it stays the same. */
  const lineLayoutRef = useRef('');
  const placingRef = useRef<Placing | null>(null);
  const draggingRef = useRef<Dragging | null>(null);
  const measuringRef = useRef<Measuring | null>(null);
  const haRef = useRef<HeikinAshiBar[]>([]);
  const legendRef = useRef<LegendHandle>(null);
  /** Bar index under the crosshair; `null` shows the newest bar in the legend. */
  const hoverRef = useRef<number | null>(null);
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
  const liveOn = liveTap !== null && liveKey !== null && liveKey === dataKey;

  // Everything the event handlers read, kept current without re-subscribing them.
  const now = { bars, times, index, instrument, paneId, hub, drawings, selectedDrawing, tool, decimals, pickMode, chartType, drawingPrefs, indicators, liveOn, liveTap, liveKey, stepMs };
  const live = useRef(now);
  live.current = now;
  const callbacks = useRef({ onActivate, onDrawingCreate, onDrawingChange, onDrawingSelect, onPick, onPinSelect, onNeedOlder, onToolDone });
  callbacks.current = { onActivate, onDrawingCreate, onDrawingChange, onDrawingSelect, onPick, onPinSelect, onNeedOlder, onToolDone };

  /** Repaints the drawings layer from the props plus any drag, placement or measurement in progress. */
  const paintDrawings = () => {
    const handles = handlesRef.current;
    if (handles === null) return;
    const { drawings: list, selectedDrawing: selected, index: idx, times: barTimes, decimals: d, drawingPrefs: prefs } = live.current;
    const dragging = draggingRef.current;
    const placing = placingRef.current;
    const hidden = prefs.hidden;
    handles.drawings.setScene({
      drawings: hidden ? NO_DRAWINGS : dragging === null ? list : list.map((x) => (x.id === dragging.current.id ? dragging.current : x)),
      preview:
        placing === null
          ? null
          : { id: '__preview__', kind: placing.kind, anchors: placing.anchors, paneId: live.current.paneId, instrument: '' },
      selected: hidden ? null : (dragging?.current.id ?? selected),
      index: idx,
      barTimes,
      priceDecimals: d,
      measure: measuringRef.current?.measure ?? null,
    });
  };

  /** The newest bar, live ticks included. */
  const newestBar = (): NormalizedBar | null => {
    const { bars: list, liveOn: on, liveTap: tap, liveKey: key } = live.current;
    const last = list.at(-1) ?? null;
    const tick = on && tap !== null && key !== null ? tap.latest(key) : null;
    return tick !== null && (last === null || tick.ts_open >= last.ts_open) ? tick : last;
  };

  /** Writes the legend for the bar under the crosshair, or the newest bar. */
  const paintLegend = () => {
    const legendApi = legendRef.current;
    if (legendApi === null) return;
    const { bars: list, decimals: d, indicators: shown } = live.current;
    const hover = hoverRef.current;
    let at = list.length - 1;
    let bar: NormalizedBar | null;
    let previous: NormalizedBar | null;
    if (hover !== null && list[hover] !== undefined) {
      at = hover;
      bar = list[hover] ?? null;
      previous = list[hover - 1] ?? null;
    } else {
      bar = newestBar();
      const last = list.at(-1);
      previous = last !== undefined && bar !== null && bar.ts_open > last.ts_open ? last : (list[at - 1] ?? null);
    }
    const values: (number | null)[] = [];
    for (const indicator of shown) for (const series of indicator.series) values.push(at >= 0 ? (series.values[at] ?? null) : null);
    for (const line of compareRef.current.drawn) {
      const close = at >= 0 ? line.series.values[at] : undefined;
      values.push(close === undefined || Number.isNaN(close) ? null : close);
    }
    legendApi.set(bar, previous, d, values);
  };

  /** Colours of the main series for the chart type; candles step aside when another series draws the bars. */
  const styleSeries = () => {
    const handles = handlesRef.current;
    if (handles === null) return;
    const { chartType: type, liveOn: on } = live.current;
    const labels = { priceLineVisible: !on, lastValueVisible: !on };
    if (type === 'candles') {
      handles.candles.applyOptions({ upColor: COLORS.up, downColor: COLORS.down, wickUpColor: COLORS.up, wickDownColor: COLORS.down, borderVisible: false, ...labels });
    } else if (type === 'hollow') {
      handles.candles.applyOptions({
        upColor: TRANSPARENT,
        downColor: COLORS.down,
        borderVisible: true,
        borderUpColor: COLORS.up,
        borderDownColor: COLORS.down,
        wickUpColor: COLORS.up,
        wickDownColor: COLORS.down,
        ...labels,
      });
    } else {
      handles.candles.applyOptions({
        upColor: TRANSPARENT,
        downColor: TRANSPARENT,
        wickUpColor: TRANSPARENT,
        wickDownColor: TRANSPARENT,
        borderVisible: false,
        priceLineVisible: false,
        lastValueVisible: false,
      });
    }
    handles.display?.applyOptions(labels);
  };

  /** Draws `bar` (a new or forming bar) on the display series. */
  const updateDisplay = (bar: NormalizedBar) => {
    const handles = handlesRef.current;
    const display = handles?.display;
    if (display === undefined || display === null) return;
    const type = live.current.chartType;
    const time = toChartTime(bar.ts_open);
    if (type === 'heikin_ashi') {
      const ha = haRef.current;
      const last = ha.at(-1);
      if (last !== undefined && last.ts_open > bar.ts_open) return;
      if (last !== undefined && last.ts_open === bar.ts_open) ha.pop();
      const next = heikinAshiNext(bar, ha.at(-1));
      ha.push(next);
      display.update({ time, open: next.open, high: next.high, low: next.low, close: next.close });
    } else if (type === 'bars') {
      display.update({ time, open: bar.open, high: bar.high, low: bar.low, close: bar.close });
    } else {
      display.update({ time, value: bar.close });
    }
  };

  useEffect(() => {
    const container = containerRef.current;
    if (container === null) return undefined;
    const chart = createChart(container, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: COLORS.background },
        textColor: COLORS.text,
        fontFamily: CANVAS_SANS,
        fontSize: 11,
        // The Lightweight Charts attribution is shown in the workstation's About menu instead.
        attributionLogo: false,
        panes: { separatorColor: COLORS.edge, separatorHoverColor: alpha(PALETTE.ink, 0.12), enableResize: true },
      },
      grid: { vertLines: { color: COLORS.grid }, horzLines: { color: COLORS.grid } },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: { color: COLORS.crosshair, width: 1, style: LineStyle.Dashed, labelBackgroundColor: COLORS.crosshairLabel },
        horzLine: { color: COLORS.crosshair, width: 1, style: LineStyle.Dashed, labelBackgroundColor: COLORS.crosshairLabel },
      },
      rightPriceScale: { borderColor: COLORS.edge, scaleMargins: { top: 0.14, bottom: 0.08 } },
      timeScale: { borderColor: COLORS.edge, timeVisible: true, secondsVisible: false, rightOffset: 4 },
    });
    const candles = chart.addSeries(CandlestickSeries, {
      upColor: COLORS.up,
      downColor: COLORS.down,
      wickUpColor: COLORS.up,
      wickDownColor: COLORS.down,
      borderVisible: false,
    });
    const volume = chart.addSeries(HistogramSeries, { priceFormat: { type: 'volume' }, priceScaleId: '', lastValueVisible: false, priceLineVisible: false });
    volume.priceScale().applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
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
    handlesRef.current = { chart, candles, display: null, volume, markers: markerApi, drawings: drawingsLayer, sessions: sessionLayer, collab: collabLayer };

    const onCrosshair = (param: MouseEventParams<Time>) => {
      const { hub: h, index: idx, instrument: inst, paneId: id, bars: list } = live.current;
      const nextHover = param.logical === undefined || param.point === undefined ? null : Math.min(Math.max(Math.round(param.logical), 0), list.length - 1);
      if (nextHover !== hoverRef.current) {
        hoverRef.current = nextHover;
        paintLegend();
      }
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
      drawnRef.current = [];
      lineLayoutRef.current = '';
      compareRef.current = { layout: '', series: [], drawn: [] };
      priceLinesRef.current = [];
      livePriceRef.current = null;
      lastTimeRef.current = null;
      haRef.current = [];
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
    const changed = grewByAtMostOne ? bars.slice(prev.length - 1) : [];
    const firstChanged = changed[0]?.ts_open ?? Number.POSITIVE_INFINITY;
    // Live ticks may already have drawn a newer candle: `update` cannot go back in time.
    if (grewByAtMostOne && (lastTimeRef.current === null || firstChanged >= lastTimeRef.current)) {
      // Replay steps and live bars: update the forming bar and append the next one without a full reload.
      for (const point of toCandles(changed)) handles.candles.update(point);
      for (const point of toVolume(changed, VOLUME_COLORS)) handles.volume.update(point);
      for (const bar of changed) updateDisplay(bar);
    } else {
      handles.candles.setData(toCandles(bars));
      handles.volume.setData(toVolume(bars, VOLUME_COLORS));
      handles.display?.setData(displayData(live.current.chartType, bars, haRef.current));
      if (!sameData) handles.chart.timeScale().fitContent();
    }
    lastTimeRef.current = bars.at(-1)?.ts_open ?? null;
    shownRef.current = { key: dataKey, bars };
    // A tick newer than this render's data is drawn again on top of it.
    const newest = liveTap !== null && liveKey !== null && liveKey === dataKey ? liveTap.latest(liveKey) : null;
    if (newest !== null && lastTimeRef.current !== null && newest.ts_open >= lastTimeRef.current && newest !== bars.at(-1)) {
      const [candle] = toCandles([newest]);
      const [vol] = toVolume([newest], VOLUME_COLORS);
      if (candle !== undefined) handles.candles.update(candle);
      if (vol !== undefined) handles.volume.update(vol);
      updateDisplay(newest);
      lastTimeRef.current = newest.ts_open;
    }
    const format = groupedPriceFormat(decimals);
    handles.candles.applyOptions({ priceFormat: format });
    handles.display?.applyOptions({ priceFormat: format });
    if (hoverRef.current !== null && hoverRef.current >= bars.length) hoverRef.current = null;
    paintLegend();
  }, [bars, dataKey, decimals, liveTap, liveKey]);

  // The chart type: candles and hollow candles restyle the main series; the others draw with a second series.
  useEffect(() => {
    const handles = handlesRef.current;
    if (handles === null) return;
    if (handles.display !== null) handles.chart.removeSeries(handles.display);
    handles.display = null;
    haRef.current = [];
    const line = { priceLineVisible: false, lastValueVisible: false };
    if (chartType === 'bars') handles.display = handles.chart.addSeries(BarSeries, { upColor: COLORS.up, downColor: COLORS.down, thinBars: false, ...line });
    else if (chartType === 'line') handles.display = handles.chart.addSeries(LineSeries, { color: COLORS.line, lineWidth: 2, crosshairMarkerRadius: 3, ...line });
    else if (chartType === 'area') {
      handles.display = handles.chart.addSeries(AreaSeries, {
        lineColor: COLORS.line,
        topColor: alpha(PALETTE.ink, 0.16),
        bottomColor: alpha(PALETTE.ink, 0),
        lineWidth: 2,
        crosshairMarkerRadius: 3,
        ...line,
      });
    } else if (chartType === 'heikin_ashi') {
      handles.display = handles.chart.addSeries(CandlestickSeries, { upColor: COLORS.up, downColor: COLORS.down, wickUpColor: COLORS.up, wickDownColor: COLORS.down, borderVisible: false, ...line });
    }
    const display = handles.display;
    if (display !== null) {
      // Under the (transparent) candles, whose primitives draw the drawings and sessions on top.
      display.setSeriesOrder(0);
      const { bars: list, decimals: d } = live.current;
      display.setData(displayData(chartType, list, haRef.current));
      display.applyOptions({ priceFormat: groupedPriceFormat(d) });
      const newest = newestBar();
      if (newest !== null && newest !== list.at(-1)) updateDisplay(newest);
    }
    styleSeries();
    if (wrapperRef.current !== null) wrapperRef.current.dataset.chartType = chartType;
  }, [chartType]);

  // Axis and crosshair labels in the chosen time zone.
  useEffect(() => {
    const chart = handlesRef.current?.chart;
    if (chart === undefined) return;
    const { timeFormatter, tickMarkFormatter } = zonedFormatters(timeZone);
    chart.applyOptions({ localization: { timeFormatter }, timeScale: { tickMarkFormatter } });
    if (wrapperRef.current !== null) wrapperRef.current.dataset.timeZone = timeZone;
  }, [timeZone]);

  // Live ticks: the newest bar, applied once per animation frame however fast trades arrive,
  // with a price line that flashes green or red when a trade moves the close.
  useEffect(() => {
    const handles = handlesRef.current;
    const wrapper = wrapperRef.current;
    if (handles === null || liveTap === null || liveKey === null || liveKey !== dataKey) return undefined;
    const { candles, volume } = handles;
    // The LIVE line carries the price label: the series' own last-value line and label step aside.
    styleSeries();
    // The line and its axis label take the forming candle's colour, as the last-value label does.
    const restColor = (bar: NormalizedBar | null) => (bar === null ? COLORS.live : bar.close >= bar.open ? COLORS.up : COLORS.down);
    const first = liveTap.latest(liveKey);
    const line = candles.createPriceLine({ price: first?.close ?? 0, color: restColor(first), lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: true, title: '' });
    livePriceRef.current = line;
    let previous = liveTap.latest(liveKey)?.close ?? null;
    let frame = 0;
    let flash = 0;
    let updates = 0;
    const apply = () => {
      frame = 0;
      const bar = liveTap.latest(liveKey);
      if (bar === null || handlesRef.current === null) return;
      if (lastTimeRef.current !== null && bar.ts_open < lastTimeRef.current) return;
      const [candle] = toCandles([bar]);
      const [vol] = toVolume([bar], VOLUME_COLORS);
      if (candle !== undefined) candles.update(candle);
      if (vol !== undefined) volume.update(vol);
      updateDisplay(bar);
      lastTimeRef.current = bar.ts_open;
      updates += 1;
      const moved = previous !== null && bar.close !== previous;
      const up = previous !== null && bar.close > previous;
      line.applyOptions({ price: bar.close, ...(moved ? { color: up ? COLORS.up : COLORS.down, lineWidth: 2 } : flash === 0 ? { color: restColor(bar) } : {}) });
      if (moved) {
        window.clearTimeout(flash);
        flash = window.setTimeout(() => {
          flash = 0;
          line.applyOptions({ color: restColor(liveTap.latest(liveKey)), lineWidth: 1 });
        }, FLASH_MS);
      }
      previous = bar.close;
      if (hoverRef.current === null) paintLegend();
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
        styleSeries();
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
      const draw = (series: IndicatorSeries, gaps: boolean) => {
        const line = linesRef.current[k];
        if (line !== undefined) drawnRef.current[k] = drawLine(line, drawnRef.current[k], series, times, stepMs, gaps);
        k += 1;
      };
      for (const overlay of overlayLines) draw({ name: overlay.name, offset: 0, values: Float64Array.from(overlay.values) }, true);
      for (const indicator of indicators) for (const series of indicator.series) draw(series, false);
      paintLegend();
      return;
    }
    lineLayoutRef.current = layout;
    for (const line of linesRef.current) chart.removeSeries(line);
    linesRef.current = [];
    drawnRef.current = [];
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
        drawnRef.current.push(drawLine(line, undefined, { name: overlay.name, offset: 0, values: Float64Array.from(overlay.values) }, times, stepMs, true));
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
              lineWidth: 1,
              priceLineVisible: false,
              lastValueVisible: false,
              crosshairMarkerRadius: 3,
            },
            pane,
          );
          drawnRef.current.push(drawLine(line, undefined, series, times, stepMs));
          linesRef.current.push(line);
        }
      }
    }
    setPaneCount(chart.panes().length);
    paintLegend();
    if (wrapperRef.current !== null) wrapperRef.current.dataset.overlayLines = String(bars.length > 0 ? overlayLines.length : 0);
  }, [bars, times, stepMs, indicators, overlayLines]);

  // Compared instruments: one line each on the price scale, which switches to percent.
  useEffect(() => {
    const handles = handlesRef.current;
    if (handles === null) return;
    const { chart } = handles;
    const state = compareRef.current;
    const layout = compare.map((c) => c.instrument).join('|');
    if (layout !== state.layout) {
      for (const line of state.series) chart.removeSeries(line);
      state.series = compare.map((c, k) =>
        chart.addSeries(LineSeries, {
          color: COLORS.compare[k % COLORS.compare.length] ?? COLORS.text,
          lineWidth: 2,
          title: c.instrument.split('@')[0] ?? c.instrument,
          priceLineVisible: false,
          lastValueVisible: true,
          crosshairMarkerRadius: 3,
        }),
      );
      state.layout = layout;
      state.drawn = [];
    }
    state.drawn = compare.map((c, k) => {
      const closes = alignCloses(c.instrument, c.bars, times);
      const line = state.series[k];
      return line === undefined ? { series: closes, times } : drawLine(line, state.drawn[k], closes, times, stepMs);
    });
    chart.priceScale('right').applyOptions({ mode: compare.length > 0 ? PriceScaleMode.Percentage : PriceScaleMode.Normal });
    paintLegend();
    if (wrapperRef.current !== null) wrapperRef.current.dataset.compare = String(compare.length);
  }, [compare, bars, times, stepMs]);

  // A date range picked in the bottom bar (`null` ends: the whole series).
  useEffect(() => {
    const handles = handlesRef.current;
    const { index: idx, bars: list } = live.current;
    if (rangeRequest === null || handles === null || idx === null || list.length === 0) return;
    const { fromMs, toMs } = rangeRequest;
    if (fromMs === null && toMs === null) {
      handles.chart.timeScale().fitContent();
      return;
    }
    const last = list.length - 1;
    const from = fromMs === null ? 0 : (idx.toLogical(fromMs) ?? 0);
    const to = toMs === null ? last + 4 : (idx.toLogical(toMs) ?? last);
    if (to > from) handles.chart.timeScale().setVisibleLogicalRange({ from, to });
  }, [rangeRequest]);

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

  useEffect(paintDrawings, [drawings, selectedDrawing, index, times, decimals, drawingPrefs.hidden]);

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
    if (tool === null && measuringRef.current !== null && !measuringRef.current.done) {
      measuringRef.current = null;
      paintDrawings();
    }
  }, [tool, pickMode]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || (placingRef.current === null && measuringRef.current === null)) return;
      placingRef.current = null;
      measuringRef.current = null;
      paintDrawings();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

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

  /** With the magnet on, a point jumps to the open, high, low or close of the bar under it. */
  function snap(anchor: Anchor): Anchor {
    const { drawingPrefs: prefs, bars: list, times: barTimes } = live.current;
    if (!prefs.magnet) return anchor;
    const bar = list[indexAtOrBefore(barTimes, anchor.time)];
    return bar === undefined ? anchor : { time: bar.ts_open, price: magnetPrice(anchor.price, bar) };
  }

  function finishPlacing(anchors: Anchor[]) {
    const placing = placingRef.current;
    placingRef.current = null;
    if (placing === null) return;
    callbacks.current.onDrawingCreate?.({ kind: placing.kind, anchors });
    paintDrawings();
  }

  /** Ends a zoom (the view moves to the dragged span) or a measurement (it stays until the next press). */
  function finishMeasure() {
    const measuring = measuringRef.current;
    const handles = handlesRef.current;
    if (measuring === null || handles === null) return;
    const { a, b, kind } = measuring.measure;
    if (kind === 'zoom') {
      measuringRef.current = null;
      const idx = live.current.index;
      const from = idx?.toLogical(Math.min(a.time, b.time)) ?? null;
      const to = idx?.toLogical(Math.max(a.time, b.time)) ?? null;
      if (from !== null && to !== null && to - from >= 1) handles.chart.timeScale().setVisibleLogicalRange({ from, to });
    } else {
      measuring.done = true;
    }
    paintDrawings();
    callbacks.current.onToolDone?.();
  }

  function onPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    callbacks.current.onActivate?.();
    const handles = handlesRef.current;
    const p = pointOf(event);
    if (handles === null || p === null || event.button !== 0) return;
    const raw = handles.drawings.toAnchor(p);
    if (raw === null) return;
    if (live.current.pickMode) {
      event.stopPropagation();
      callbacks.current.onPick?.(raw);
      return;
    }
    const measuring = measuringRef.current;
    if (measuring !== null && !measuring.done) {
      // A click (rather than a drag) started this one: the second click ends it.
      event.stopPropagation();
      measuring.measure = { ...measuring.measure, b: snap(raw) };
      finishMeasure();
      return;
    }
    if (measuring?.done === true) {
      measuringRef.current = null;
      paintDrawings();
    }
    const currentTool = live.current.tool;
    const prefs = live.current.drawingPrefs;
    if (currentTool !== null) {
      event.stopPropagation();
      const anchor = snap(raw);
      if (currentTool === 'zoom' || currentTool === 'ruler') {
        measuringRef.current = { measure: { kind: currentTool, a: anchor, b: anchor }, start: p, done: false };
        event.currentTarget.setPointerCapture(event.pointerId);
        paintDrawings();
        return;
      }
      const placing = placingRef.current;
      const count = ANCHOR_COUNT[currentTool];
      if (count === 'free') {
        placingRef.current = { kind: currentTool, anchors: [anchor], start: p, points: [p] };
        event.currentTarget.setPointerCapture(event.pointerId);
        paintDrawings();
        return;
      }
      if (count === 1) {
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
    const hit = prefs.hidden ? null : hitTest(handles.drawings.place(), p, live.current.selectedDrawing);
    const drawing = hit === null ? undefined : live.current.drawings.find((d) => d.id === hit.id);
    if (hit === null || drawing === undefined) {
      if (live.current.selectedDrawing !== null) callbacks.current.onDrawingSelect?.(null);
      return;
    }
    callbacks.current.onDrawingSelect?.(drawing.id);
    // Locked drawings can be selected (and deleted) but not moved: the chart pans instead.
    if (prefs.locked) return;
    event.stopPropagation();
    draggingRef.current = { original: drawing, current: drawing, anchor: hit.anchor, start: snap(raw) };
    handles.chart.applyOptions({ handleScroll: false, handleScale: false });
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function onPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    const handles = handlesRef.current;
    if (handles === null) return;
    const container = containerRef.current;
    const rect = container?.getBoundingClientRect();
    const p = rect === undefined ? null : { x: event.clientX - rect.left, y: event.clientY - rect.top };
    const raw = p === null ? null : handles.drawings.toAnchor(p);
    const anchor = raw === null ? null : snap(raw);
    const placing = placingRef.current;
    const dragging = draggingRef.current;
    const measuring = measuringRef.current;
    if (measuring !== null && !measuring.done && anchor !== null) {
      measuring.measure = { ...measuring.measure, b: anchor };
      paintDrawings();
      return;
    }
    if (placing !== null && anchor !== null && p !== null) {
      if (placing.points !== undefined) {
        const stroke = extendStroke(placing.anchors, placing.points, raw ?? anchor, p);
        placing.anchors = stroke.anchors;
        placing.points = stroke.points;
      } else {
        placing.anchors = [placing.anchors[0] ?? anchor, anchor];
      }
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
      const { tool: current, pickMode: picking, drawingPrefs: prefs, selectedDrawing: selected } = live.current;
      const over = current === null && !prefs.hidden && hitTest(handles.drawings.place(), p, selected) !== null;
      const overPin = handles.collab.pinAt(p) !== null;
      container.style.cursor =
        current === 'zoom' ? 'zoom-in' : current !== null || picking ? 'crosshair' : overPin ? 'pointer' : over ? (prefs.locked ? 'pointer' : 'move') : '';
    }
  }

  function onPointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    const handles = handlesRef.current;
    const container = containerRef.current;
    const rect = container?.getBoundingClientRect();
    const movedFrom = (start: Point) => rect !== undefined && Math.hypot(event.clientX - rect.left - start.x, event.clientY - rect.top - start.y) > DRAG_PX;
    const measuring = measuringRef.current;
    if (measuring !== null && !measuring.done) {
      // Press, drag and release measures at once; a click without moving waits for a second click.
      if (movedFrom(measuring.start)) finishMeasure();
      return;
    }
    const placing = placingRef.current;
    if (placing !== null) {
      if (placing.points !== undefined) {
        // A brush stroke ends with the button; a dot is not a stroke.
        if (placing.anchors.length >= 2) finishPlacing([...placing.anchors]);
        else {
          placingRef.current = null;
          paintDrawings();
        }
        return;
      }
      // Press, drag and release places both points; a click without moving waits for a second click.
      if (movedFrom(placing.start)) finishPlacing([...placing.anchors]);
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

  /** Opens the text editor on a note. */
  function editNote(drawing: Drawing, fallback?: Point) {
    const handles = handlesRef.current;
    if (handles === null || drawing.kind !== 'note' || live.current.drawingPrefs.locked) return;
    const at = handles.drawings.place().find((x) => x.drawing.id === drawing.id)?.box;
    const x = at?.x ?? fallback?.x;
    const y = at?.y ?? fallback?.y;
    if (x !== undefined && y !== undefined) setEditor({ drawing, x, y });
  }

  function onDoubleClick(event: React.MouseEvent<HTMLDivElement>) {
    const handles = handlesRef.current;
    const container = containerRef.current;
    if (handles === null || container === null || live.current.drawingPrefs.hidden) return;
    const rect = container.getBoundingClientRect();
    const p = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    const hit = hitTest(handles.drawings.place(), p, null);
    const drawing = hit === null ? undefined : live.current.drawings.find((d) => d.id === hit.id);
    if (drawing !== undefined) editNote(drawing, p);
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

  const legendIndicators = useMemo((): LegendIndicator[] => {
    let colour = 0;
    const rows: LegendIndicator[] = indicators.map((i) => ({
      id: i.spec.id,
      name: i.spec.name,
      outputs: i.series.map((s) => ({ name: s.name, color: COLORS.lines[colour++ % COLORS.lines.length] ?? COLORS.text })),
    }));
    compare.forEach((c, k) =>
      rows.push({
        id: `compare:${c.instrument}`,
        name: c.instrument.split('@')[0] ?? c.instrument,
        outputs: [{ name: c.instrument, color: COLORS.compare[k % COLORS.compare.length] ?? COLORS.text }],
      }),
    );
    return rows;
  }, [indicators, compare]);

  const selected = active && !drawingPrefs.hidden && editor === null ? drawings.find((d) => d.id === selectedDrawing) : undefined;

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
      {legend !== null && (
        <ChartLegend
          ref={legendRef}
          info={legend}
          indicators={legendIndicators}
          onRemoveIndicator={(id) => {
            if (id.startsWith('compare:')) onRemoveCompare?.(id.slice('compare:'.length));
            else onRemoveIndicator?.(id);
          }}
        >
          {legendExtra}
        </ChartLegend>
      )}
      {selected !== undefined && (
        <DrawingQuickBar
          drawing={selected}
          locked={drawingPrefs.locked}
          onEdit={() => editNote(selected)}
          onClone={onDrawingClone === undefined ? undefined : () => onDrawingClone(selected)}
          onToggleLock={onToggleLock}
          onDelete={onDrawingDelete === undefined ? undefined : () => onDrawingDelete(selected.id)}
        />
      )}
      {editor !== null && (
        <input
          data-testid="note-editor"
          aria-label="Annotation text"
          // The editor exists only while the user is writing the note.
          autoFocus
          defaultValue={editor.drawing.text === 'Note' ? '' : editor.drawing.text}
          placeholder="Annotation"
          className="absolute z-10 rounded-md bg-panel-raised px-1.5 text-xs text-ink"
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
