import { volumeProfile, type IndicatorSeries } from '@quantterminal/quant-wasm';
import type { NormalizedBar } from '@quantterminal/sdk';
import {
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  HistogramSeries,
  LineSeries,
  LineStyle,
  PriceScaleMode,
  TrackingModeExitMode,
  createChart,
  createSeriesMarkers,
  createTextWatermark,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type ITextWatermarkPluginApi,
  type Logical,
  type MouseEventParams,
  type SeriesMarker,
  type Time,
} from 'lightweight-charts';
import { Plus } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';

import {
  ANCHOR_COUNT,
  NEEDS_TEXT,
  PLACEHOLDER_TEXT,
  TimeIndex,
  isPosition,
  magnetPrice,
  moveDrawing,
  positionAnchors,
  type Anchor,
  type ChartTool,
  type Drawing,
  type DrawingKind,
  type Point,
} from '../drawings/model.ts';
import { constrain, finishPath, fixPoint, movePlacing, startPlacing, type Placing } from '../drawings/placing.ts';
import type { Measure } from '../drawings/primitive.ts';
import type { DrawingPrefs } from '../workspace/state.ts';
import { ChartLegend, type LegendAction, type LegendHandle, type LegendInfo, type LegendRow } from './ChartLegend.tsx';
import { DrawingQuickBar } from './DrawingQuickBar.tsx';
import type { ChartHandle, PaneMenu } from './handle.ts';
import type { DateStyle } from './dateStyle.ts';
import { DayBreakLayer, DayStarts, DAY_MS } from './dayBreaks.ts';
import { DisplaySeries, SERIES_KEYS, barStyle, candleColors, candlePaint, usesCandles } from './mainSeries.ts';
import { OrderLayer, type OrderLayerHandle } from './OrderLayer.tsx';
import { offsetAfterResize } from './resize.ts';
import { ScaleLabels, countdownText } from './scaleLabels.ts';
import { TouchAim, type AimTarget, type Aimed } from './TouchAim.tsx';
import { DEFAULT_CHART_SETTINGS, inksOf, type ChartSettings } from './settings.ts';
import { axisTimeLabel, zonedFormatters } from './timeFormat.ts';
import { NORMAL_SCALE, isPriceDriven, type ChartType, type PriceScale, type ScaleMode } from './types.ts';
import { CollabLayer, EMPTY_COLLAB_SCENE, type CollabScene } from '../collab/primitive.ts';
import { DrawingsPrimitive } from '../drawings/primitive.ts';
import type { ShapeWorld } from '../drawings/shapes.ts';
import { valueFormatter } from '../indicators/format.ts';
import type { ChartIndicator } from '../indicators/instance.ts';
import type { PlotLook } from '../indicators/looks.ts';
import { IndicatorLayer, type PaneBox } from '../indicators/layer.ts';
import { breakAtGaps, changedFrom, toLineData, type DrawnLine } from '../indicators/series.ts';
import { EMPTY_SCENE, type OverlayLine, type SessionScene } from '../sessions/model.ts';
import { SessionLayer } from '../sessions/primitive.ts';
import type { LiveTap } from '../live/store.ts';
import type { OrderLine } from '../trade/orders.ts';
import { barEnd, spanOf } from '../workspace/barSpan.ts';
import { indexAtOrBefore, type SyncHub } from '../workspace/sync.ts';
import { hasRisen, priceDecimals, toCandles, toChartTime, toVolume } from './adapters.ts';
import { groupedPriceFormat, priceFormatter } from './priceFormat.ts';
import { cn } from '../ui/cn.ts';
import { formatPercent } from '../ui/format.ts';
import { alpha, CANVAS_SANS, isLight, neutralsOn, PALETTE, SERIES_COLORS } from '../ui/palette.ts';
import type { LineDash } from '../ui/style.tsx';

const COLORS = {
  text: PALETTE.muted,
  edge: PALETTE.line,
  crosshairLabel: PALETTE.edge,
  live: PALETTE.ink,
} as const;

const SCALE_MODES: Record<ScaleMode, PriceScaleMode> = {
  normal: PriceScaleMode.Normal,
  log: PriceScaleMode.Logarithmic,
  percent: PriceScaleMode.Percentage,
  indexed: PriceScaleMode.IndexedTo100,
};

const DASH_STYLES: Record<LineDash, LineStyle> = { solid: LineStyle.Solid, dashed: LineStyle.Dashed, dotted: LineStyle.Dotted };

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

/** How often the lines at the bid and the ask follow the book. */
const QUOTE_MS = 250;
/** How long the live price line stays green or red after a trade moves it. */
const FLASH_MS = 300;
/** Scrolling to within this many bars of the first one asks for older bars. */
const OLDER_MARGIN_BARS = 3;

/** Milliseconds a pane ignores its own range events after a synced change. */
const SYNC_SETTLE_MS = 150;

/** Pixels per bar of a chart that has more bars than fit, and the most a short series is spread to. */
const BAR_SPACING = 6;
const MAX_SPREAD = 14;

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

/** A price alert on this chart's instrument. Its line can be dragged to another price. */
export interface ChartAlert {
  id: string;
  price: number;
  /** It watches a drawing: only a label on the price scale says where that is now. */
  follows?: boolean;
}

/** A new drawing, before the workspace gives it an id and owner. */
export type NewDrawing = Pick<Drawing, 'kind' | 'anchors' | 'text' | 'style' | 'props'>;

interface ChartPaneProps {
  paneId?: string;
  instrument?: string | null;
  bars: readonly NormalizedBar[];
  /** Identity of the data shown: the chart fits its content when it changes. */
  dataKey?: string;
  indicators?: readonly ChartIndicator[];
  markers?: readonly ChartMarker[];
  priceLines?: readonly ChartPriceLine[];
  alerts?: readonly ChartAlert[];
  onAlertMove?: (id: string, price: number) => void;
  /** Orders and positions on this chart's market. */
  orders?: readonly OrderLine[];
  /** Lines of `orders` with a change under way. */
  ordersBusy?: ReadonlySet<string>;
  /** The best bid and ask of the market while it streams, for the lines at both. */
  best?: (() => { bid: number | null; ask: number | null }) | null;
  /** The price a day ago, which the change beside the newest price is counted from. */
  dayReference?: number | null;
  /** The market's newest price, which a chart of Heikin Ashi bars or bricks does not show. */
  marketPrice?: number | null;
  /** An order was dragged to `price` with the market at `last`. */
  onOrderMove?: (line: OrderLine, price: number, last: number | null) => void;
  onOrderClose?: (line: OrderLine) => void;
  onOrderReverse?: (line: OrderLine) => void;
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
  /** Set while a replay asks where to start: a click on a bar passes its time, and the bars after the pointer are dimmed. The chart still scrolls. */
  onReplayPick?: ((time: number) => void) | null;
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
  onIndicator?: (key: string, action: LegendAction) => void;
  onRemoveCompare?: (instrument: string) => void;
  settings?: ChartSettings;
  scale?: PriceScale;
  /** Height of one X or O of a point and figure chart. */
  boxSize?: number;
  /** A right click, or the + beside the price scale: what was under the pointer. */
  onMenu?: (menu: PaneMenu) => void;
  /** Receives the pane's commands while it is on screen. */
  onHandle?: (paneId: string, handle: ChartHandle | null) => void;
  /** Whether the price scale fits itself to the bars (dragging the scale turns that off). */
  onAutoScale?: (on: boolean) => void;
  /** The bar under the crosshair, by index; `null` when it leaves the chart. */
  onHover?: (index: number | null) => void;
  /** A double click on a drawing that has no text of its own to edit. */
  onDrawingOpen?: (drawing: Drawing) => void;
  /** A zoom or measurement finished (the workspace returns to the cursor unless tools stay on). */
  onToolDone?: () => void;
  onDrawingDelete?: (id: string) => void;
  onDrawingClone?: (drawing: Drawing) => void;
  onDrawingAlert?: (drawing: Drawing) => void;
  /** Set in the phone layout: tools aim with a crosshair a finger pushes, holding opens menus, and this puts the tool down. */
  onToolCancel?: (() => void) | undefined;
}

interface ChartHandles {
  chart: IChartApi;
  candles: ISeriesApi<'Candlestick'>;
  /** The series drawn in place of the candles, for every type but plain candles and bricks. */
  display: DisplaySeries | null;
  volume: ISeriesApi<'Histogram'>;
  markers: ISeriesMarkersPluginApi<Time>;
  drawings: DrawingsPrimitive;
  sessions: SessionLayer;
  collab: CollabLayer;
  indicators: IndicatorLayer;
  labels: ScaleLabels;
  dayBreaks: DayBreakLayer;
  watermark: ITextWatermarkPluginApi<Time>;
}

interface Dragging {
  original: Drawing;
  current: Drawing;
  anchor: number | null;
  start: Anchor;
  /** From the finger to the point it moves, so that the point does not jump under it. */
  grip: Point;
}

/** An alert line being dragged. */
interface DraggingAlert {
  id: string;
  line: IPriceLine;
  price: number;
}

interface Measuring {
  measure: Measure;
  start: Point;
  /** A finished measurement stays on the chart until the next press. */
  done: boolean;
}

/** A finger on the chart that has not moved yet. */
interface Pressing {
  p: Point;
  /** Opens the menu when the finger stays. */
  hold: number;
}

interface NoteEditor {
  drawing: Drawing;
  x: number;
  y: number;
}

