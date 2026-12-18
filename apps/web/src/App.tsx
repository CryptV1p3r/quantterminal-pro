import { computeIndicator, indicatorCatalog, loadQuantCore, sessionAnalytics, type ChartContext, type IndicatorSpec } from '@quantterminal/quant-wasm';
import {
  EXPORT_FORMATS,
  FILE_SUFFIXES,
  timeframeDurationMs,
  MarketStore,
  type DataLake,
  type ExportFormat,
  type MacroEvent,
  type NormalizedBar,
} from '@quantterminal/sdk';
import { supportsInterval, type LiveVenue, type LiveWant } from '@quantterminal/sdk/live';
import { useCallback, useEffect, useMemo, useReducer, useRef, useState, type ChangeEvent } from 'react';

import { ChartPane, type ChartIndicator, type ChartMarker, type ChartPriceLine, type NewDrawing } from './chart/ChartPane.tsx';
import type { BrowserLake } from './data/browserLake.ts';
import { downloadFile } from './data/download.ts';
import { groupSeries, loadBars, type BarSeries, type LoadResult } from './data/loadBars.ts';
import { DRAWING_KINDS, DRAWING_LABELS } from './drawings/model.ts';
import { groupByCategory, toBarArrays } from './indicators/series.ts';
import { eventMarkers } from './market/calendar.ts';
import { CalendarPanel } from './market/CalendarPanel.tsx';
import { FundamentalsPanel } from './market/FundamentalsPanel.tsx';
import { HeatmapPanel } from './market/HeatmapPanel.tsx';
import { SeasonalsPanel } from './market/SeasonalsPanel.tsx';
import { OrderFlowPanel } from './orderflow/OrderFlowPanel.tsx';
import { CommandPalette } from './palette/CommandPalette.tsx';
import type { Command } from './palette/commands.ts';
import { tradesByBar, type RecordedTrade, type ReplaySnapshot } from './replay/engine.ts';
import { ReplayPanel } from './replay/ReplayPanel.tsx';
import { eventText, type LocalAlertEvent } from './screener/alerts.ts';
import type { OmsConnection } from './screener/omsAlerts.ts';
import { AgentPanel } from './agent/AgentPanel.tsx';
import { CollabPanel } from './collab/CollabPanel.tsx';
import { useCollab } from './collab/useCollab.ts';
import { MobileWorkstation } from './mobile/MobileWorkstation.tsx';
import { useMobile } from './mobile/useMobile.ts';
import { useOfflineWorkspace } from './offline/useOfflineWorkspace.ts';
import { WorkspacePanel } from './offline/WorkspacePanel.tsx';
import { SmartAlertPanel } from './alerts/SmartAlertPanel.tsx';
import { RiskPanel } from './risk/RiskPanel.tsx';
import type { BarSource } from './risk/portfolio.ts';
import { ScreenerPanel } from './screener/ScreenerPanel.tsx';
import { useScreenerAlerts } from './screener/useScreenerAlerts.ts';
import { useReplay } from './replay/useReplay.ts';
import type { LiveChart } from './live/controls.ts';
import { LiveBar } from './live/LiveBar.tsx';
import { liveMarketOf, loadSettings, saveSettings, type LiveSettings } from './live/markets.ts';
import { useLiveFeed } from './live/useLiveFeed.ts';
import { registerServiceWorker, serviceWorkerAvailable } from './pwa.ts';
import { AlertTracker, NO_PANE_SESSIONS, paneSessions, type FiredAlert, type PaneSessions } from './sessions/compute.ts';
import { STORAGE_KEY as SESSIONS_KEY, allTemplates, readSetup, type SessionSetup } from './sessions/model.ts';
import { SessionsPanel } from './sessions/SessionsPanel.tsx';
import { SocialPanel } from './social/SocialPanel.tsx';
import { MarketplacePanel } from './marketplace/MarketplacePanel.tsx';
import { StrategyTester } from './tester/StrategyTester.tsx';
import { SeriesCatalog } from './workspace/catalog.ts';
import { ChartGrid } from './workspace/ChartGrid.tsx';
import { LAYOUTS } from './workspace/layouts.ts';
import {
  SYNC_KEYS,
  SYNC_LABELS,
  drawingsForPane,
  initialWorkspace,
  layoutOf,
  visiblePanes,
  workspaceReducer,
} from './workspace/state.ts';
import { SyncHub } from './workspace/sync.ts';
import { Toolbar } from './workspace/Toolbar.tsx';

const EMPTY: LoadResult = { series: [], rejected: [] };
const FORMAT_LABELS: Record<ExportFormat, string> = { csv: 'CSV', parquet: 'Parquet', arrow: 'Arrow' };
const IMPORT_ACCEPT = EXPORT_FORMATS.flatMap((format) => FILE_SUFFIXES[format]).join(',');

type CoreState = { status: 'loading' } | { status: 'ready'; catalog: readonly IndicatorSpec[] } | { status: 'failed'; error: string };
type LakeState = { status: 'opening' } | ({ status: 'ready'; storedBars: number } & BrowserLake) | { status: 'failed'; error: string };

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** DuckDB-WASM and Arrow load in their own chunk, so the chart shell renders first. */
const openBrowserLake = async (): Promise<BrowserLake> => (await import('./data/browserLake.ts')).openBrowserLake();

/** Indicators computed per bar array, so panes showing the same bars share the work. */
const indicatorCache = new WeakMap<readonly NormalizedBar[], Map<string, ChartIndicator | string>>();
/** Results per bar array and indicator list, so an unchanged pane keeps the same arrays. */
const resultCache = new WeakMap<readonly NormalizedBar[], Map<string, PaneIndicators>>();

interface PaneIndicators {
  indicators: ChartIndicator[];
  errors: string[];
}
const NO_PANE_INDICATORS: PaneIndicators = { indicators: [], errors: [] };

/** The pane's indicators computed by the Rust core, and the errors of those that failed. */
function computeIndicators(
  catalog: readonly IndicatorSpec[],
  bars: readonly NormalizedBar[],
  ids: readonly string[],
): PaneIndicators {
  const key = ids.join('|');
  let results = resultCache.get(bars);
  if (results === undefined) {
    results = new Map();
    resultCache.set(bars, results);
  }
  const known = results.get(key);
  if (known !== undefined) return known;
  let cache = indicatorCache.get(bars);
  if (cache === undefined) {
    cache = new Map();
    indicatorCache.set(bars, cache);
  }
  const indicators: ChartIndicator[] = [];
  const errors: string[] = [];
  for (const id of ids) {
    let entry = cache.get(id);
    if (entry === undefined) {
      const spec = catalog.find((s) => s.id === id);
      if (spec === undefined) {
        entry = `unknown indicator ${id}`;
      } else {
        try {
          entry = { spec, series: computeIndicator(spec.id, {}, toBarArrays(bars)) };
        } catch (error) {
          entry = message(error);
        }
      }
      cache.set(id, entry);
    }
    if (typeof entry === 'string') errors.push(entry);
    else indicators.push(entry);
  }
  const out = { indicators, errors };
  results.set(key, out);
  return out;
}

/** Panels of the dock under the charts. */
const PANELS = [
  { id: 'tester', label: 'Strategy Tester' },
  { id: 'replay', label: 'Bar replay' },
  { id: 'heatmap', label: 'Heatmap' },
  { id: 'seasonals', label: 'Seasonals' },
  { id: 'fundamentals', label: 'Fundamentals' },
  { id: 'calendar', label: 'Calendar' },
  { id: 'orderflow', label: 'Order flow' },
  { id: 'sessions', label: 'Sessions' },
  { id: 'screener', label: 'Screener' },
  { id: 'agent', label: 'Chart → backtest' },
  { id: 'alerts', label: 'Smart alerts' },
  { id: 'risk', label: 'Risk cockpit' },
  { id: 'collab', label: 'Multiplayer' },
  { id: 'social', label: 'Social ledger' },
  { id: 'market', label: 'Marketplace' },
  { id: 'workspace', label: 'Offline & sync' },
] as const;
type PanelId = (typeof PANELS)[number]['id'];

const FILL_COLORS = { BUY: '#26a69a', SELL: '#ef5350' } as const;

/** Fill arrows for the replay pane. */
function replayMarkers(snapshot: ReplaySnapshot): ChartMarker[] {
  return snapshot.fills.map((f) => ({
    time: f.time,
    position: f.side === 'BUY' ? 'belowBar' : 'aboveBar',
    shape: f.side === 'BUY' ? 'arrowUp' : 'arrowDown',
    color: FILL_COLORS[f.side],
    text: `${f.side === 'BUY' ? 'B' : 'S'} ${f.qty} @ ${f.price.toFixed(2)}`,
  }));
}

/** Working orders and the position's average price as lines on the replay pane. */
function replayPriceLines(snapshot: ReplaySnapshot): ChartPriceLine[] {
  const lines: ChartPriceLine[] = [];
  for (const view of snapshot.orders) {
    if (view.state === 'working' && view.order.price !== undefined) {
      lines.push({ price: view.order.price, color: '#f5a623', title: `${view.order.side} ${view.order.type} ${view.order.qty}`, dashed: true });
    }
    for (const exit of view.exits) {
      if (exit.state !== 'working') continue;
      lines.push({ price: exit.price, color: exit.role === 'take_profit' ? '#26a69a' : '#ef5350', title: exit.role === 'take_profit' ? 'TP' : 'SL', dashed: true });
    }
  }
  if (snapshot.account.netQty !== 0) {
    lines.push({ price: snapshot.account.avgPrice, color: '#4fc3f7', title: `Pos ${snapshot.account.netQty}` });
  }
  return lines;
}

const NO_MARKERS: readonly ChartMarker[] = [];

/** Sorted union of marker lists (the chart wants them in time order). */
const mergeMarkers = (...lists: readonly (readonly ChartMarker[])[]): readonly ChartMarker[] => {
  const nonEmpty = lists.filter((l) => l.length > 0);
  if (nonEmpty.length <= 1) return nonEmpty[0] ?? NO_MARKERS;
  return nonEmpty.flat().sort((a, b) => a.time - b.time);
};

const isTyping = (target: EventTarget | null) =>
  target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName));

/** The saved session setup; storage may be unavailable (private mode, sandboxed frames). */
function loadSessionSetup(): SessionSetup {
  try {
    return readSetup(window.localStorage.getItem(SESSIONS_KEY));
  } catch {
    return readSetup(null);
  }
}

/** Safe file name for a series export, e.g. `ESZ6_cme_1m.csv.gz`. */
function exportName(series: BarSeries, sdkFileName: string): string {
  const bar = series.bars[0] as NormalizedBar;
  const stem = [bar.symbol, bar.venue, bar.timeframe].map((part) => part.replace(/[^A-Za-z0-9._-]+/g, '_')).join('_');
  return `${stem}${sdkFileName.slice(sdkFileName.indexOf('.'))}`;
}

/**
 * The workstation: load bars (JSON, or CSV/Parquet/Arrow through the lake), validate them with
 * the SDK, keep them in the browser's DuckDB lake (OPFS), and chart them on a 1–16 pane grid
 * with synchronized crosshair, symbol, timeframe, date range and drawings, Rust/WASM
 * indicators, drawing tools and a Cmd/Ctrl+K command palette; export the active series as CSV,
 * Parquet or Arrow.
 */