const NO_INDICATORS: readonly ChartIndicator[] = [];
const NO_MARKERS: readonly ChartMarker[] = [];
const NO_PRICE_LINES: readonly ChartPriceLine[] = [];
const NO_ALERTS: readonly ChartAlert[] = [];
const NO_ORDERS: readonly OrderLine[] = [];
const NONE_BUSY: ReadonlySet<string> = new Set();
const NO_DRAWINGS: readonly Drawing[] = [];
const NO_LINES: readonly OverlayLine[] = [];
const NO_COMPARE: readonly CompareSeries[] = [];
const TRANSPARENT = 'rgba(0, 0, 0, 0)';
const NO_BOXES: readonly PaneBox[] = [];
/** The outputs an indicator's legend shows: those on the chart. A pattern shows its marks instead. */
/** What a legend row shows the values of: the drawn outputs, and of a set of levels only the first (the others are named on the chart). */
const legendOutputs = (i: ChartIndicator): IndicatorSeries[] => {
  if (i.spec.category === 'pattern') return [];
  const drawn = i.series.filter((s) => i.look.plots[s.name]?.hidden === false);
  return i.look.plots[drawn[0]?.name ?? '']?.tag === undefined ? drawn : drawn.slice(0, 1);
};
/** Values take the colour of their line; those of a plot coloured by its value stay neutral. */
const legendColor = (look: PlotLook | undefined): string => (look === undefined || look.tone !== undefined || look.toneBy !== undefined ? COLORS.text : look.color);
/** Compared instruments take their colours from the end of the list, indicators from its start. */
const compareColor = (k: number): string => SERIES_COLORS[(SERIES_COLORS.length - 1 - k + SERIES_COLORS.length * 4) % SERIES_COLORS.length] ?? COLORS.text;
/** Tools a finger draws with directly. */
const freehand = (tool: ChartTool): boolean => tool !== 'zoom' && tool !== 'ruler' && ANCHOR_COUNT[tool] === 'free';
/** Pixels the pointer must travel for a press to count as a drag. */
const DRAG_PX = 5;
/** How close to an alert's line the pointer picks it up. */
const ALERT_PX = 5;
/** How far from a line or a point a finger still means it. */
const FINGER_PX = 14;
/** A finger that rests this long asks for the menu of what is under it. */
const HOLD_MS = 450;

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

const volumeColors = ({ upColor, downColor, colorBy }: ChartSettings) => ({ up: alpha(upColor, 0.22), down: alpha(downColor, 0.22), by: colorBy });

/** What the colours of single bars depend on: once it changes, all of them are drawn again. */
const paintOf = (look: ChartSettings, type: ChartType): string => JSON.stringify([look.colorBy === 'previous' && usesCandles(type) ? SERIES_KEYS.map((key) => look[key]) : null, volumeColors(look)]);

/** Candles take their colours from the bar before only as long as they are drawn: unseen ones stay unseen. */
const candlePainter = (look: ChartSettings, type: ChartType) => (look.colorBy === 'previous' && usesCandles(type) ? (bar: NormalizedBar, before: NormalizedBar | undefined) => candlePaint(look, hasRisen(bar, before, 'previous')) : null);

/** The Rust core's volume profile of `bars`, for the fixed range drawing. */
const profileOf: ShapeWorld['profile'] = (bars, rows, area) =>
  volumeProfile(
    bars.map((b) => b.high),
    bars.map((b) => b.low),
    bars.map((b) => b.volume),
    rows,
    area,
  );

/**
 * One Lightweight Charts v5 chart: the bars in any chart type, a volume overlay, compared
 * instruments in percent, any number of indicators (over price, or each in its own pane below),
 * event markers, the legends, labels on the price scale, and the drawings layer with its pointer
 * tools (drawings, brush, zoom, ruler; magnet, lock and hide). The pane publishes its crosshair
 * and visible range to the sync hub and follows what other panes publish.
 */