export function App() {
  const [result, setResult] = useState<LoadResult>(EMPTY);
  const [fileName, setFileName] = useState<string | null>(null);
  const [core, setCore] = useState<CoreState>({ status: 'loading' });
  const [workspace, dispatch] = useReducer(workspaceReducer, undefined, () => initialWorkspace());
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [panel, setPanel] = useState<PanelId | null>(null);
  const hub = useMemo(() => new SyncHub(), []);
  const replay = useReplay();
  const [testerMarkers, setTesterMarkers] = useState<{ paneId: string | null; markers: ChartMarker[] }>({ paneId: null, markers: [] });
  const onTesterTrades = useCallback((paneId: string | null, markers: ChartMarker[]) => setTesterMarkers({ paneId, markers }), []);
  const [lakeState, setLakeState] = useState<LakeState>({ status: 'opening' });
  const [lakeError, setLakeError] = useState<string | null>(null);
  const [exportFormat, setExportFormat] = useState<ExportFormat>('csv');
  const [activity, setActivity] = useState<string | null>(null);
  const [market, setMarket] = useState<MarketStore | null>(null);
  const [marketVersion, setMarketVersion] = useState(0);
  const [calendarShown, setCalendarShown] = useState(false);
  const [calendarEvents, setCalendarEvents] = useState<MacroEvent[]>([]);
  const [sessionSetup, setSessionSetup] = useState<SessionSetup>(loadSessionSetup);
  const [firedAlerts, setFiredAlerts] = useState<FiredAlert[]>([]);
  const [alertToast, setAlertToast] = useState<{ text: string; panel: PanelId; key: string } | null>(null);
  const [screenerOms, setScreenerOms] = useState<OmsConnection>({ url: 'http://127.0.0.1:8710', token: '' });
  const alertTracker = useRef(new AlertTracker());
  const mobile = useMobile();
  const trackedSetup = useRef(sessionSetup);
  const [liveSettings, setLiveSettings] = useState<LiveSettings>(loadSettings);
  useEffect(() => saveSettings(liveSettings), [liveSettings]);

  useEffect(() => {
    try {
      window.localStorage.setItem(SESSIONS_KEY, JSON.stringify(sessionSetup));
    } catch {
      // Storage unavailable: the setup lasts for this page only.
    }
  }, [sessionSetup]);

  useEffect(() => {
    let live = true;
    loadQuantCore()
      .then(() => live && setCore({ status: 'ready', catalog: indicatorCatalog() }))
      .catch((error: unknown) => live && setCore({ status: 'failed', error: String(error) }));
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    let live = true;
    (async () => {
      const opened = await openBrowserLake();
      const stored = await opened.lake.fetch('NormalizedBar');
      if (!live) return;
      setLakeState({ status: 'ready', ...opened, storedBars: stored.length });
      if (stored.length > 0) {
        const series = groupSeries(stored);
        setResult((current) => (current.series.length > 0 ? current : { series, rejected: [] }));
      }
    })().catch((error: unknown) => live && setLakeState({ status: 'failed', error: message(error) }));
    return () => {
      live = false;
    };
  }, []);

  // Offline-first: once the Rust/WASM core and the lake have loaded, the service worker caches
  // the build (about 50 MB), so its downloads never compete with the page's first load.
  const startupDone = core.status !== 'loading' && lakeState.status !== 'opening';
  useEffect(() => {
    if (startupDone && serviceWorkerAvailable()) registerServiceWorker().catch((e: unknown) => console.warn('service worker:', e));
  }, [startupDone]);

  const openedLake = lakeState.status === 'ready' ? lakeState.lake : null;
  const lakePersistent = lakeState.status === 'ready' && lakeState.persistent;
  useEffect(() => {
    if (openedLake === null) return;
    let live = true;
    MarketStore.open(openedLake.engine)
      .then((store) => live && setMarket(store))
      .catch((error: unknown) => live && setLakeError(`Market tables: ${message(error)}`));
    return () => {
      live = false;
    };
  }, [openedLake]);
  const onMarketWritten = useCallback(() => {
    setMarketVersion((v) => v + 1);
    if (openedLake !== null && lakePersistent) void openedLake.checkpoint();
  }, [openedLake, lakePersistent]);
  const onScreenerEvent = useCallback(
    (event: LocalAlertEvent) => setAlertToast({ text: eventText(event), panel: 'screener', key: `screener:${event.seq}` }),
    [],
  );
  const onLakeWritten = useCallback(() => {
    if (openedLake !== null && lakePersistent) void openedLake.checkpoint();
  }, [openedLake, lakePersistent]);
  const calendarMarkers = useMemo(() => (calendarShown ? eventMarkers(calendarEvents) : NO_MARKERS), [calendarShown, calendarEvents]);

  useEffect(() => {
    hub.settings = { crosshair: workspace.sync.crosshair, dateRange: workspace.sync.dateRange };
  }, [hub, workspace.sync]);

  // Live series: every visible pane on a live venue, plus the order flow market's book.
  const shownPanes = useMemo(() => visiblePanes(workspace), [workspace.panes, workspace.layoutId]);
  const activeLiveMarket = liveMarketOf(shownPanes[workspace.active]?.instrument);
  // What the live controls describe: the active chart's market in the timeframe the feed streams for it.
  const activeLiveChart: LiveChart | null =
    activeLiveMarket === null ? null : { ...activeLiveMarket, timeframe: shownPanes[workspace.active]?.timeframe ?? liveSettings.timeframe };
  // The active live market keeps a rolling tape (trades, best bid/ask); its depth streams while the order flow panel is open.
  const tapeMarket = liveSettings.enabled && activeLiveMarket !== null ? `${activeLiveMarket.symbol}@${activeLiveMarket.venue}` : null;
  const recordBook = tapeMarket !== null && panel === 'orderflow';
  const liveWants = useMemo((): LiveWant[] => {
    if (!liveSettings.enabled) return [];
    const byMarket = new Map<string, { venue: LiveVenue; symbol: string; timeframes: Set<string>; book: boolean }>();
    for (const pane of shownPanes) {
      const m = liveMarketOf(pane.instrument);
      if (m === null) continue;
      const tf = pane.timeframe ?? liveSettings.timeframe;
      if (!supportsInterval(m.venue, tf)) continue;
      const id = `${m.symbol}@${m.venue}`;
      const entry = byMarket.get(id) ?? { venue: m.venue, symbol: m.symbol, timeframes: new Set<string>(), book: false };
      entry.timeframes.add(tf);
      if (recordBook && id === tapeMarket) entry.book = true;
      byMarket.set(id, entry);
    }
    return [...byMarket.values()].map((e) => ({ venue: e.venue, symbol: e.symbol, timeframes: [...e.timeframes].sort(), book: e.book }));
  }, [liveSettings.enabled, liveSettings.timeframe, shownPanes, tapeMarket, recordBook]);
  const liveLake = lakeState.status === 'ready' ? lakeState.lake : null;
  const onLiveBarsSaved = useCallback(() => {
    if (liveLake === null) return;
    liveLake
      .count('NormalizedBar')
      .then((storedBars) => setLakeState((s) => (s.status === 'ready' ? { ...s, storedBars } : s)))
      .catch((error: unknown) => setLakeError(message(error)));
  }, [liveLake]);
  const feed = useLiveFeed({
    enabled: liveSettings.enabled,
    wants: liveWants,
    tapeMarket,
    recordBook,
    lake: liveLake,
    persistent: lakeState.status === 'ready' && lakeState.persistent,
    onBarsSaved: onLiveBarsSaved,
  });
  const liveKeys = useMemo(() => new Set(feed.series.map((s) => s.key)), [feed.series]);
  const allSeries = useMemo(
    () => (feed.series.length === 0 ? result.series : [...result.series.filter((s) => !liveKeys.has(s.key)), ...feed.series]),
    [result.series, feed.series, liveKeys],
  );
  const pendingLive = useMemo(() => liveWants.map((w) => `${w.symbol}@${w.venue}`), [liveWants]);
  const seriesCatalog = useMemo(() => new SeriesCatalog(allSeries), [allSeries]);
  useEffect(() => dispatch({ type: 'data', available: seriesCatalog.available, keep: pendingLive }), [seriesCatalog, pendingLive]);
  // Daily closes for the risk cockpit (native 1d, or resampled from a finer series).
  const riskSource = useMemo<BarSource>(() => {
    const instruments = seriesCatalog.instruments;
    return {
      instruments,
      daily: (instrument) => (seriesCatalog.timeframes(instrument).includes('1d') ? (seriesCatalog.resolve(instrument, '1d')?.bars ?? null) : null),
    };
  }, [seriesCatalog]);

  const layout = layoutOf(workspace);
  const panes = shownPanes;
  const resolved = useMemo(
    () => panes.map((pane) => seriesCatalog.resolve(pane.instrument, pane.timeframe)),
    [panes, seriesCatalog],
  );
  const activePane = panes[workspace.active];
  const active = resolved[workspace.active] ?? undefined;
  const activeTimeframe = active?.bars[0]?.timeframe ?? null;
  const chartContext = useMemo<ChartContext>(() => {
    const [symbol, venue] = (activePane?.instrument ?? '').split('@');
    return {
      ...(symbol ? { symbol } : {}),
      ...(venue ? { venue } : {}),
      ...(activeTimeframe === null ? {} : { timeframe: activeTimeframe }),
    };
  }, [activePane?.instrument, activeTimeframe]);
  const indicatorSpecs = core.status === 'ready' ? core.catalog : null;

  const paneIndicators = useMemo(
    () =>
      panes.map((pane, i) => {
        const bars = resolved[i]?.bars;
        return indicatorSpecs === null || bars === undefined || bars.length === 0
          ? NO_PANE_INDICATORS
          : computeIndicators(indicatorSpecs, bars, pane.indicators);
      }),
    [panes, resolved, indicatorSpecs],
  );
  const activeIndicators = paneIndicators[workspace.active] ?? NO_PANE_INDICATORS;

  // A replay ends when its pane switches to other data.
  const replayPane = replay.session === null ? -1 : panes.findIndex((p) => p.id === replay.session?.paneId);
  const replayKey = replayPane < 0 ? null : (resolved[replayPane]?.key ?? null);
  useEffect(() => {
    if (replay.session !== null && replayKey !== replay.session.key) replay.stop();
  }, [replay, replayKey]);
  const replayView = useMemo(
    () =>
      replay.snapshot === null || indicatorSpecs === null
        ? null
        : {
            bars: replay.snapshot.bars,
            markers: replayMarkers(replay.snapshot),
            priceLines: replayPriceLines(replay.snapshot),
            indicators: computeIndicators(indicatorSpecs, replay.snapshot.bars, panes[replayPane]?.indicators ?? []).indicators,
          },
    [replay.snapshot, indicatorSpecs, panes, replayPane],
  );

  // Bars each pane draws (a replaying pane shows the replayed bars) and their identity.
  const paneBars = useMemo(
    () => panes.map((_, i) => (i === replayPane && replayView !== null ? replayView.bars : (resolved[i]?.bars ?? null))),
    [panes, resolved, replayPane, replayView],
  );
  const paneKeys = useMemo(
    () => panes.map((_, i) => (i === replayPane && replayView !== null ? `${resolved[i]?.key ?? ''} replay` : (resolved[i]?.key ?? null))),
    [panes, resolved, replayPane, replayView],
  );
  const coreReady = core.status === 'ready';
  const sessionsByPane = useMemo(
    (): PaneSessions[] => paneBars.map((bars) => (bars === null ? NO_PANE_SESSIONS : paneSessions(bars, sessionSetup, coreReady ? sessionAnalytics : null))),
    [paneBars, sessionSetup, coreReady],
  );
  // Session alerts fire when a pane's data advances (replay, appended bars) past a new event.
  useEffect(() => {
    if (trackedSetup.current !== sessionSetup) {
      trackedSetup.current = sessionSetup;
      alertTracker.current.reset();
    }
    const now = Date.now();
    const fresh: FiredAlert[] = [];
    const live: [string, string][] = [];
    panes.forEach((pane, i) => {
      const key = paneKeys[i];
      if (key === null || key === undefined) return;
      live.push([pane.id, key]);
      fresh.push(...alertTracker.current.update(pane.id, key, sessionsByPane[i]?.alerts ?? [], now));
    });
    alertTracker.current.retain(live);
    if (fresh.length > 0) {
      const newestFirst = [...fresh].reverse();
      setFiredAlerts((list) => [...newestFirst, ...list].slice(0, 200));
      const newest = newestFirst[0];
      if (newest !== undefined) setAlertToast({ text: newest.text, panel: 'sessions', key: `${newest.pane}:${newest.key}` });
    }
  }, [panes, paneKeys, sessionsByPane, sessionSetup]);
  useEffect(() => {
    if (alertToast === null) return;
    const timer = window.setTimeout(() => setAlertToast(null), 6000);
    return () => window.clearTimeout(timer);
  }, [alertToast]);

  const loadTrades = useCallback(
    async (bars: readonly NormalizedBar[], start: number): Promise<ReadonlyMap<number, readonly RecordedTrade[]>> => {
      const first = bars[start];
      const last = bars[bars.length - 1];
      if (lakeState.status !== 'ready' || first === undefined || last === undefined) return new Map();
      const ticks = await lakeState.lake.fetch('NormalizedTick', {
        symbols: [first.symbol],
        venues: [first.venue],
        startMs: first.ts_open,
        endMs: last.ts_open + (timeframeDurationMs(last.timeframe) ?? 60_000),
      });
      const trades = ticks.map((t) => ({ time: Number(t.ts_ns / 1_000_000n), price: t.price, size: t.size }));
      return tradesByBar(bars, trades);
    },
    [lakeState],
  );

  const timeframesOf = useCallback((instrument: string) => seriesCatalog.timeframes(instrument), [seriesCatalog]);
  const collab = useCollab({ oms: screenerOms, hub, drawings: workspace.drawings, panes, dispatch, timeframes: timeframesOf });
  const { roomFor, canEdit } = collab;
  const offline = useOfflineWorkspace({ drawings: workspace.drawings, dispatch, oms: screenerOms, me: collab.me });
  const screenerAlerts = useScreenerAlerts(openedLake?.engine ?? null, core.status === 'ready', onScreenerEvent, offline.loaded ? (offline.workspace?.alerts ?? null) : null);

  const createDrawing = useCallback(
    (paneIndex: number, drawing: NewDrawing) => {
      const pane = workspace.panes[paneIndex];
      if (pane === undefined || pane.instrument === null) return;
      const room = roomFor(pane.id);
      dispatch({
        type: 'draw',
        drawing: { ...drawing, id: crypto.randomUUID(), paneId: pane.id, instrument: pane.instrument, ...(room === undefined ? {} : { room }) },
      });
    },
    [workspace.panes, roomFor],
  );

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setPaletteOpen((open) => !open);
        return;
      }
      if (isTyping(event.target)) return;
      if ((event.key === 'Delete' || event.key === 'Backspace') && workspace.selectedDrawing !== null) {
        event.preventDefault();
        const selected = workspace.drawings.find((d) => d.id === workspace.selectedDrawing);
        if (selected === undefined || canEdit(selected)) dispatch({ type: 'delete-drawing', id: workspace.selectedDrawing });
      } else if (event.key === 'Escape') {
        dispatch({ type: 'tool', tool: null });
        dispatch({ type: 'select-drawing', id: null });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [workspace.selectedDrawing, workspace.drawings, canEdit]);

  const commands = useMemo((): Command[] => {
    const list: Command[] = [];
    const pane = workspace.active;
    for (const l of LAYOUTS) {
      list.push({
        id: `layout/${l.id}`,
        group: 'Layout',
        title: l.label,
        keywords: `${l.cells.length} charts panes grid`,
        hint: l.id === workspace.layoutId ? 'current' : `${l.cells.length}`,
        run: () => dispatch({ type: 'layout', id: l.id }),
      });
    }
    for (const key of SYNC_KEYS) {
      const on = workspace.sync[key];
      list.push({
        id: `sync/${key}`,
        group: 'Sync',
        title: `${on ? 'Stop syncing' : 'Sync'} ${SYNC_LABELS[key].toLowerCase()}`,
        keywords: `synchronize link ${SYNC_LABELS[key]}`,
        hint: on ? 'on' : 'off',
        run: () => dispatch({ type: 'sync', key, on: !on }),
      });
    }
    for (const instrument of seriesCatalog.instruments) {
      list.push({
        id: `symbol/${instrument}`,
        group: 'Symbol',
        title: instrument,
        run: () => dispatch({ type: 'series', pane, instrument }),
      });
    }
    for (const tf of activePane?.instrument ? seriesCatalog.timeframes(activePane.instrument) : []) {
      list.push({
        id: `timeframe/${tf}`,
        group: 'Timeframe',
        title: tf,
        keywords: 'interval resolution',
        run: () => dispatch({ type: 'series', pane, timeframe: tf }),
      });
    }
    for (const kind of DRAWING_KINDS) {
      list.push({
        id: `draw/${kind}`,
        group: 'Draw',
        title: DRAWING_LABELS[kind],
        keywords: 'drawing tool',
        run: () => dispatch({ type: 'tool', tool: kind }),
      });
    }
    list.push({ id: 'draw/clear', group: 'Draw', title: 'Clear all drawings', run: () => dispatch({ type: 'clear-drawings' }) });
    for (const spec of indicatorSpecs ?? []) {
      list.push({
        id: `indicator/${spec.id}`,
        group: 'Indicator',
        title: spec.name,
        keywords: `${spec.id} ${spec.category}`,
        run: () => dispatch({ type: 'add-indicator', pane, id: spec.id }),
      });
    }
    for (const t of allTemplates(sessionSetup)) {
      const on = sessionSetup.shaded.includes(t.id);
      list.push({
        id: `session/${t.id}`,
        group: 'Session',
        title: `${on ? 'Hide' : 'Shade'} ${t.name}`,
        keywords: 'session background highlight vwap',
        hint: on ? 'shaded' : '',
        run: () => setSessionSetup((s) => ({ ...s, shaded: on ? s.shaded.filter((x) => x !== t.id) : [...s.shaded, t.id] })),
      });
    }
    for (const p of PANELS) {
      list.push({ id: `panel/${p.id}`, group: 'Panel', title: p.label, keywords: 'open show', run: () => setPanel(p.id) });
    }
    list.push({
      id: 'indicator/clear',
      group: 'Indicator',
      title: 'Remove all indicators from this chart',
      run: () => dispatch({ type: 'indicators', pane, ids: [] }),
    });
    return list;
  }, [workspace.active, workspace.layoutId, workspace.sync, activePane, seriesCatalog, indicatorSpecs, sessionSetup]);

  const seasonalBars = useMemo(() => {
    const instrument = activePane?.instrument ?? null;
    if (instrument === null || !seriesCatalog.timeframes(instrument).includes('1d')) return null;
    return seriesCatalog.resolve(instrument, '1d')?.bars ?? null;
  }, [activePane?.instrument, seriesCatalog]);
  const priceOf = useCallback(
    (symbol: string) => {
      const instrument = seriesCatalog.instruments.find((i) => i.split('@')[0] === symbol);
      const bars = instrument === undefined ? undefined : seriesCatalog.resolve(instrument, null)?.bars;
      return bars?.[bars.length - 1]?.close ?? null;
    },
    [seriesCatalog],
  );

  const indicatorError = activeIndicators.errors[0] ?? (core.status === 'failed' ? core.error : null);

  /** Runs a lake write (waiting for the lake to open), makes it durable, and refreshes the count. */
  async function writeLake(write: (lake: DataLake) => Promise<string>): Promise<void> {
    setLakeError(null);
    try {
      const opened = await openBrowserLake();
      const note = await write(opened.lake);
      if (opened.persistent) await opened.lake.checkpoint();
      const storedBars = await opened.lake.count('NormalizedBar');
      setLakeState({ status: 'ready', ...opened, storedBars });
      setActivity(note);
    } catch (error) {
      setLakeError(message(error));
    }
  }

  async function onFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (file === undefined) return;
    const loaded = loadBars(await file.text());
    setFileName(file.name);
    setResult(loaded);
    const bars = loaded.series.flatMap((s) => s.bars);
    if (bars.length > 0) {
      await writeLake(async (lake) => `Saved ${await lake.ingest('NormalizedBar', bars)} bars from ${file.name}`);
    }
  }

  async function onImport(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (file === undefined) return;
    const bytes = new Uint8Array(await file.arrayBuffer());
    await writeLake(async (lake) => {
      const imported = await lake.importFile('NormalizedBar', bytes, { fileName: file.name });
      const series = groupSeries(await lake.fetch('NormalizedBar'));
      setFileName(file.name);
      setResult({ series, rejected: [] });
      return `Imported ${imported} bars from ${file.name}`;
    });
  }

  async function onExport() {
    if (lakeState.status !== 'ready' || active === undefined) return;
    const bar = active.bars[0];
    if (bar === undefined) return;
    setLakeError(null);
    try {
      const file = await lakeState.lake.export('NormalizedBar', {
        format: exportFormat,
        symbols: [bar.symbol],
        venues: [bar.venue],
        where: 'timeframe = ?',
        params: [bar.timeframe],
      });
      const name = exportName(active, file.fileName);
      downloadFile(file.bytes, name, file.mimeType);
      setActivity(`Exported ${file.rows} bars to ${name}`);
    } catch (error) {
      setLakeError(message(error));
    }
  }

  if (mobile) {
    return (
      <MobileWorkstation
        series={allSeries}
        catalog={indicatorSpecs}
        indicatorsFor={(bars, ids) => (indicatorSpecs === null ? [] : computeIndicators(indicatorSpecs, bars, ids).indicators)}
        drawings={workspace.drawings}
        onFile={onFile}
        status={active ? `${allSeries.length} series · ${lakeState.status === 'ready' && lakeState.persistent ? 'saved on this device' : 'in memory'}` : 'No data loaded'}
        offline={!offline.online}
        oms={screenerOms}
        onOms={setScreenerOms}
      />
    );
  }

  return (
    <div className="flex h-full flex-col">
      <header className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-panel-edge px-4 py-2 text-sm [&>*]:whitespace-nowrap">
        <span className="font-semibold tracking-wide">QuantTerminal Pro</span>
        <LiveBar
          settings={liveSettings}
          onSettings={setLiveSettings}
          onShow={(venue, symbol, timeframe) => dispatch({ type: 'series', pane: workspace.active, instrument: `${symbol}@${venue}`, timeframe })}
          status={feed.status}
          chart={activeLiveChart}
          online={feed.online}
          error={feed.error}
          tap={feed.tap}
          activeKey={activeLiveMarket !== null && active !== undefined && liveKeys.has(active.key) ? active.key : null}
          persisted={feed.persisted}
        />
        <label className="cursor-pointer rounded border border-panel-edge px-2 py-1 hover:bg-panel-edge">
          Open bars (JSON)
          <input data-testid="file-input" type="file" accept="application/json,.json" className="hidden" onChange={onFile} />
        </label>
        <label
          className={`rounded border border-panel-edge px-2 py-1 ${lakeState.status === 'ready' ? 'cursor-pointer hover:bg-panel-edge' : 'opacity-50'}`}
        >
          Import CSV / Parquet / Arrow
          <input
            data-testid="import-input"
            type="file"
            accept={IMPORT_ACCEPT}
            className="hidden"
            disabled={lakeState.status !== 'ready'}
            onChange={onImport}
          />
        </label>
        {allSeries.length > 1 && (
          <select
            data-testid="series-select"
            className="rounded border border-panel-edge bg-panel px-2 py-1"
            value={active?.key}
            onChange={(e) => {
              const bar = allSeries.find((x) => x.key === e.target.value)?.bars[0];
              if (bar !== undefined) {
                dispatch({ type: 'series', pane: workspace.active, instrument: `${bar.symbol}@${bar.venue}`, timeframe: bar.timeframe });
              }
            }}
          >
            {allSeries.map((s) => (
              <option key={s.key} value={s.key}>
                {s.key}
              </option>
            ))}
          </select>
        )}
        <select
          data-testid="indicator-select"
          aria-label="Indicator"
          className="rounded border border-panel-edge bg-panel px-2 py-1"
          disabled={core.status !== 'ready'}
          value={activePane?.indicators.at(-1) ?? ''}
          onChange={(e) => dispatch({ type: 'indicators', pane: workspace.active, ids: e.target.value === '' ? [] : [e.target.value] })}
        >
          <option value="">{core.status === 'ready' ? `Indicators (${core.catalog.length})` : 'Loading indicators…'}</option>
          {core.status === 'ready' &&
            groupByCategory(core.catalog).map(([category, specs]) => (
              <optgroup key={category} label={category}>
                {specs.map((spec) => (
                  <option key={spec.id} value={spec.id}>
                    {spec.name}
                  </option>
                ))}
              </optgroup>
            ))}
        </select>
        <span data-testid="status" className="text-ink-muted">
          {active
            ? `${active.bars.length} bars · ${active.key}${fileName ? ` · ${fileName}` : ''}`
            : 'No data loaded'}
        </span>
        <span data-testid="lake-status" className="text-ink-muted" title={lakeState.status === 'ready' ? (lakeState.notice ?? '') : ''}>
          {lakeState.status === 'opening' && 'Opening lake…'}
          {lakeState.status === 'failed' && `Lake unavailable: ${lakeState.error}`}
          {lakeState.status === 'ready' &&
            (lakeState.persistent
              ? `Lake: ${lakeState.storedBars} bars saved in this browser`
              : `Lake: ${lakeState.storedBars} bars in memory only, not saved`)}
        </span>
        <span className="flex items-center gap-1">
          <select
            data-testid="export-format"
            aria-label="Export format"
            className="rounded border border-panel-edge bg-panel px-2 py-1"
            value={exportFormat}
            onChange={(e) => setExportFormat(e.target.value as ExportFormat)}
          >
            {EXPORT_FORMATS.map((format) => (
              <option key={format} value={format}>
                {FORMAT_LABELS[format]}
              </option>
            ))}
          </select>
          <button
            data-testid="export-button"
            type="button"
            className="rounded border border-panel-edge px-2 py-1 hover:bg-panel-edge disabled:opacity-50"
            disabled={lakeState.status !== 'ready' || active === undefined}
            onClick={onExport}
          >
            Export
          </button>
        </span>
        {activity !== null && (
          <span data-testid="lake-activity" className="text-ink-muted">
            {activity}
          </span>
        )}
        {lakeError !== null && (
          <span data-testid="lake-error" className="text-down">
            {lakeError}
          </span>
        )}
        {result.rejected.length > 0 && (
          <span data-testid="rejected" className="text-down" title={result.rejected.map((r) => `#${r.index}: ${r.reason}`).join('\n')}>
            {result.rejected.length} rejected
          </span>
        )}
        {activeIndicators.indicators.length > 0 && (
          <span data-testid="indicator-status" className="text-ink-muted">
            {activeIndicators.indicators.map((i) => `${i.spec.name}: ${i.series.map((s) => s.name).join(', ')}`).join(' · ')}
          </span>
        )}
        {indicatorError !== null && (
          <span data-testid="indicator-error" className="text-down">
            {indicatorError}
          </span>
        )}
        {alertToast !== null && (
          <button
            type="button"
            data-testid="alert-toast"
            data-panel={alertToast.panel}
            className="ml-auto rounded border border-accent bg-accent/15 px-2 py-0.5 text-accent"
            onClick={() => {
              setAlertToast(null);
              setPanel(alertToast.panel);
            }}
          >
            ● {alertToast.text}
          </button>
        )}
      </header>
      <Toolbar
        layoutId={workspace.layoutId}
        instruments={seriesCatalog.instruments}
        instrument={activePane?.instrument ?? null}
        timeframes={activePane?.instrument ? seriesCatalog.timeframes(activePane.instrument) : []}
        timeframe={active?.bars[0]?.timeframe ?? activePane?.timeframe ?? null}
        sync={workspace.sync}
        tool={workspace.tool}
        drawingCount={workspace.drawings.length}
        onLayout={(id) => dispatch({ type: 'layout', id })}
        onInstrument={(instrument) => dispatch({ type: 'series', pane: workspace.active, instrument })}
        onTimeframe={(timeframe) => dispatch({ type: 'series', pane: workspace.active, timeframe })}
        onSync={(key, on) => dispatch({ type: 'sync', key, on })}
        onTool={(tool) => dispatch({ type: 'tool', tool })}
        onClearDrawings={() => dispatch({ type: 'clear-drawings' })}
        onPalette={() => setPaletteOpen(true)}
      >
        <span className="flex items-center gap-1" role="group" aria-label="Panels">
          {PANELS.map((p) => (
            <button
              key={p.id}
              type="button"
              data-testid={`panel-${p.id}`}
              aria-pressed={panel === p.id}
              className={`rounded border px-2 py-0.5 ${panel === p.id ? 'border-accent bg-accent/15 text-accent' : 'border-panel-edge text-ink-muted hover:bg-panel-edge'}`}
              onClick={() => setPanel(panel === p.id ? null : p.id)}
            >
              {p.label}
            </button>
          ))}
        </span>
      </Toolbar>
      <main className="min-h-0 flex-1">
        {allSeries.length === 0 ? (
          <EmptyState live={liveSettings.enabled} />
        ) : (
          <ChartGrid
            layout={layout}
            cols={workspace.cols}
            rows={workspace.rows}
            active={workspace.active}
            onResize={(axis, index, delta) => dispatch({ type: 'resize', axis, index, delta })}
            renderPane={(i) => {
              const pane = panes[i];
              const shown = resolved[i];
              if (pane === undefined || shown === null || shown === undefined) {
                return <div className="flex h-full items-center justify-center text-xs text-ink-muted">No bars for this pane</div>;
              }
              const replaying = i === replayPane ? replayView : null;
              const sessions = sessionsByPane[i] ?? NO_PANE_SESSIONS;
              return (
                <ChartPane
                  paneId={pane.id}
                  instrument={pane.instrument}
                  bars={replaying?.bars ?? shown.bars}
                  dataKey={replaying === null ? shown.key : `${shown.key} replay`}
                  indicators={replaying?.indicators ?? (paneIndicators[i] ?? NO_PANE_INDICATORS).indicators}
                  markers={mergeMarkers(
                    replaying === null ? (testerMarkers.paneId === pane.id ? testerMarkers.markers : NO_MARKERS) : replaying.markers,
                    calendarMarkers,
                    sessions.markers,
                  )}
                  sessionScene={sessions.scene}
                  overlayLines={sessions.lines}
                  {...(replaying === null ? {} : { priceLines: replaying.priceLines })}
                  drawings={drawingsForPane(workspace, pane)}
                  selectedDrawing={workspace.selectedDrawing}
                  tool={i === workspace.active && !collab.readOnly(pane.id) ? workspace.tool : null}
                  hub={hub}
                  active={i === workspace.active}
                  syncDateRange={workspace.sync.dateRange}
                  onActivate={() => dispatch({ type: 'activate', pane: i })}
                  onDrawingCreate={(drawing) => createDrawing(i, drawing)}
                  onDrawingChange={(drawing) => canEdit(drawing) && dispatch({ type: 'update-drawing', drawing })}
                  onDrawingSelect={(id) => dispatch({ type: 'select-drawing', id })}
                  collab={collab.sceneFor(pane)}
                  pickMode={collab.pickMode && pane.id === collab.roomPaneId}
                  onPick={collab.pick}
                  onPinSelect={(id) => {
                    collab.selectThread(id);
                    setPanel('collab');
                  }}
                  {...(replaying === null && shown.resampledFrom === null && liveKeys.has(shown.key)
                    ? { liveTap: feed.tap, liveKey: shown.key, ...(liveSettings.enabled ? { onNeedOlder: () => feed.loadOlder(shown.key) } : {}) }
                    : {})}
                />
              );
            }}
          />
        )}
      </main>
      {panel !== null && (
        <section
          data-testid="dock"
          className={`${panel === 'orderflow' ? 'h-[64vh] overflow-hidden' : panel === 'sessions' ? 'h-[40vh] overflow-hidden' : panel === 'screener' ? 'h-[58vh] overflow-hidden' : panel === 'agent' ? 'h-[70vh] overflow-hidden' : panel === 'alerts' ? 'h-[60vh] overflow-hidden' : panel === 'risk' ? 'h-[72vh] overflow-hidden' : panel === 'collab' || panel === 'workspace' ? 'h-[44vh] overflow-hidden' : panel === 'social' || panel === 'market' ? 'h-[56vh] overflow-hidden' : 'h-[46vh] overflow-auto'} min-h-48 shrink-0 border-t border-panel-edge bg-panel-raised`}
        >
          {panel === 'tester' && (
            <StrategyTester
              target={activePane === undefined || active === undefined ? null : { paneId: activePane.id, key: active.key, bars: active.bars }}
              onTrades={onTesterTrades}
            />
          )}
          {panel === 'replay' && (
            <ReplayPanel
              replay={replay}
              target={activePane === undefined || active === undefined ? null : { paneId: activePane.id, key: active.key, bars: active.bars }}
              loadTrades={loadTrades}
            />
          )}
          {panel === 'heatmap' && (
            <HeatmapPanel
              store={market}
              series={allSeries}
              instruments={seriesCatalog.instruments}
              onSelect={(instrument) => dispatch({ type: 'series', pane: workspace.active, instrument })}
              version={marketVersion}
              onWritten={onMarketWritten}
            />
          )}
          {panel === 'seasonals' && <SeasonalsPanel instrument={activePane?.instrument ?? null} bars={seasonalBars} coreReady={core.status === 'ready'} />}
          {panel === 'fundamentals' && (
            <FundamentalsPanel
              store={market}
              activeSymbol={activePane?.instrument?.split('@')[0] ?? null}
              priceOf={priceOf}
              version={marketVersion}
              onWritten={onMarketWritten}
            />
          )}
          {panel === 'sessions' && (
            <SessionsPanel
              setup={sessionSetup}
              onSetup={setSessionSetup}
              active={activePane === undefined || active === undefined ? null : (sessionsByPane[workspace.active] ?? null)}
              activeLabel={active?.key ?? null}
              fired={firedAlerts}
              onClearFired={() => setFiredAlerts([])}
            />
          )}
          {panel === 'screener' && (
            <ScreenerPanel
              lake={openedLake}
              coreReady={core.status === 'ready'}
              alerts={screenerAlerts}
              oms={screenerOms}
              onOms={setScreenerOms}
              instruments={seriesCatalog.instruments}
              onSelect={(instrument) => dispatch({ type: 'series', pane: workspace.active, instrument })}
            />
          )}
          {panel === 'agent' && (
            <AgentPanel
              lake={openedLake}
              coreReady={core.status === 'ready'}
              context={chartContext}
              paneId={activePane?.id ?? null}
              paneKey={active?.key ?? null}
              onTrades={onTesterTrades}
            />
          )}
          {panel === 'alerts' && (
            <SmartAlertPanel
              coreReady={core.status === 'ready'}
              target={activePane === undefined || active === undefined ? null : { paneId: activePane.id, key: active.key, bars: active.bars }}
              oms={screenerOms}
              onOms={setScreenerOms}
              onMarkers={onTesterTrades}
            />
          )}
          {panel === 'risk' && (
            <RiskPanel
              coreReady={core.status === 'ready'}
              source={riskSource}
              oms={screenerOms}
              onOms={setScreenerOms}
              onSelect={(instrument) => dispatch({ type: 'series', pane: workspace.active, instrument })}
            />
          )}
          {panel === 'workspace' && (
            <WorkspacePanel
              offline={offline}
              collab={collab}
              oms={screenerOms}
              onOms={setScreenerOms}
              symbol={active?.bars[0]?.symbol ?? null}
              lastPrice={active?.bars.at(-1)?.close ?? null}
              drawingCount={workspace.drawings.filter((d) => d.room === undefined).length}
              alertCount={screenerAlerts.alerts.length}
            />
          )}
          {panel === 'collab' && <CollabPanel collab={collab} oms={screenerOms} onOms={setScreenerOms} activePane={activePane ?? null} />}
          {panel === 'social' && <SocialPanel oms={screenerOms} onOms={setScreenerOms} me={collab.me} onConnect={collab.connect} />}
          {panel === 'market' && (
            <MarketplacePanel
              oms={screenerOms}
              onOms={setScreenerOms}
              me={collab.me}
              onConnect={collab.connect}
              defaults={active?.bars[0] === undefined ? null : { symbol: active.bars[0].symbol, venue: active.bars[0].venue, timeframe: active.bars[0].timeframe }}
            />
          )}
          {panel === 'orderflow' && <OrderFlowPanel lake={openedLake} coreReady={core.status === 'ready'} onWritten={onLakeWritten} live={feed.tape} />}
          {panel === 'calendar' && (
            <CalendarPanel
              store={market}
              showOnCharts={calendarShown}
              onShowOnCharts={setCalendarShown}
              onEvents={setCalendarEvents}
              version={marketVersion}
              onWritten={onMarketWritten}
            />
          )}
        </section>
      )}
      {paletteOpen && <CommandPalette commands={commands} onClose={() => setPaletteOpen(false)} />}
    </div>
  );
}

function EmptyState({ live }: { live: boolean }) {
  return (
    <div data-testid="empty-state" className="flex h-full items-center justify-center text-ink-muted">
      {live
        ? 'Loading live bars…'
        : 'Turn on Live for streaming crypto bars, open a JSON array of NormalizedBar rows, or import CSV, Parquet or Arrow, to chart it.'}
    </div>
  );
}