export function ChartPane({
  paneId = 'p0',
  instrument = null,
  bars,
  dataKey = '',
  indicators = NO_INDICATORS,
  markers = NO_MARKERS,
  priceLines = NO_PRICE_LINES,
  alerts = NO_ALERTS,
  onAlertMove,
  orders = NO_ORDERS,
  ordersBusy = NONE_BUSY,
  best = null,
  dayReference = null,
  marketPrice = null,
  onOrderMove,
  onOrderClose,
  onOrderReverse,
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
  onReplayPick = null,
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
  onIndicator,
  onRemoveCompare,
  settings = DEFAULT_CHART_SETTINGS,
  scale = NORMAL_SCALE,
  boxSize = 1,
  onMenu,
  onHandle,
  onAutoScale,
  onHover,
  onDrawingOpen,
  onToolDone,
  onDrawingDelete,
  onDrawingClone,
  onDrawingAlert,
  onToolCancel,
}: ChartPaneProps) {
  const wrapperRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const handlesRef = useRef<ChartHandles | null>(null);
  /** Session VWAP and its bands. */
  const overlayRef = useRef<{ layout: string; series: ISeriesApi<'Line'>[]; drawn: DrawnLine[] }>({ layout: '', series: [], drawn: [] });
  const compareRef = useRef<{ layout: string; series: ISeriesApi<'Line'>[]; drawn: DrawnLine[] }>({ layout: '', series: [], drawn: [] });
  const priceLinesRef = useRef<IPriceLine[]>([]);
  const alertLinesRef = useRef(new Map<string, IPriceLine>());
  const draggingAlertRef = useRef<DraggingAlert | null>(null);
  const ordersRef = useRef<OrderLayerHandle>(null);
  /** The chart and its main series, for the layers that are components of their own. */
  const [canvas, setCanvas] = useState<Pick<ChartHandles, 'chart' | 'candles'> | null>(null);
  const shownRef = useRef<{ key: string; bars: readonly NormalizedBar[] }>({ key: '\u0000', bars: [] });
  /** `ts_open` of the newest candle the series holds (React data or live ticks). */
  const lastTimeRef = useRef<number | null>(null);
  const livePriceRef = useRef<IPriceLine | null>(null);
  /** The colours the candles and the volume on the chart were given. */
  const paintedRef = useRef('');
  const dayStartsRef = useRef<DayStarts>(null);
  dayStartsRef.current ??= new DayStarts();
  const plusRef = useRef<HTMLButtonElement>(null);
  /** The replay start under the pointer: its layer, the pointer's x, and where the button went down. */
  const cutRef = useRef<HTMLDivElement>(null);
  const cutXRef = useRef<number | null>(null);
  const cutDownRef = useRef<Point | null>(null);
  /** The price beside the crosshair, for the + button. */
  const pointedPriceRef = useRef<number | null>(null);
  /** The crosshair over the price pane, while the pointer is there. */
  const pointerRef = useRef<Point | null>(null);
  const autoScaleRef = useRef(true);
  const placingRef = useRef<Placing | null>(null);
  const draggingRef = useRef<Dragging | null>(null);
  const measuringRef = useRef<Measuring | null>(null);
  const pressingRef = useRef<Pressing | null>(null);
  const legendRef = useRef<LegendHandle>(null);
  /** Bar index under the crosshair; `null` shows the newest bar in the legend. */
  const hoverRef = useRef<number | null>(null);
  const settleUntilRef = useRef(0);
  const [paneCount, setPaneCount] = useState(1);
  const [boxes, setBoxes] = useState<readonly PaneBox[]>(NO_BOXES);
  const [editor, setEditor] = useState<NoteEditor | null>(null);
  const tipRef = useRef<HTMLDivElement>(null);

  const times = useMemo(() => bars.map((bar) => bar.ts_open), [bars]);
  const stepMs = useMemo(() => {
    const first = bars[0];
    return first === undefined ? 60_000 : spanOf(first.timeframe);
  }, [bars]);
  const index = useMemo(() => (times.length > 0 ? new TimeIndex(times, stepMs) : null), [times, stepMs]);
  const ownDecimals = useMemo(() => priceDecimals(bars), [bars]);
  const decimals = settings.decimals ?? ownDecimals;
  /** Formats of every indicator value, in the order the legend shows them. */
  const formats = useMemo(() => indicators.map((i) => valueFormatter(i, decimals)), [indicators, decimals]);
  const dateStyle = useMemo((): DateStyle => ({ dateFormat: settings.dateFormat, weekday: settings.weekday, hours12: settings.hours12 }), [settings.dateFormat, settings.weekday, settings.hours12]);
  const phone = onToolCancel !== undefined;
  const liveOn = liveTap !== null && liveKey !== null && liveKey === dataKey;

  // Everything the event handlers read, kept current without re-subscribing them.
  const now = { bars, times, index, instrument, paneId, hub, drawings, selectedDrawing, tool, decimals, pickMode, picksReplay: onReplayPick !== null, chartType, drawingPrefs, alerts, indicators, formats, liveOn, liveTap, liveKey, stepMs, settings, scale, timeZone, dateStyle, dayReference, phone };
  const live = useRef(now);
  live.current = now;
  const handlers = { onActivate, onAlertMove, onOrderMove, onOrderClose, onOrderReverse, onDrawingCreate, onDrawingChange, onDrawingSelect, onDrawingOpen, onPick, onReplayPick, onPinSelect, onNeedOlder, onToolDone, onMenu, onAutoScale, onHover, onIndicator };
  const callbacks = useRef(handlers);
  callbacks.current = handlers;

  /** Repaints the drawings layer from the props plus any drag, placement or measurement in progress. */
  const paintDrawings = () => {
    const handles = handlesRef.current;
    if (handles === null) return;
    const { drawings: list, selectedDrawing: selected, index: idx, bars: shown, times: barTimes, decimals: d, drawingPrefs: prefs, timeZone: zone, dateStyle: dates } = live.current;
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
      bars: shown,
      barTimes,
      priceDecimals: d,
      formatTime: (time) => axisTimeLabel(time, zone, dates),
      profile: profileOf,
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

  /** The bar ahead of `bar`, which may be newer than the ones React knows. */
  const barBefore = (bar: NormalizedBar): NormalizedBar | undefined => {
    const { bars: list } = live.current;
    const last = list.at(-1);
    return last !== undefined && last.ts_open < bar.ts_open ? last : list.at(-2);
  };

  /** The colour of the newest bar, for what stands beside its price. */
  const newestColor = (bar: NormalizedBar): string => {
    const { upColor, downColor, colorBy } = live.current.settings;
    return hasRisen(bar, barBefore(bar), colorBy) ? upColor : downColor;
  };

  /** What stands before the newest price on the scale: the market's name and its change over the day. */
  const priceTitle = (price: number | undefined): string => {
    const { settings: look, dayReference: day, instrument: market } = live.current;
    const parts: string[] = [];
    if (look.nameLabel && market !== null) parts.push(market.split('@')[0] ?? market);
    if (look.percentLabel && day !== null && day !== 0 && price !== undefined) parts.push(formatPercent((price - day) / Math.abs(day), 2, true).replace('-', '−'));
    return parts.join('  ');
  };

  /** Writes the legend for the bar under the crosshair, or the newest bar. */
  const paintLegend = () => {
    const legendApi = legendRef.current;
    if (legendApi === null) return;
    const { bars: list, decimals: d, indicators: shown, formats: format } = live.current;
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
    const text = (value: number | undefined, as: (v: number) => string) => (value === undefined || !Number.isFinite(value) ? '∅' : as(value));
    const values: string[] = [];
    shown.forEach((indicator, k) => {
      const as = format[k] ?? String;
      // A shifted line shows the value drawn at the bar, not the one computed from it.
      for (const series of legendOutputs(indicator)) {
        const place = at - series.offset;
        // A script that has not seen the newest bar yet shows its last value rather than none.
        values.push(text(indicator.script !== undefined && hover === null ? series.values[Math.min(place, series.values.length - 1)] : series.values[place], as));
      }
    });
    for (const line of compareRef.current.drawn) values.push(text(line.series.values[at], priceFormatter(Math.min(Math.max(d, 2), 6))));
    legendApi.set(bar, previous, d, values, hover !== null);
  };

  /** The bar the legend describes: the one under the crosshair, or the newest for `null`. */
  const hoverBar = (at: number | null) => {
    if (at === hoverRef.current) return;
    hoverRef.current = at;
    paintLegend();
    callbacks.current.onHover?.(at);
  };

  /** Colours and labels of the main series; the candles step aside when another series draws the bars. */
  const styleSeries = () => {
    const handles = handlesRef.current;
    if (handles === null) return;
    const { chartType: type, liveOn: on, settings: look } = live.current;
    const newest = on ? null : newestBar();
    const labels = { priceLineVisible: !on && look.priceLine, lastValueVisible: !on, title: newest === null ? '' : priceTitle(newest.close) };
    // A candle without a body has no colour to give its label.
    if (usesCandles(type)) handles.candles.applyOptions({ ...candleColors(look, type), ...labels, priceLineColor: newest === null ? '' : newestColor(newest) });
    else {
      handles.candles.applyOptions({
        upColor: TRANSPARENT,
        downColor: TRANSPARENT,
        wickVisible: false,
        borderVisible: false,
        priceLineVisible: false,
        lastValueVisible: false,
        title: '',
      });
    }
    handles.display?.api.applyOptions(labels);
  };

  /** The time left in the forming bar, under the newest price. */
  const paintCountdown = () => {
    const handles = handlesRef.current;
    if (handles === null) return;
    const { settings: look, chartType: type, liveOn: on } = live.current;
    const bar = look.countdown && !isPriceDriven(type) ? newestBar() : null;
    const text = bar === null ? null : countdownText(barEnd(bar.ts_open, bar.timeframe), Date.now());
    const color = bar === null ? look.upColor : ((on ? null : handles.display?.labelColor(bar.close)) ?? newestColor(bar));
    handles.labels.setScene({ countdown: bar === null || text === null ? null : { price: bar.close, text, color } });
  };

  /** Follows the bars on screen: the high and low labels, and the base of a baseline chart. */
  const paintVisible = () => {
    const handles = handlesRef.current;
    if (handles === null) return;
    const { settings: look, bars: list, decimals: d, chartType: type } = live.current;
    const range = handles.chart.timeScale().getVisibleLogicalRange();
    const from = range === null ? 0 : Math.max(0, Math.ceil(range.from));
    const to = range === null ? -1 : Math.min(list.length - 1, Math.floor(range.to));
    const first = list[from];
    if (type === 'baseline' && first !== undefined) handles.display?.setBase(first.close);
    let [high, low] = [Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY];
    if (look.highLow) {
      for (let i = from; i <= to; i += 1) {
        high = Math.max(high, list[i]?.high ?? high);
        low = Math.min(low, list[i]?.low ?? low);
      }
    }
    handles.labels.setScene({ high: Number.isFinite(high) ? high : null, low: Number.isFinite(low) ? low : null, format: priceFormatter(d) });
  };

  /** Tells the shell when the price scale starts or stops fitting itself. */
  const reportAutoScale = () => {
    const on = handlesRef.current?.chart.priceScale('right').options().autoScale ?? true;
    if (on === autoScaleRef.current) return;
    autoScaleRef.current = on;
    if (wrapperRef.current !== null) wrapperRef.current.dataset.autoScale = String(on);
    callbacks.current.onAutoScale?.(on);
  };

  /** Puts every bar on the chart again, live ticks included. */
  const drawBars = () => {
    const handles = handlesRef.current;
    if (handles === null) return;
    const { bars: list, settings: look, chartType: type } = live.current;
    handles.candles.setData(toCandles(list, candlePainter(look, type)));
    handles.volume.setData(toVolume(list, volumeColors(look)));
    handles.display?.setData(list);
    paintedRef.current = paintOf(look, type);
    lastTimeRef.current = list.at(-1)?.ts_open ?? null;
    drawTick();
  };

  /** Draws the newest bar over what React has of it. */
  const drawTick = () => {
    const handles = handlesRef.current;
    const { bars: list, settings: look, chartType: type } = live.current;
    const newest = newestBar();
    if (handles === null || newest === null || newest === list.at(-1) || lastTimeRef.current === null || newest.ts_open < lastTimeRef.current) return;
    const before = barBefore(newest);
    for (const candle of toCandles([newest], candlePainter(look, type), before)) handles.candles.update(candle);
    for (const point of toVolume([newest], volumeColors(look), before)) handles.volume.update(point);
    handles.display?.update(newest);
    lastTimeRef.current = newest.ts_open;
  };

  /** The newest bars at a readable width; a short series is spread out, up to a limit. */
  const showNewest = () => {
    const handles = handlesRef.current;
    if (handles === null) return;
    const { bars: list, settings: look } = live.current;
    const width = handles.chart.timeScale().width() || Math.max(0, (containerRef.current?.clientWidth ?? 0) - 64);
    const spacing = Math.min(MAX_SPREAD, Math.max(BAR_SPACING, width / (list.length + look.marginRight)));
    handles.chart.timeScale().applyOptions({ barSpacing: spacing, rightOffset: look.marginRight });
    handles.chart.timeScale().scrollToPosition(look.marginRight, false);
  };

  /** Where the indicators' own panes are now. */
  const measurePanes = () => {
    const handles = handlesRef.current;
    const container = containerRef.current;
    if (handles === null || container === null) return;
    const next = handles.indicators.boxes(container);
    setBoxes((old) => (JSON.stringify(old) === JSON.stringify(next) ? old : next));
  };

  useEffect(() => {
    const container = containerRef.current;
    if (container === null) return undefined;
    const chart = createChart(container, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: PALETTE.panel },
        textColor: COLORS.text,
        fontFamily: CANVAS_SANS,
        fontSize: DEFAULT_CHART_SETTINGS.scaleSize,
        // The Lightweight Charts attribution is shown in the workstation's About menu instead.
        attributionLogo: false,
        panes: { separatorColor: COLORS.edge, separatorHoverColor: alpha(PALETTE.ink, 0.12), enableResize: true },
      },
      crosshair: { mode: CrosshairMode.Normal, vertLine: { labelBackgroundColor: COLORS.crosshairLabel }, horzLine: { labelBackgroundColor: COLORS.crosshairLabel } },
      rightPriceScale: { borderColor: COLORS.edge, scaleMargins: { top: 0.14, bottom: 0.08 } },
      timeScale: { borderColor: COLORS.edge, timeVisible: true, secondsVisible: false, rightOffset: DEFAULT_CHART_SETTINGS.marginRight, minBarSpacing: 0.05 },
    });
    const candles = chart.addSeries(CandlestickSeries, { ...candleColors(DEFAULT_CHART_SETTINGS) });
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
    const labels = new ScaleLabels();
    candles.attachPrimitive(labels);
    const dayBreaks = new DayBreakLayer();
    candles.attachPrimitive(dayBreaks);
    // Free space right of the newest bar is kept in bars, so in a chart made narrower it would push the bars off
    // screen. It shrinks and grows with the chart instead.
    let width = chart.timeScale().width();
    const onWidth = (next: number) => {
      const offset = offsetAfterResize(chart.timeScale().scrollPosition(), width, next, live.current.settings.marginRight);
      width = next;
      if (offset !== null) chart.timeScale().scrollToPosition(offset, false);
    };
    chart.timeScale().subscribeSizeChange(onWidth);
    const main = chart.panes()[0];
    if (main === undefined) return undefined;
    handlesRef.current = {
      chart,
      candles,
      display: null,
      volume,
      markers: createSeriesMarkers(candles, []),
      drawings: drawingsLayer,
      sessions: sessionLayer,
      collab: collabLayer,
      indicators: new IndicatorLayer(chart, candles),
      labels,
      dayBreaks,
      watermark: createTextWatermark(main, { visible: false }),
    };
    setCanvas({ chart, candles });

    /** What a script says about the place under the pointer, beside it. */
    const showTip = (point: Point | null, pane: number) => {
      const tip = tipRef.current;
      if (tip === null) return;
      const text = point === null ? null : (handlesRef.current?.indicators.tipAt(pane, point.x, point.y) ?? null);
      if (text === null || point === null) {
        if (tip.style.visibility !== 'hidden') tip.style.visibility = 'hidden';
        return;
      }
      if (tip.textContent !== text) tip.textContent = text;
      const top = (chart.panes()[pane]?.getHTMLElement()?.getBoundingClientRect().top ?? 0) - container.getBoundingClientRect().top;
      const { clientWidth: width, clientHeight: height } = container;
      tip.style.left = `${Math.max(4, point.x + 14 + tip.offsetWidth > width ? point.x - 10 - tip.offsetWidth : point.x + 14)}px`;
      tip.style.top = `${Math.max(4, Math.min(top + point.y + 14, height - tip.offsetHeight - 4))}px`;
      tip.style.visibility = 'visible';
    };

    const onCrosshair = (param: MouseEventParams<Time>) => {
      const { hub: h, index: idx, instrument: inst, paneId: id, bars: list } = live.current;
      const nextHover = param.logical === undefined || param.point === undefined ? null : Math.min(Math.max(Math.round(param.logical), 0), list.length - 1);
      hoverBar(nextHover);
      // Redrawing the chart and another pane's crosshair arrive without an event: the pointer is where it was.
      const fromUser = param.sourceEvent !== undefined;
      const plus = plusRef.current;
      if (fromUser || param.point === undefined) showTip(param.point ?? null, param.paneIndex ?? 0);
      if (fromUser || param.point === undefined) {
        const at = param.point !== undefined && (param.paneIndex ?? 0) === 0 ? param.point : null;
        pointerRef.current = at;
        const price = at === null ? null : candles.coordinateToPrice(at.y);
        // A chart opened under the pointer has no price axis yet, and the button would cover the axis once it has.
        const axis = chart.priceScale('right').width();
        if (at !== null && price !== null && axis > 0 && plus !== null) {
          pointedPriceRef.current = price;
          plus.style.transform = `translateY(${Math.round(at.y) - 10}px)`;
          plus.style.right = `${axis + 1}px`;
          plus.style.visibility = 'visible';
        } else if (plus?.matches(':hover') === false) plus.style.visibility = 'hidden';
      }
      if (h === null) return;
      if (param.point === undefined || param.logical === undefined) {
        // Only the pane the others follow is heard, so a follower whose crosshair goes changes nothing.
        h.publishCrosshair({ source: id, instrument: inst, time: null, price: null });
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
      paintVisible();
      paintCut();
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

    // A double click on an indicator opens its settings.
    const onDouble = (param: MouseEventParams<Time>) => {
      const key = param.hoveredSeries === undefined ? null : (handlesRef.current?.indicators.keyOf(param.hoveredSeries) ?? null);
      if (key !== null) callbacks.current.onIndicator?.(key, 'settings');
    };
    chart.subscribeDblClick(onDouble);

    return () => {
      chart.unsubscribeDblClick(onDouble);
      chart.unsubscribeCrosshairMove(onCrosshair);
      chart.timeScale().unsubscribeVisibleLogicalRangeChange(onRange);
      chart.timeScale().unsubscribeSizeChange(onWidth);
      handlesRef.current = null;
      overlayRef.current = { layout: '', series: [], drawn: [] };
      compareRef.current = { layout: '', series: [], drawn: [] };
      priceLinesRef.current = [];
      alertLinesRef.current = new Map();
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
        if (bar === undefined) {
          handles.chart.clearCrosshairPosition();
          delete container.dataset.crosshair;
          hoverBar(null);
          return;
        }
        const price = event.instrument === inst && event.price !== null ? event.price : bar.close;
        handles.chart.setCrosshairPosition(price, toChartTime(bar.ts_open), handles.candles);
        container.dataset.crosshair = String(bar.ts_open);
        // A crosshair placed or cleared from here raises no event, so the legend is told directly.
        hoverBar(at);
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
      const before = bars[prev.length - 2];
      for (const point of toCandles(changed, candlePainter(settings, chartType), before)) handles.candles.update(point);
      for (const point of toVolume(changed, volumeColors(settings), before)) handles.volume.update(point);
      for (const bar of changed) handles.display?.update(bar);
      lastTimeRef.current = bars.at(-1)?.ts_open ?? null;
      drawTick();
    } else {
      drawBars();
      if (!sameData) showNewest();
    }
    shownRef.current = { key: dataKey, bars };
    const format = groupedPriceFormat(decimals);
    handles.candles.applyOptions({ priceFormat: format });
    handles.display?.api.applyOptions({ priceFormat: format });
    if (hoverRef.current !== null && hoverRef.current >= bars.length) hoverRef.current = null;
    if (!liveOn) styleSeries();
    paintLegend();
    paintVisible();
    paintCountdown();
  }, [bars, dataKey, decimals, liveTap, liveKey]);

  // The chart type: candles restyle the main series, the others draw with a second one.
  useEffect(() => {
    const handles = handlesRef.current;
    if (handles === null) return;
    handles.display?.remove();
    handles.display = null;
    if (!usesCandles(chartType)) {
      handles.display = new DisplaySeries(handles.chart, chartType, settings, boxSize);
      handles.display.api.applyOptions({ priceFormat: groupedPriceFormat(live.current.decimals) });
    }
    if (paintedRef.current !== paintOf(settings, chartType)) drawBars();
    else {
      const { bars: list } = live.current;
      const newest = newestBar();
      handles.display?.setData(list);
      if (newest !== null && newest !== list.at(-1)) handles.display?.update(newest);
    }
    styleSeries();
    paintVisible();
    paintCountdown();
    if (wrapperRef.current !== null) wrapperRef.current.dataset.chartType = chartType;
  }, [chartType, boxSize, ...SERIES_KEYS.map((key) => settings[key])]);

  // Everything else the chart settings and the price scale decide.
  const inks = inksOf(settings);
  useEffect(() => {
    const handles = handlesRef.current;
    if (handles === null) return;
    const { chart, volume, watermark, labels } = handles;
    const grid = (on: boolean) => ({ color: alpha(inks.gridColor, settings.gridOpacity), style: DASH_STYLES[settings.gridDash], visible: on });
    const neutral = neutralsOn(settings.background);
    const crosshair = { color: inks.crosshairColor, width: settings.crosshairWidth, style: DASH_STYLES[settings.crosshairDash] };
    chart.applyOptions({
      layout: {
        background:
          settings.backgroundTo === null ? { type: ColorType.Solid, color: settings.background } : { type: ColorType.VerticalGradient, topColor: settings.background, bottomColor: settings.backgroundTo },
        textColor: inks.scaleColor,
        fontSize: settings.scaleSize,
        panes: { separatorColor: neutral.line, separatorHoverColor: alpha(neutral.ink, 0.12) },
      },
      grid: { vertLines: grid(settings.grid === 'both' || settings.grid === 'vertical'), horzLines: grid(settings.grid === 'both' || settings.grid === 'horizontal') },
      crosshair: { vertLine: crosshair, horzLine: crosshair },
      timeScale: { rightOffset: settings.marginRight, borderColor: neutral.line },
    });
    chart.priceScale('right').applyOptions({
      // Instruments of different prices only compare as changes from the same bar.
      mode: compare.length > 0 && scale.mode !== 'indexed' ? PriceScaleMode.Percentage : SCALE_MODES[scale.mode],
      invertScale: scale.inverted,
      borderColor: neutral.line,
      scaleMargins: { top: settings.marginTop / 100, bottom: settings.marginBottom / 100 },
    });
    labels.setScene({ size: settings.scaleSize });
    volume.applyOptions({ visible: settings.volume });
    livePriceRef.current?.applyOptions({ lineVisible: settings.priceLine, title: priceTitle(newestBar()?.close) });
    const [symbol = ''] = (live.current.instrument ?? '').split('@');
    watermark.applyOptions({
      visible: settings.watermark,
      horzAlign: 'center',
      vertAlign: 'center',
      lines: [{ text: symbol, color: alpha(neutral.ink, 0.07), fontSize: 56, fontFamily: CANVAS_SANS, fontStyle: '600' }],
    });
    styleSeries();
    paintVisible();
    paintCountdown();
    const wrapper = wrapperRef.current;
    if (wrapper !== null) {
      wrapper.dataset.scale = scale.mode;
      wrapper.dataset.inverted = String(scale.inverted);
    }
  }, [settings, scale, compare.length, instrument]);

  useEffect(() => {
    if (!live.current.liveOn) styleSeries();
  }, [dayReference]);

  // Lines between days, on intervals shorter than one.
  useEffect(() => {
    const handles = handlesRef.current;
    if (handles === null) return;
    const starts = settings.dayBreaks && stepMs < DAY_MS ? (dayStartsRef.current?.of(times, timeZone) ?? []) : [];
    handles.dayBreaks.setScene({ starts, color: inks.dayBreakColor, dash: settings.dayBreakDash });
    if (wrapperRef.current !== null) wrapperRef.current.dataset.dayBreaks = String(starts.length);
  }, [times, stepMs, timeZone, settings.dayBreaks, inks.dayBreakColor, settings.dayBreakDash]);

  // Lines at the best bid and ask, which move without the page being drawn again.
  const quotes = settings.bidAsk ? best : null;
  useEffect(() => {
    const handles = handlesRef.current;
    if (handles === null || quotes === null) return undefined;
    const { candles } = handles;
    const lines: { bid: IPriceLine | null; ask: IPriceLine | null } = { bid: null, ask: null };
    const read = () => {
      if (handlesRef.current === null) return;
      const now = quotes();
      for (const side of ['bid', 'ask'] as const) {
        const price = now[side];
        const line = lines[side];
        if (price === null) {
          if (line !== null) candles.removePriceLine(line);
          lines[side] = null;
        } else if (line === null) {
          lines[side] = candles.createPriceLine({ price, color: side === 'bid' ? settings.bidColor : settings.askColor, title: side === 'bid' ? 'Bid' : 'Ask', lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: true });
        } else if (line.options().price !== price) line.applyOptions({ price });
      }
      if (wrapperRef.current !== null) wrapperRef.current.dataset.bidAsk = `${now.bid ?? ''} ${now.ask ?? ''}`;
    };
    read();
    const timer = window.setInterval(read, QUOTE_MS);
    return () => {
      window.clearInterval(timer);
      delete wrapperRef.current?.dataset.bidAsk;
      if (handlesRef.current !== null) for (const line of [lines.bid, lines.ask]) if (line !== null) candles.removePriceLine(line);
    };
  }, [quotes, settings.bidColor, settings.askColor]);

  useEffect(() => {
    paintCountdown();
    if (!settings.countdown) return undefined;
    const timer = window.setInterval(paintCountdown, 1000);
    return () => window.clearInterval(timer);
  }, [settings.countdown]);

  // Axis and crosshair labels in the chosen time zone.
  useEffect(() => {
    const chart = handlesRef.current?.chart;
    if (chart === undefined) return;
    const { timeFormatter, tickMarkFormatter } = zonedFormatters(timeZone, dateStyle);
    chart.applyOptions({ localization: { timeFormatter }, timeScale: { tickMarkFormatter } });
    if (wrapperRef.current !== null) wrapperRef.current.dataset.timeZone = timeZone;
  }, [timeZone, dateStyle]);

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
    const restColor = (bar: NormalizedBar | null) => (bar === null ? COLORS.live : newestColor(bar));
    const first = liveTap.latest(liveKey);
    const line = candles.createPriceLine({ price: first?.close ?? 0, color: restColor(first), lineWidth: 1, lineStyle: LineStyle.Dotted, lineVisible: live.current.settings.priceLine, axisLabelVisible: true, title: priceTitle(first?.close) });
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
      const { settings: look, chartType: type } = live.current;
      const before = barBefore(bar);
      const [candle] = toCandles([bar], candlePainter(look, type), before);
      const [vol] = toVolume([bar], volumeColors(look), before);
      if (candle !== undefined) candles.update(candle);
      if (vol !== undefined) volume.update(vol);
      handles.display?.update(bar);
      lastTimeRef.current = bar.ts_open;
      updates += 1;
      const moved = previous !== null && bar.close !== previous;
      const up = previous !== null && bar.close > previous;
      line.applyOptions({ price: bar.close, lineVisible: look.priceLine, title: priceTitle(bar.close), ...(moved ? { color: up ? look.upColor : look.downColor, lineWidth: 2 } : flash === 0 ? { color: restColor(bar) } : {}) });
      if (moved) {
        window.clearTimeout(flash);
        flash = window.setTimeout(() => {
          flash = 0;
          line.applyOptions({ color: restColor(liveTap.latest(liveKey)), lineWidth: 1 });
        }, FLASH_MS);
      }
      previous = bar.close;
      paintCountdown();
      if (hoverRef.current === null) paintLegend();
      if (wrapper !== null) {
        wrapper.dataset.liveClose = String(bar.close);
        wrapper.dataset.liveTitle = priceTitle(bar.close);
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

  // Session VWAP and its bands.
  useEffect(() => {
    const handles = handlesRef.current;
    if (handles === null) return;
    const { chart } = handles;
    const state = overlayRef.current;
    const shown = bars.length === 0 ? NO_LINES : overlayLines;
    const layout = JSON.stringify(shown.map((o) => [o.name, o.color, o.width, o.dashed === true]));
    if (layout !== state.layout) {
      for (const line of state.series) chart.removeSeries(line);
      state.series = shown.map((overlay) =>
        chart.addSeries(LineSeries, {
          color: overlay.color,
          lineWidth: overlay.width as 1 | 2 | 3 | 4,
          lineStyle: overlay.dashed ? LineStyle.Dashed : LineStyle.Solid,
          title: overlay.name,
          priceLineVisible: false,
          lastValueVisible: false,
          crosshairMarkerVisible: false,
        }),
      );
      state.layout = layout;
      state.drawn = [];
    }
    state.drawn = shown.flatMap((overlay, k) => {
      const line = state.series[k];
      const series: IndicatorSeries = { name: overlay.name, offset: 0, values: Float64Array.from(overlay.values) };
      return line === undefined ? [] : [drawLine(line, state.drawn[k], series, times, stepMs, true)];
    });
    if (wrapperRef.current !== null) wrapperRef.current.dataset.overlayLines = String(shown.length);
  }, [bars, times, stepMs, overlayLines]);

  useEffect(() => {
    const handles = handlesRef.current;
    if (handles === null) return;
    const rebuilt = handles.indicators.set(indicators, times, stepMs, { labels: settings.indicatorLabels, priceDecimals: decimals, bars, index, main: { series: handles.display?.api ?? handles.candles, style: barStyle(chartType) } });
    if (rebuilt) {
      setPaneCount(handles.chart.panes().length);
      measurePanes();
    }
    paintLegend();
  }, [bars, times, stepMs, index, indicators, decimals, settings.indicatorLabels, chartType]);

  // The legends of indicator panes follow their panes as the user drags the borders between them.
  useEffect(() => {
    const handles = handlesRef.current;
    const container = containerRef.current;
    if (handles === null || container === null) return undefined;
    const observer = new ResizeObserver(measurePanes);
    observer.observe(container);
    for (const element of handles.indicators.elements()) observer.observe(element);
    return () => observer.disconnect();
  }, [paneCount, indicators.length]);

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
          color: compareColor(k),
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
    const to = toMs === null ? last + live.current.settings.marginRight : (idx.toLogical(toMs) ?? last);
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
      if (bar === undefined || marker.time >= barEnd(bar.ts_open, bar.timeframe)) continue;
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

  // Price alerts: a line each, kept while its alert stays so that dragging one never flickers the rest.
  useEffect(() => {
    const handles = handlesRef.current;
    if (handles === null) return;
    const lines = alertLinesRef.current;
    const shown = new Set(alerts.map((a) => a.id));
    for (const [id, line] of lines) {
      if (shown.has(id)) continue;
      handles.candles.removePriceLine(line);
      lines.delete(id);
    }
    for (const alert of alerts) {
      const line = lines.get(alert.id);
      if (line === undefined) lines.set(alert.id, handles.candles.createPriceLine({ price: alert.price, color: PALETTE.mark, title: 'Alert', lineWidth: 1, lineStyle: LineStyle.LargeDashed, lineVisible: alert.follows !== true, axisLabelVisible: true }));
      else line.applyOptions({ price: alert.price });
    }
    if (wrapperRef.current !== null) wrapperRef.current.dataset.alerts = String(alerts.length);
  }, [alerts]);

  useEffect(paintDrawings, [drawings, selectedDrawing, index, times, decimals, drawingPrefs.hidden, timeZone, dateStyle]);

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

  const picksReplay = onReplayPick !== null;
  useEffect(() => {
    // The layer goes when the choice ends, also with the pointer resting on the chart.
    if (!picksReplay && containerRef.current !== null) containerRef.current.style.cursor = '';
    paintCut();
  }, [picksReplay]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (placingRef.current === null && measuringRef.current === null) return;
      if (event.key === 'Enter' && placingRef.current !== null && ANCHOR_COUNT[placingRef.current.kind] === 'path') endPath();
      if (event.key !== 'Escape') return;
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

  /** The alert whose line is under `p`. */
  function alertAt(p: Point, within = ALERT_PX): ChartAlert | null {
    const { candles } = handlesRef.current ?? {};
    let [best, distance]: [ChartAlert | null, number] = [null, within];
    for (const alert of live.current.alerts) {
      if (alert.follows === true) continue;
      const y = candles?.priceToCoordinate(alert.price) ?? null;
      if (y !== null && Math.abs(y - p.y) <= distance) [best, distance] = [alert, Math.abs(y - p.y)];
    }
    return best;
  }

  /** With the magnet on, a point jumps to the open, high, low or close of the bar under it. */
  function snap(anchor: Anchor): Anchor {
    const { drawingPrefs: prefs, bars: list, times: barTimes } = live.current;
    if (!prefs.magnet) return anchor;
    const bar = list[indexAtOrBefore(barTimes, anchor.time)];
    return bar === undefined ? anchor : { time: bar.ts_open, price: magnetPrice(anchor.price, bar) };
  }

  /** Hands a finished drawing to the workspace. */
  function create(kind: DrawingKind, anchors: Anchor[]) {
    callbacks.current.onDrawingCreate?.({ kind, anchors, ...(NEEDS_TEXT.includes(kind) ? { text: PLACEHOLDER_TEXT } : {}) });
  }

  function finishPlacing(anchors: Anchor[]) {
    const placing = placingRef.current;
    placingRef.current = null;
    if (placing !== null) create(placing.kind, anchors);
    paintDrawings();
  }

  /** Ends a path at its last point; one point alone is not a path. */
  function endPath() {
    const placing = placingRef.current;
    if (placing === null) return;
    const anchors = finishPath(placing);
    if (anchors.length >= 2) finishPlacing(anchors);
    else {
      placingRef.current = null;
      paintDrawings();
    }
  }

  /** A new position at `entry`: the stop three typical bars away, open for 25 bars. */
  function positionAt(kind: 'long_position' | 'short_position', entry: Anchor): Anchor[] {
    const { bars: list, index: idx, stepMs: step } = live.current;
    const recent = list.slice(-50);
    const typical = recent.reduce((sum, b) => sum + (b.high - b.low), 0) / Math.max(1, recent.length);
    const at = idx?.toLogical(entry.time) ?? null;
    const end = (at === null ? null : idx?.toTime(at + 25)) ?? entry.time + 25 * step;
    return positionAnchors(kind, entry, typical > 0 ? typical * 3 : Math.abs(entry.price) * 0.01, end);
  }

  /** The anchor for the pointer at `p`: held to 45° steps from the last point with Shift, then to the magnet. */
  function anchorFor(raw: Anchor, p: Point, shift: boolean): Anchor {
    const handles = handlesRef.current;
    const placing = placingRef.current;
    const before = placing?.stroke === null ? placing.anchors[placing.fixed - 1] : undefined;
    if (!shift || handles === null || before === undefined) return snap(raw);
    const [x, y] = [handles.drawings.timeToX(before.time), handles.drawings.priceToY(before.price)];
    return x === null || y === null ? snap(raw) : (handles.drawings.toAnchor(constrain({ x, y }, p)) ?? raw);
  }

  /** The crosshair a finger pushes stands at `p`: the point it would set is shown there, or with `fix` set. */
  function aim(p: Point, fix: boolean): Aimed | null {
    const handles = handlesRef.current;
    const { tool: current, decimals: d } = live.current;
    const raw = handles?.drawings.toAnchor(p) ?? null;
    if (handles === null || raw === null || current === null) return null;
    const anchor = snap(raw);
    if (current === 'zoom' || current === 'ruler') {
      const measuring = measuringRef.current;
      if (measuring !== null && !measuring.done) {
        measuring.measure = { ...measuring.measure, b: anchor };
        if (fix) finishMeasure();
      } else if (fix) measuringRef.current = { measure: { kind: current, a: anchor, b: anchor }, start: p, done: false };
    } else if (ANCHOR_COUNT[current] === 1) {
      if (fix) create(current, isPosition(current) ? positionAt(current, anchor) : [anchor]);
    } else {
      const placing = placingRef.current;
      if (!fix) placingRef.current = placing === null ? null : movePlacing(placing, anchor, p);
      else if (placing === null) placingRef.current = startPlacing(current, anchor, p);
      else {
        const next = fixPoint(placing, anchor, p);
        placingRef.current = next.placing;
        if (next.done) finishPlacing(next.placing.anchors);
      }
    }
    paintDrawings();
    return {
      x: handles.drawings.timeToX(anchor.time) ?? p.x,
      y: handles.drawings.priceToY(anchor.price) ?? p.y,
      price: priceFormatter(d)(anchor.price),
      placed: placingRef.current?.fixed ?? (measuringRef.current?.done === false ? 1 : 0),
    };
  }
  const aimTarget: AimTarget = {
    size: () => handlesRef.current?.chart.paneSize(0) ?? { width: 0, height: 0 },
    aim,
    finish: endPath,
    span: () => handlesRef.current?.chart.timeScale().getVisibleLogicalRange() ?? null,
    show: (span) => handlesRef.current?.chart.timeScale().setVisibleLogicalRange(span),
  };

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

  /** The bar a replay would start after with the pointer at `x`; one bar is always left to play. */
  function cutAt(x: number): number | null {
    const logical = handlesRef.current?.chart.timeScale().coordinateToLogical(x) ?? null;
    const count = live.current.bars.length;
    return logical === null || count < 2 ? null : Math.min(Math.max(0, Math.round(logical)), count - 2);
  }

  /** Draws the line where a replay would start and dims what comes after it. */
  function paintCut() {
    const [cut, handles, x] = [cutRef.current, handlesRef.current, cutXRef.current];
    if (cut === null || handles === null) return;
    const scale = handles.chart.timeScale();
    const at = x === null || !live.current.picksReplay ? null : cutAt(x);
    const [left, right] = at === null ? [null, null] : [scale.logicalToCoordinate(at as Logical), scale.logicalToCoordinate((at + 1) as Logical)];
    const width = handles.chart.paneSize(0).width;
    const bar = at === null ? undefined : live.current.bars[at];
    if (left === null || right === null || bar === undefined || (left + right) / 2 > width) {
      cut.style.visibility = 'hidden';
      return;
    }
    const line = Math.max(0, Math.round((left + right) / 2));
    cut.style.visibility = 'visible';
    cut.style.left = `${line}px`;
    cut.style.width = `${width - line}px`;
    cut.style.bottom = `${scale.height()}px`;
    const label = cut.lastElementChild;
    if (label !== null) {
      label.textContent = `Start after ${axisTimeLabel(bar.ts_open, live.current.timeZone, live.current.dateStyle)}`;
      label.classList.toggle('left-0', line <= width / 2);
      label.classList.toggle('right-full', line > width / 2);
    }
  }

  const endPress = () => {
    window.clearTimeout(pressingRef.current?.hold);
    pressingRef.current = null;
  };

  /**
   * A finger on a phone's chart. It pans far more often than it means what is under it, so only the
   * selected drawing moves with it; a tap selects, and holding opens the menu of a line or a scale.
   */
  function onFingerDown(event: ReactPointerEvent<HTMLDivElement>) {
    const handles = handlesRef.current;
    const container = containerRef.current;
    if (handles === null || container === null || !event.isPrimary) return endPress();
    const rect = container.getBoundingClientRect();
    const p = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    const { clientX, clientY } = event;
    endPress();
    handles.chart.applyOptions({ trackingMode: { exitMode: TrackingModeExitMode.OnNextTap } });
    pressingRef.current = {
      p,
      hold: window.setTimeout(() => {
        pressingRef.current = null;
        if (!openMenu(clientX, clientY, true)) return;
        dropDrag();
        // The crosshair that a resting finger also brings up leaves with it.
        handles.chart.applyOptions({ trackingMode: { exitMode: TrackingModeExitMode.OnTouchEnd } });
      }, HOLD_MS),
    };
    const at = pointOf(event);
    const raw = at === null ? null : handles.drawings.toAnchor(at);
    const { drawingPrefs: prefs, drawings: list, selectedDrawing: chosen } = live.current;
    const hit = at === null || prefs.hidden ? null : handles.drawings.hit(at, FINGER_PX);
    const drawing = hit === null || hit.id !== chosen ? undefined : list.find((d) => d.id === hit.id);
    if (hit === null || raw === null || at === null || drawing === undefined || prefs.locked || drawing.locked === true) return;
    event.stopPropagation();
    const handle = handles.drawings.handleAt(hit);
    draggingRef.current = { original: drawing, current: drawing, anchor: hit.anchor, start: snap(raw), grip: handle === null ? { x: 0, y: 0 } : { x: handle.x - at.x, y: handle.y - at.y } };
    handles.chart.applyOptions({ handleScroll: false, handleScale: false });
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  /** A finger left the chart where it came down. */
  function onTap(p: Point, at: { x: number; y: number }) {
    const handles = handlesRef.current;
    if (handles === null) return;
    const main = handles.chart.paneSize(0);
    if (p.x > main.width || p.y > main.height) return;
    const pin = handles.collab.pinAt(p);
    if (pin !== null) return callbacks.current.onPinSelect?.(pin);
    const { drawingPrefs: prefs, selectedDrawing: chosen } = live.current;
    const hit = prefs.hidden ? null : handles.drawings.hit(p, FINGER_PX);
    if (hit !== null) return hit.id === chosen ? undefined : callbacks.current.onDrawingSelect?.(hit.id);
    if (chosen !== null) return callbacks.current.onDrawingSelect?.(null);
    const alert = alertAt(p, FINGER_PX);
    if (alert !== null) callbacks.current.onMenu?.({ kind: 'alert', id: alert.id, ...at });
  }

  /** Gives up a drag without a change. */
  function dropDrag() {
    if (draggingRef.current === null) return;
    draggingRef.current = null;
    handlesRef.current?.chart.applyOptions({ handleScroll: true, handleScale: true });
    paintDrawings();
  }

  function onPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    callbacks.current.onActivate?.();
    if (live.current.phone && event.pointerType !== 'mouse' && live.current.tool === null && !live.current.pickMode && !live.current.picksReplay) return onFingerDown(event);
    const handles = handlesRef.current;
    const p = pointOf(event);
    if (handles === null || p === null || event.button !== 0) return;
    if (live.current.picksReplay) {
      cutDownRef.current = p;
      return;
    }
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
    const currentTool = live.current.tool ?? (event.shiftKey ? 'ruler' : null);
    const prefs = live.current.drawingPrefs;
    if (currentTool !== null) {
      event.stopPropagation();
      const anchor = anchorFor(raw, p, event.shiftKey);
      if (currentTool === 'zoom' || currentTool === 'ruler') {
        measuringRef.current = { measure: { kind: currentTool, a: anchor, b: anchor }, start: p, done: false };
        event.currentTarget.setPointerCapture(event.pointerId);
        paintDrawings();
        return;
      }
      if (ANCHOR_COUNT[currentTool] === 1) {
        create(currentTool, isPosition(currentTool) ? positionAt(currentTool, anchor) : [anchor]);
        return;
      }
      const placing = placingRef.current;
      if (placing === null) placingRef.current = startPlacing(currentTool, ANCHOR_COUNT[currentTool] === 'free' ? raw : anchor, p);
      else {
        const next = fixPoint(placing, anchor, p);
        placingRef.current = next.placing;
        if (next.done) {
          finishPlacing(next.placing.anchors);
          return;
        }
      }
      event.currentTarget.setPointerCapture(event.pointerId);
      paintDrawings();
      return;
    }
    const pin = handles.collab.pinAt(p);
    if (pin !== null) {
      event.stopPropagation();
      callbacks.current.onPinSelect?.(pin);
      return;
    }
    const hit = prefs.hidden ? null : handles.drawings.hit(p);
    const drawing = hit === null ? undefined : live.current.drawings.find((d) => d.id === hit.id);
    if (hit === null || drawing === undefined) {
      const order = ordersRef.current?.at(p.y, ALERT_PX) ?? null;
      if (order !== null) {
        event.stopPropagation();
        ordersRef.current?.grab(order, p.y);
        event.currentTarget.setPointerCapture(event.pointerId);
        return;
      }
      const alert = alertAt(p);
      const line = alert === null ? undefined : alertLinesRef.current.get(alert.id);
      if (alert !== null && line !== undefined && callbacks.current.onAlertMove !== undefined) {
        event.stopPropagation();
        draggingAlertRef.current = { id: alert.id, line, price: alert.price };
        handles.chart.applyOptions({ handleScroll: false, handleScale: false });
        event.currentTarget.setPointerCapture(event.pointerId);
      }
      if (live.current.selectedDrawing !== null) callbacks.current.onDrawingSelect?.(null);
      return;
    }
    callbacks.current.onDrawingSelect?.(drawing.id);
    // Locked drawings can be selected (and deleted) but not moved: the chart pans instead.
    if (prefs.locked || drawing.locked === true) return;
    event.stopPropagation();
    draggingRef.current = { original: drawing, current: drawing, anchor: hit.anchor, start: snap(raw), grip: { x: 0, y: 0 } };
    handles.chart.applyOptions({ handleScroll: false, handleScale: false });
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function onPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    const handles = handlesRef.current;
    if (handles === null) return;
    const container = containerRef.current;
    const rect = container?.getBoundingClientRect();
    const p = rect === undefined ? null : { x: event.clientX - rect.left, y: event.clientY - rect.top };
    if (live.current.picksReplay) {
      cutXRef.current = p?.x ?? null;
      paintCut();
      if (container !== null) container.style.cursor = 'crosshair';
      return;
    }
    const pressing = pressingRef.current;
    if (pressing !== null && p !== null && event.isPrimary) {
      if (Math.hypot(p.x - pressing.p.x, p.y - pressing.p.y) <= DRAG_PX) return;
      endPress();
    }
    const dragging = draggingRef.current;
    const held = p === null || dragging === null ? p : { x: p.x + dragging.grip.x, y: p.y + dragging.grip.y };
    const raw = held === null ? null : handles.drawings.toAnchor(held);
    const anchor = raw === null || held === null ? null : anchorFor(raw, held, event.shiftKey);
    const placing = placingRef.current;
    const measuring = measuringRef.current;
    if (measuring !== null && !measuring.done && anchor !== null) {
      measuring.measure = { ...measuring.measure, b: anchor };
      paintDrawings();
      return;
    }
    if (placing !== null && anchor !== null && p !== null) {
      placingRef.current = movePlacing(placing, placing.stroke === null ? anchor : (raw ?? anchor), p);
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
    if (ordersRef.current?.dragging() === true && p !== null) {
      ordersRef.current.drag(p.y);
      return;
    }
    const alertDrag = draggingAlertRef.current;
    if (alertDrag !== null && p !== null) {
      const price = handles.candles.coordinateToPrice(p.y);
      if (price !== null) {
        alertDrag.price = Number(price.toFixed(live.current.decimals));
        alertDrag.line.applyOptions({ price: alertDrag.price });
      }
      return;
    }
    if (container !== null && p !== null) {
      const { tool: current, pickMode: picking, drawingPrefs: prefs, drawings: list } = live.current;
      const hit = current === null && !prefs.hidden ? handles.drawings.hit(p) : null;
      const over = hit !== null;
      const fixed = prefs.locked || (hit !== null && list.find((d) => d.id === hit.id)?.locked === true);
      const overPin = handles.collab.pinAt(p) !== null;
      const overAlert = current === null && !over && (alertAt(p) !== null || (ordersRef.current?.at(p.y, ALERT_PX) ?? null) !== null);
      container.style.cursor =
        current === 'zoom' ? 'zoom-in' : current !== null || picking ? 'crosshair' : overPin ? 'pointer' : over ? (fixed ? 'pointer' : 'move') : overAlert ? 'ns-resize' : '';
    }
  }

  function onPointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    const handles = handlesRef.current;
    const container = containerRef.current;
    const rect = container?.getBoundingClientRect();
    const movedFrom = (start: Point) => rect !== undefined && Math.hypot(event.clientX - rect.left - start.x, event.clientY - rect.top - start.y) > DRAG_PX;
    const pressing = pressingRef.current;
    if (pressing !== null && event.isPrimary) {
      endPress();
      dropDrag();
      onTap(pressing.p, { x: event.clientX, y: event.clientY });
      return;
    }
    if (live.current.picksReplay) {
      // A drag moved the chart; only a click picks.
      const down = cutDownRef.current;
      cutDownRef.current = null;
      const at = down === null || movedFrom(down) ? null : cutAt(down.x);
      const bar = at === null ? undefined : live.current.bars[at];
      if (bar !== undefined) callbacks.current.onReplayPick?.(bar.ts_open);
      return;
    }
    const measuring = measuringRef.current;
    if (measuring !== null && !measuring.done) {
      // Press, drag and release measures at once; a click without moving waits for a second click.
      if (movedFrom(measuring.start)) finishMeasure();
      return;
    }
    const placing = placingRef.current;
    if (placing !== null) {
      if (placing.stroke !== null) {
        // A brush stroke ends with the button; a dot is not a stroke.
        if (placing.anchors.length >= 2) finishPlacing(placing.anchors);
        else {
          placingRef.current = null;
          paintDrawings();
        }
        return;
      }
      // Press, drag and release places two points; a click without moving waits for the next click.
      const last = placing.anchors.at(-1);
      if (last === undefined || !movedFrom(placing.start)) return;
      const next = fixPoint(placing, last, placing.start);
      placingRef.current = next.placing;
      if (next.done) finishPlacing(next.placing.anchors);
      return;
    }
    reportAutoScale();
    if (ordersRef.current?.dragging() === true) return ordersRef.current.drop();
    const dragging = draggingRef.current;
    const alertDrag = draggingAlertRef.current;
    if ((dragging === null && alertDrag === null) || handles === null) return;
    draggingRef.current = null;
    draggingAlertRef.current = null;
    const free = live.current.tool === null && !live.current.pickMode;
    handles.chart.applyOptions({ handleScroll: free, handleScale: free });
    const before = alertDrag === null ? undefined : live.current.alerts.find((a) => a.id === alertDrag.id)?.price;
    if (alertDrag !== null && before !== undefined && before !== alertDrag.price) {
      // The alert says where its line goes: a move cannot be zero percent, for one.
      alertDrag.line.applyOptions({ price: before });
      callbacks.current.onAlertMove?.(alertDrag.id, alertDrag.price);
    }
    if (dragging === null) return;
    if (dragging.current !== dragging.original) callbacks.current.onDrawingChange?.(dragging.current);
    paintDrawings();
  }

  /** Opens the text editor on a note or callout. */
  function editNote(drawing: Drawing, fallback?: Point) {
    const handles = handlesRef.current;
    if (handles === null || !NEEDS_TEXT.includes(drawing.kind) || drawing.locked === true || live.current.drawingPrefs.locked) return;
    const at = handles.drawings.textAt(drawing.id) ?? fallback;
    if (at !== undefined) setEditor({ drawing, x: at.x, y: at.y });
  }

  function onDoubleClick(event: React.MouseEvent<HTMLDivElement>) {
    const handles = handlesRef.current;
    const container = containerRef.current;
    if (handles === null || container === null) return;
    const placing = placingRef.current;
    if (placing !== null && ANCHOR_COUNT[placing.kind] === 'path') {
      endPath();
      return;
    }
    reportAutoScale();
    if (live.current.drawingPrefs.hidden || live.current.tool !== null) return;
    const rect = container.getBoundingClientRect();
    const p = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    const hit = handles.drawings.hit(p);
    const drawing = hit === null ? undefined : live.current.drawings.find((d) => d.id === hit.id);
    if (drawing === undefined) return;
    if (NEEDS_TEXT.includes(drawing.kind)) editNote(drawing, p);
    else callbacks.current.onDrawingOpen?.(drawing);
  }

  function onContextMenu(event: React.MouseEvent<HTMLDivElement>) {
    if (handlesRef.current === null || callbacks.current.onMenu === undefined) return;
    event.preventDefault();
    // Some phones ask for a menu when a finger rests: the press has its own timer.
    if (live.current.phone && (event.nativeEvent as globalThis.PointerEvent).pointerType === 'touch') return;
    callbacks.current.onActivate?.();
    const placing = placingRef.current;
    if (placing !== null) {
      // The right button ends what is being drawn: a path keeps its points, the rest is given up.
      if (ANCHOR_COUNT[placing.kind] === 'path') endPath();
      else {
        placingRef.current = null;
        paintDrawings();
      }
      return;
    }
    openMenu(event.clientX, event.clientY, false);
  }

  /** Asks for the menu of what is at a window position. A resting finger gets none over the bare chart, where it brings up the crosshair. */
  function openMenu(x: number, y: number, finger: boolean): boolean {
    const handles = handlesRef.current;
    const container = containerRef.current;
    const send = callbacks.current.onMenu;
    if (handles === null || container === null || send === undefined) return false;
    const rect = container.getBoundingClientRect();
    const p = { x: x - rect.left, y: y - rect.top };
    const main = handles.chart.paneSize(0);
    if (p.y > rect.height - handles.chart.timeScale().height()) send({ kind: 'time', x, y });
    else if (p.y > main.height) {
      const box = handles.indicators.boxes(container).find((b) => p.y >= b.top && p.y <= b.top + b.height);
      if (box === undefined) return false;
      send({ kind: 'indicator', key: box.key, x, y });
    } else if (p.x > main.width) send({ kind: 'scale', x, y });
    else {
      const hit = live.current.drawingPrefs.hidden ? null : handles.drawings.hit(p, finger ? FINGER_PX : undefined);
      const alert = hit === null ? alertAt(p, finger ? FINGER_PX : undefined) : null;
      if (hit !== null) {
        callbacks.current.onDrawingSelect?.(hit.id);
        send({ kind: 'drawing', id: hit.id, x, y });
      } else if (alert !== null) send({ kind: 'alert', id: alert.id, x, y });
      else if (finger) return false;
      else {
        const anchor = handles.drawings.toAnchor(p);
        send({ kind: 'chart', price: anchor?.price ?? null, time: anchor?.time ?? null, x, y });
      }
    }
    return true;
  }

  // The pane's commands, for the menus, the bottom bar and the keyboard.
  useEffect(() => {
    if (onHandle === undefined) return undefined;
    const withChart = <T,>(run: (handles: ChartHandles) => T, otherwise: T): T => (handlesRef.current === null ? otherwise : run(handlesRef.current));
    const move = (run: (range: { from: number; to: number }) => { from: number; to: number }) =>
      withChart(({ chart }) => {
        const range = chart.timeScale().getVisibleLogicalRange();
        if (range !== null) chart.timeScale().setVisibleLogicalRange(run(range));
      }, undefined);
    onHandle(paneId, {
      resetView: () => {
        withChart(({ chart }) => chart.priceScale('right').applyOptions({ autoScale: true }), undefined);
        showNewest();
        reportAutoScale();
      },
      toNewest: () => withChart(({ chart }) => chart.timeScale().scrollToPosition(live.current.settings.marginRight, true), undefined),
      setAutoScale: (on) => {
        withChart(({ chart }) => chart.priceScale('right').applyOptions({ autoScale: on }), undefined);
        reportAutoScale();
      },
      scrollBy: (bars) => move((r) => ({ from: r.from + bars, to: r.to + bars })),
      visibleBars: () =>
        withChart(({ chart }) => {
          const range = chart.timeScale().getVisibleLogicalRange();
          return range === null ? 0 : Math.max(1, Math.round(range.to - range.from));
        }, 0),
      zoomBy: (factor) => move((r) => ({ from: r.to - (r.to - r.from) * factor, to: r.to })),
      goTo: (time) => {
        const at = live.current.index?.toLogical(time) ?? null;
        if (at !== null) move((r) => ({ from: at - (r.to - r.from) / 2, to: at + (r.to - r.from) / 2 }));
      },
      show: (from, to) => {
        const [a, b] = [live.current.index?.toLogical(from) ?? null, live.current.index?.toLogical(to) ?? null];
        if (a === null || b === null) return;
        const [middle, needed] = [(a + b) / 2, (b - a) * 1.4 + 4];
        move((r) => {
          const half = Math.max(r.to - r.from, needed) / 2;
          return { from: middle - half, to: middle + half };
        });
      },
      nudge: (drawing, dx, dy) =>
        withChart(({ drawings: layer }) => {
          const { index: idx } = live.current;
          const anchors = drawing.anchors.map((a) => {
            const at = idx?.toLogical(a.time) ?? null;
            const y = layer.priceToY(a.price);
            const price = y === null ? a.price : (handlesRef.current?.candles.coordinateToPrice(y + dy) ?? a.price);
            return { time: at === null ? a.time : (idx?.toTime(at + dx) ?? a.time), price };
          });
          return { ...drawing, anchors };
        }, drawing),
      editText: (id) => {
        const drawing = live.current.drawings.find((d) => d.id === id);
        if (drawing !== undefined) editNote(drawing);
      },
      pointed: () => {
        const at = pointerRef.current;
        return at === null ? null : withChart(({ drawings: layer }) => layer.toAnchor(at), null);
      },
      screenshot: () => withChart(({ chart }) => chart.takeScreenshot(true, false), null),
    });
    return () => onHandle(paneId, null);
  }, [paneId, onHandle]);

  // A new note opens its editor at once.
  const lastNote = drawings.findLast((d) => NEEDS_TEXT.includes(d.kind));
  const openedFor = useRef<string | null>(null);
  useEffect(() => {
    if (lastNote === undefined || lastNote.id !== selectedDrawing || openedFor.current === lastNote.id) return;
    if (lastNote.text !== PLACEHOLDER_TEXT) return;
    openedFor.current = lastNote.id;
    editNote(lastNote);
  }, [lastNote, selectedDrawing]);

  function commitNote(text: string) {
    if (editor === null) return;
    const trimmed = text.trim();
    callbacks.current.onDrawingChange?.({ ...editor.drawing, text: trimmed === '' ? PLACEHOLDER_TEXT : trimmed });
    setEditor(null);
  }

  const legendRows = useMemo((): LegendRow[] => {
    const rows: LegendRow[] = indicators.map((i) => ({
      key: i.key,
      id: i.spec.id,
      name: i.title.short,
      inputs: i.title.inputs,
      fullName: i.spec.name,
      hidden: i.hidden,
      outputs: legendOutputs(i).map((s) => ({ name: s.name, color: legendColor(i.look.plots[s.name]) })),
      top: boxes.find((b) => b.key === i.key)?.top ?? null,
      ...(i.script === undefined ? {} : { script: { pending: i.script.pending, error: i.script.error } }),
    }));
    compare.forEach((c, k) =>
      rows.push({
        key: `compare:${c.instrument}`,
        id: 'compare',
        name: c.instrument.split('@')[0] ?? c.instrument,
        inputs: '',
        fullName: c.instrument,
        hidden: false,
        outputs: [{ name: c.instrument, color: compareColor(k) }],
        top: null,
        removeOnly: true,
      }),
    );
    return rows;
  }, [indicators, compare, boxes]);
  // Rows that just appeared have empty value cells until the numbers are written.
  useEffect(paintLegend, [legendRows, settings.indicatorValues]);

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
      data-orders={orders.length}
      data-light={isLight(settings.background) ? '' : undefined}
      className="@container relative h-full w-full"
    >
      <div
        ref={containerRef}
        data-testid="chart-surface"
        className={cn('h-full w-full', phone && 'touch-none')}
        onPointerDownCapture={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={() => {
          endPress();
          dropDrag();
          ordersRef.current?.cancel();
        }}
        onPointerLeave={() => {
          cutXRef.current = null;
          paintCut();
        }}
        onDoubleClick={onDoubleClick}
        onContextMenu={onContextMenu}
      />
      {canvas !== null && orders.length > 0 && (
        <OrderLayer
          ref={ordersRef}
          chart={canvas.chart}
          series={canvas.candles}
          gone={() => handlesRef.current === null}
          lines={orders}
          busy={ordersBusy}
          decimals={decimals}
          lastPrice={marketPrice}
          tap={liveOn ? liveTap : null}
          tapKey={liveOn ? liveKey : null}
          phone={phone}
          profit={{ position: settings.positionProfit, exits: settings.exitProfit }}
          onMove={(line, price, last) => callbacks.current.onOrderMove?.(line, price, last)}
          onClose={(line) => callbacks.current.onOrderClose?.(line)}
          onReverse={settings.reverseButton ? (line) => callbacks.current.onOrderReverse?.(line) : undefined}
          onActivate={() => callbacks.current.onActivate?.()}
        />
      )}
      <div ref={cutRef} data-testid="replay-cut" className="pointer-events-none absolute top-0 z-[1] border-l-2 border-mark bg-canvas/65" style={{ visibility: 'hidden' }}>
        <span className="tnum absolute bottom-2 left-0 rounded bg-mark px-1.5 py-0.5 text-[12.5px] whitespace-nowrap text-canvas" />
      </div>
      <div
        ref={tipRef}
        role="tooltip"
        data-testid="script-tip"
        className="pointer-events-none absolute z-[3] w-max max-w-72 rounded-md bg-panel-raised px-2 py-1.5 text-xs whitespace-pre-wrap text-ink shadow-lg"
        style={{ visibility: 'hidden' }}
      />
      {settings.plusButton && onMenu !== undefined && (
        <button
          ref={plusRef}
          type="button"
          tabIndex={-1}
          data-testid="scale-plus"
          aria-label="Add an alert, order or line at this price"
          title="Add an alert, order or line at this price"
          className="absolute top-0 z-[2] grid size-5 place-items-center rounded bg-panel-raised text-ink-muted hover:bg-edge-strong hover:text-ink phone:-mt-2.5 phone:size-10 phone:rounded-full phone:text-ink"
          style={{ visibility: 'hidden' }}
          onClick={(e) => onMenu({ kind: 'price', price: pointedPriceRef.current, x: e.clientX, y: e.clientY })}
        >
          <Plus className="size-3.5" />
        </button>
      )}
      {legend !== null && (
        <ChartLegend
          ref={legendRef}
          info={legend}
          rows={legendRows}
          settings={settings}
          phone={phone}
          onAction={(key, action) => {
            if (key.startsWith('compare:')) onRemoveCompare?.(key.slice('compare:'.length));
            else onIndicator?.(key, action);
          }}
          onMenu={onMenu === undefined ? undefined : (key, e) => onMenu({ kind: 'indicator', key, x: e.clientX, y: e.clientY })}
        >
          {legendExtra}
        </ChartLegend>
      )}
      {phone && tool !== null && !freehand(tool) && active && <TouchAim key={`${tool} ${paneId}`} tool={tool} target={aimTarget} onCancel={onToolCancel} />}
      {selected !== undefined && (tool === null || !phone) && (
        <DrawingQuickBar
          drawing={selected}
          locked={drawingPrefs.locked}
          onEdit={() => editNote(selected)}
          onChange={onDrawingChange}
          onSettings={onDrawingOpen === undefined ? undefined : () => onDrawingOpen(selected)}
          onClone={onDrawingClone === undefined ? undefined : () => onDrawingClone(selected)}
          onAlert={onDrawingAlert === undefined ? undefined : () => onDrawingAlert(selected)}
          onDelete={onDrawingDelete === undefined ? undefined : () => onDrawingDelete(selected.id)}
        />
      )}
      {editor !== null && (
        <input
          data-testid="note-editor"
          aria-label="Annotation text"
          // The editor exists only while the user is writing the note.
          autoFocus
          defaultValue={editor.drawing.text === PLACEHOLDER_TEXT ? '' : editor.drawing.text}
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
