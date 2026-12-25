import { indicatorCatalog, loadQuantCore, sessionAnalytics, type ChartContext, type IndicatorSpec } from '@quantterminal/quant-wasm';
import {
  EXPORT_FORMATS,
  FILE_SUFFIXES,
  MarketStore,
  type DataLake,
  type ExportFormat,
  type MacroEvent,
  type NormalizedBar,
} from '@quantterminal/sdk';
import { liveIntervals, supportsInterval, type LiveMarketInfo, type LiveVenue, type LiveWant } from '@quantterminal/sdk/live';
import { BellRing, BookOpen } from 'lucide-react';
import { useCallback, useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore, type ChangeEvent, type ReactNode } from 'react';

import { PriceAlertList } from './alerts/PriceAlerts.tsx';
import { alertIdOf, alertText, dragged, levelsOf, barsFor } from './alerts/priceAlerts.ts';
import { drawingOptions, indicatorOptions, type AlertOptions } from './alerts/options.ts';
import { useAlertWatch, type AlertWorld } from './alerts/useAlertWatch.ts';
import { fillChime } from './alerts/chime.ts';
import { loadFillSound } from './alerts/fillSound.ts';
import { notices } from './alerts/notices.ts';
import { formatFor, usePriceAlerts } from './alerts/usePriceAlerts.ts';
import { drawnLines } from './alerts/values.ts';
import { ChartPane, type ChartAlert, type ChartMarker, type ChartPriceLine, type CompareSeries, type NewDrawing, type RangeRequest } from './chart/ChartPane.tsx';
import type { LegendStatus } from './chart/ChartLegend.tsx';
import { ChartMenu } from './chart/ChartMenu.tsx';
import { createHoverStore } from './chart/hover.ts';
import { NORMAL_SCALE, isPriceDriven } from './chart/types.ts';
import type { BrowserLake } from './data/browserLake.ts';
import { downloadFile } from './data/download.ts';
import { lakeSeriesOf, type CatalogSeries, type LakeSeries, type StoredSeries } from './data/lakeSeries.ts';
import { loadBars, type LoadResult } from './data/loadBars.ts';
import { lookFor, rememberLook } from './drawings/defaults.ts';
import { DRAWING_KINDS, DRAWING_LABELS, TOOL_LABELS, type ChartTool, type Drawing } from './drawings/model.ts';
import { HeatmapPage } from './heatmap/HeatmapPage.tsx';
import { NO_PANE_INDICATORS, computePaneIndicators } from './indicators/compute.ts';
import { VISIBLE_PROFILE } from './indicators/visibleProfile.ts';
import { eventMarkers } from './market/calendar.ts';
import { CalendarPanel } from './market/CalendarPanel.tsx';
import { FundamentalsPanel } from './market/FundamentalsPanel.tsx';
import { SeasonalsPanel } from './market/SeasonalsPanel.tsx';
import { OrderBook } from './orderflow/OrderBook.tsx';
import { OrderFlowPanel } from './orderflow/OrderFlowPanel.tsx';
import { CommandPalette } from './palette/CommandPalette.tsx';
import type { Command } from './palette/commands.ts';
import { tradesByBar, type RecordedTrade, type ReplaySnapshot } from './replay/engine.ts';
import { ReplayPanel } from './replay/ReplayPanel.tsx';
import { eventText, type LocalAlertEvent } from './screener/alerts.ts';
import { OmsProvider, useOmsSession } from './oms/session.tsx';
import { AgentPanel } from './agent/AgentPanel.tsx';
import { CollabPanel } from './collab/CollabPanel.tsx';
import { useCollab } from './collab/useCollab.ts';
import { CompareSheet, GridSheet, LayoutsSheet, TypeSheet } from './mobile/ChartSheets.tsx';
import { DrawSheet } from './mobile/DrawSheet.tsx';
import { FavoriteTools } from './mobile/FavoriteTools.tsx';
import { IntervalSheet } from './mobile/IntervalSheet.tsx';
import { PhoneBar } from './mobile/PhoneBar.tsx';
import { neighbour, phonePageOf, type PhonePage } from './mobile/phonePages.ts';
import { PhoneHome, PhoneReplay, PhoneShell } from './mobile/PhoneShell.tsx';
import { useToolBar } from './mobile/toolBar.ts';
import { ToolsSheet, type ToolAction } from './mobile/ToolsSheet.tsx';
import { useMobile } from './mobile/useMobile.ts';
import { useBackButton, usePhone } from './mobile/usePhone.ts';
import { useOfflineWorkspace } from './offline/useOfflineWorkspace.ts';
import { WorkspacePanel } from './offline/WorkspacePanel.tsx';
import { SmartAlertPanel } from './alerts/SmartAlertPanel.tsx';
import { RiskPanel } from './risk/RiskPanel.tsx';
import type { BarSource } from './risk/portfolio.ts';
import { ScreenerPanel } from './screener/ScreenerPanel.tsx';
import { ScriptPanel } from './scripts/ScriptPanel.tsx';
import { scriptSpec, type ScriptPane } from './scripts/charted.ts';
import { scriptIdOf, scriptIndicatorId } from './scripts/ids.ts';
import { STARTER } from './scripts/model.ts';
import { useScriptAlerts } from './scripts/useScriptAlerts.ts';
import { useScriptRuns } from './scripts/useScriptRuns.ts';
import { useScripts } from './scripts/useScripts.ts';
import { useScreenerAlerts } from './screener/useScreenerAlerts.ts';
import { useReplay } from './replay/useReplay.ts';
import { badgeOf, controlsOf, streamInterval, type LiveChart } from './live/controls.ts';
import { MarketBrowser } from './live/MarketBrowser.tsx';
import { VENUE_LABELS, liveMarketOf, loadSettings, saveSettings, toggleFavorite, type LiveSettings } from './live/markets.ts';
import { useLiveFeed } from './live/useLiveFeed.ts';
import { MARKET_LIST_TTL_MS, useMarketList } from './live/useMarketList.ts';
import { registerServiceWorker, serviceWorkerAvailable } from './pwa.ts';
import { AlertTracker, NO_PANE_SESSIONS, paneSessions, type FiredAlert, type PaneSessions } from './sessions/compute.ts';
import { STORAGE_KEY as SESSIONS_KEY, allTemplates, readSetup, type SessionSetup } from './sessions/model.ts';
import { SessionsPanel } from './sessions/SessionsPanel.tsx';
import { BottomBar, DOCK_TABS, rangeStart, type DockId, type RangeId } from './shell/BottomBar.tsx';
import { BottomDock } from './shell/BottomDock.tsx';
import { ChartDialogs } from './shell/ChartDialogs.tsx';
import { DataMenu, DataPanel, type DataPanelProps } from './shell/DataMenu.tsx';
import { DrawingRail } from './shell/DrawingRail.tsx';
import { BrandMark } from './shell/icons.tsx';
import { IndicatorDialog } from './shell/IndicatorDialog.tsx';
import { isListed } from './shell/intervalGroups.ts';
import { useIntervals } from './shell/intervals.ts';
import { LayoutMenu } from './shell/LayoutMenu.tsx';
import { ObjectsPanel } from './shell/ObjectsPanel.tsx';
import { QuoteContext, quoteOf, referenceClose, type QuoteSource } from './shell/quotes.ts';
import { QuickOrder } from './shell/QuickOrder.tsx';
import { MODULES, ModulePanel, ModuleRail, type ModuleId } from './shell/RightDock.tsx';
import { SymbolInspector } from './shell/SymbolInspector.tsx';
import { SymbolSearch } from './shell/SymbolSearch.tsx';
import { TabStrip } from './shell/TabStrip.tsx';
import { Toasts, TOAST } from './shell/Toasts.tsx';
import { withToast, withoutToast, type Toast } from './shell/toasts.ts';
import { ModulePage } from './shell/ModulePage.tsx';
import { NewTabPage } from './shell/NewTabPage.tsx';
import { PAGES, pageTitle, type PageId } from './shell/pages.ts';
import { useTabs } from './shell/useTabs.ts';
import { AccountMenu, OmsConnection } from './shell/AccountMenu.tsx';
import { BADGE_DOT, BADGE_TEXT, TopToolbar } from './shell/TopToolbar.tsx';
import { useShortcuts, withoutChart, type ShortcutActions } from './shell/useShortcuts.ts';
import { Watchlist, describe } from './shell/Watchlist.tsx';
import { WatchPanel } from './shell/WatchPanel.tsx';
import { SocialPanel } from './social/SocialPanel.tsx';
import { EMPTY_ACTION, EmptyState as PanelEmpty } from './ui/EmptyState.tsx';
import { MarketplacePanel } from './marketplace/MarketplacePanel.tsx';
import { StrategyTester } from './tester/StrategyTester.tsx';
import { entryTypeAt, executionSymbol, fillMarkers, shownLines, tradesOn, type EntryType, type OrderLine, type Side } from './trade/orders.ts';
import { OrderQuestionDialog } from './trade/OrderQuestionDialog.tsx';
import { TradePanel, type TicketDraft } from './trade/TradePanel.tsx';
import { useOrders } from './trade/useOrders.ts';
import { cn } from './ui/cn.ts';
import { onPhone } from './ui/phone.ts';
import { TooltipProvider } from './ui/primitives.tsx';
import { barEnd, byDuration, spanOf } from './workspace/barSpan.ts';
import { SeriesCatalog } from './workspace/catalog.ts';
import { ChartGrid } from './workspace/ChartGrid.tsx';
import { useLayoutBook, type NamedLayout } from './workspace/layoutBook.ts';
import { useTemplateBook } from './workspace/templateBook.ts';
import { LAYOUTS } from './workspace/layouts.ts';
import { loadWorkspace, saveWorkspace, savedPart } from './workspace/persist.ts';
import { shownBars } from './workspace/shown.ts';
import {
  CHART_TYPES,
  CHART_TYPE_LABELS,
  SYNC_KEYS,
  SYNC_LABELS,
  drawingsForPane,
  emptyPane,
  initialWorkspace,
  layoutOf,
  visiblePanes,
  workspaceReducer,
} from './workspace/state.ts';
import { SyncHub } from './workspace/sync.ts';
import { useChartCommands } from './workspace/useChartCommands.ts';
import { PALETTE } from './ui/palette.ts';

const EMPTY: LoadResult = { series: [], rejected: [] };

const RIGHT_PANEL_KEY = 'qt.shell.right-panel';
const ZONE_KEY = 'qt.shell.time-zone';
/** The named layout that is open. */
const LAYOUT_KEY = 'qt.workspace.layout';
/** The script last open in the editor. */
const SCRIPT_KEY = 'qt.scripts.open';
/** Alerts of scripts that a notice shows in full. */
const SHOWN_RINGS = 4;
/** What scripts said that is kept until the notice is closed. */
const MOST_RUNG = 100;
/** How long the workspace rests before it is written to storage. */
const SAVE_AFTER_MS = 400;

/** Session templates shaded when the bottom bar's switch turns sessions on for the first time. */
const DEFAULT_SHADED = ['london', 'us_regular'];

function readStored(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStored(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Storage unavailable: the choice lasts for this page.
  }
}

function loadRightPanel(): ModuleId | null {
  const raw = readStored(RIGHT_PANEL_KEY);
  if (raw === '') return null;
  return MODULES.find((m) => m.id === raw)?.id ?? 'watchlist';
}

function loadTimeZone(): string {
  const raw = readStored(ZONE_KEY);
  if (raw === null) return 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: raw });
    return raw;
  } catch {
    return 'UTC';
  }
}

const NO_STORED: readonly StoredSeries[] = [];
const noStored = () => NO_STORED;
const neverChanges = () => () => undefined;
const NO_COMPARE: readonly CompareSeries[] = [];
const NO_ALERTS: readonly ChartAlert[] = [];
const NO_ORDERS: readonly OrderLine[] = [];
const NO_BARS: readonly NormalizedBar[] = [];
const NO_DRAWINGS: readonly Drawing[] = [];
const NO_STRINGS: readonly string[] = [];
const NO_SPECS: readonly IndicatorSpec[] = [];

const IMPORT_ACCEPT = EXPORT_FORMATS.flatMap((format) => FILE_SUFFIXES[format]).join(',');

type CoreState = { status: 'loading' } | { status: 'ready'; catalog: readonly IndicatorSpec[] } | { status: 'failed'; error: string };
type LakeState = { status: 'opening' } | ({ status: 'ready'; storedBars: number } & BrowserLake) | { status: 'failed'; error: string };

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** DuckDB-WASM and Arrow load in their own chunk, so the chart shell renders first. */
const openBrowserLake = async (): Promise<BrowserLake> => (await import('./data/browserLake.ts')).openBrowserLake();

const FILL_COLORS = { BUY: PALETTE.up, SELL: PALETTE.down } as const;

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
      lines.push({ price: view.order.price, color: PALETTE.warn, title: `${view.order.side} ${view.order.type} ${view.order.qty}`, dashed: true });
    }
    for (const exit of view.exits) {
      if (exit.state !== 'working') continue;
      lines.push({ price: exit.price, color: exit.role === 'take_profit' ? PALETTE.up : PALETTE.down, title: exit.role === 'take_profit' ? 'TP' : 'SL', dashed: true });
    }
  }
  if (snapshot.account.netQty !== 0) {
    lines.push({ price: snapshot.account.avgPrice, color: PALETTE.mark, title: `Pos ${snapshot.account.netQty}` });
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

/** The saved session setup; storage may be unavailable (private mode, sandboxed frames). */
function loadSessionSetup(): SessionSetup {
  try {
    return readSetup(window.localStorage.getItem(SESSIONS_KEY));
  } catch {
    return readSetup(null);
  }
}

/** Safe file name for a series export, e.g. `ESZ6_cme_1m.csv.gz`. */
function exportName(bar: NormalizedBar, sdkFileName: string): string {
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
  // The charts show the lake's series, or those of the JSON file opened last.
  const [stored, setStored] = useState<LakeSeries | null>(null);
  const storedSeries = useSyncExternalStore(stored?.subscribe ?? neverChanges, stored?.snapshot ?? noStored);
  const [opened, setOpened] = useState<LoadResult>(EMPTY);
  const baseSeries: readonly CatalogSeries[] = opened.series.length > 0 ? opened.series : storedSeries;
  const [fileName, setFileName] = useState<string | null>(null);
  const [core, setCore] = useState<CoreState>({ status: 'loading' });
  const [workspace, dispatch] = useReducer(workspaceReducer, undefined, loadWorkspace);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [rightPanel, setRightPanelState] = useState<ModuleId | null>(loadRightPanel);
  const showPanel = useCallback((id: ModuleId | null) => {
    setRightPanelState(id);
    try {
      window.localStorage.setItem(RIGHT_PANEL_KEY, id ?? '');
    } catch {
      // Storage unavailable: the panel choice lasts for this page.
    }
  }, []);
  const [dock, setDock] = useState<DockId | null>(null);
  /** What symbol search starts with while it is open. */
  const [symbolSearch, setSymbolSearch] = useState<string | null>(null);
  const [indicatorsOpen, setIndicatorsOpen] = useState(false);
  const [browsing, setBrowsing] = useState(false);
  const [timeZone, setTimeZone] = useState<string>(loadTimeZone);
  const [ticketDraft, setTicketDraft] = useState<TicketDraft | null>(null);
  const lastShaded = useRef<string[]>([]);
  const hub = useMemo(() => new SyncHub(), []);
  const replay = useReplay();
  /** Marks of a backtest or an alert, for the pane and the series they were worked out on. */
  const [testerMarkers, setTesterMarkers] = useState<{ paneId: string | null; key: string | null; markers: ChartMarker[] }>({ paneId: null, key: null, markers: [] });
  /** The series each pane shows, by pane id. */
  const seriesOfPane = useRef(new Map<string, string>());
  const onTesterTrades = useCallback((paneId: string | null, markers: ChartMarker[], key?: string) => setTesterMarkers({ paneId, key: key ?? seriesOfPane.current.get(paneId ?? '') ?? null, markers }), []);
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
  const [messages, setMessages] = useState<readonly Toast[]>([]);
  /** What alerts of scripts said, oldest first, until the user has read it. */
  const [rung, setRung] = useState<readonly string[]>([]);
  const notice = useCallback((text: string) => setMessages((list) => withToast(list, { text, panel: null, key: crypto.randomUUID(), stays: false })), []);
  /** The message of an alert: a click opens its panel. */
  const alerted = useCallback((text: string, panel: ModuleId, key: string) => {
    const toast: Toast = { text, panel, key, stays: notices().keepAlerts };
    setMessages((list) => withToast(list, toast));
  }, []);
  const priceAlerts = usePriceAlerts();
  const intervals = useIntervals();
  const hover = useMemo(createHoverStore, []);
  // The one OMS sign-in every server-backed panel shares (the top bar's OMS menu).
  const omsSession = useOmsSession();
  const orders = useOrders(omsSession, notice, fillChime);
  useEffect(() => void loadFillSound(), []);
  const [omsMenuOpen, setOmsMenuOpen] = useState(false);
  const alertTracker = useRef(new AlertTracker());
  // Phones have a layout of their own around the same charts and panels.
  const mobile = useMobile();
  const phone = usePhone();
  const toolBar = useToolBar();
  const openOmsMenu = useCallback(() => (mobile ? phone.open('account') : setOmsMenuOpen(true)), [mobile, phone.open]);
  const trackedSetup = useRef(sessionSetup);
  const [liveSettings, setLiveSettings] = useState<LiveSettings>(loadSettings);
  useEffect(() => saveSettings(liveSettings), [liveSettings]);

  // What is on screen comes back after a reload.
  const latestWorkspace = useRef(workspace);
  latestWorkspace.current = workspace;
  useEffect(() => {
    const timer = window.setTimeout(() => saveWorkspace(workspace), SAVE_AFTER_MS);
    return () => window.clearTimeout(timer);
  }, [workspace.panes, workspace.layoutId, workspace.active, workspace.sync, workspace.cols, workspace.rows, workspace.settings, workspace.drawingPrefs]);
  useEffect(() => {
    const flush = () => saveWorkspace(latestWorkspace.current);
    window.addEventListener('pagehide', flush);
    return () => window.removeEventListener('pagehide', flush);
  }, []);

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
      .then(() => live && setCore({ status: 'ready', catalog: [...indicatorCatalog(), VISIBLE_PROFILE] }))
      .catch((error: unknown) => live && setCore({ status: 'failed', error: String(error) }));
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    let live = true;
    (async () => {
      const browserLake = await openBrowserLake();
      const series = lakeSeriesOf(browserLake.lake);
      await series.refresh();
      if (!live) return;
      setStored(series);
      setLakeState({ status: 'ready', ...browserLake, storedBars: series.snapshot().reduce((sum, s) => sum + s.summary.bars, 0) });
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
  const onScreenerEvent = useCallback((event: LocalAlertEvent) => alerted(eventText(event), 'screener', `screener:${event.seq}`), [alerted]);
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

  // Tabs: symbols, shown on the chart, and pages that take its place. A module is on screen once, as a page or in the side panel.
  const tabs = useTabs(shownPanes[workspace.active]?.instrument ?? null);
  // A phone has neither tabs nor side panels: everything is a page over the chart.
  const page = mobile ? null : tabs.page;
  const toChart = mobile ? phone.toChart : tabs.toChart;
  const openPage = useCallback(
    (id: PageId) => {
      if (mobile) return phone.open(id);
      tabs.openPage(id);
      if (rightPanel === id) showPanel(null);
    },
    [mobile, phone.open, tabs.openPage, rightPanel, showPanel],
  );
  const setRightPanel = useCallback(
    (id: ModuleId | null) => {
      if (mobile) return id === null ? phone.back() : phone.open(phonePageOf(id));
      if (id === 'heatmap') return openPage(id);
      if (id !== null && id === page) return;
      showPanel(id);
      // The new tab page has no side panel.
      if (id !== null && page === 'home') toChart();
    },
    [mobile, phone.open, phone.back, openPage, showPanel, page, toChart],
  );
  const openDock = useCallback(
    (id: DockId | null) => {
      if (!mobile) return setDock(id);
      // Only a replay belongs under the chart there.
      if (id !== null && id !== 'replay') return phone.open(id);
      phone.toChart();
      setDock(id);
    },
    [mobile, phone.open, phone.toChart],
  );
  /** Whether a panel is on screen. A phone shows the watchlist without the details that lie under it here. */
  const showing = (id: ModuleId) => (mobile ? phone.page === (id === 'watchlist' ? 'details' : id) : rightPanel === id || page === id);
  // What the live controls describe: the active chart's market in the timeframe the feed streams for it.
  const activeLiveChart: LiveChart | null =
    activeLiveMarket === null ? null : { ...activeLiveMarket, timeframe: shownPanes[workspace.active]?.timeframe ?? liveSettings.timeframe };
  // The active live market keeps a rolling tape (trades, best bid/ask); its depth streams while the order flow panel is open.
  const tapeMarket = liveSettings.enabled && activeLiveMarket !== null ? `${activeLiveMarket.symbol}@${activeLiveMarket.venue}` : null;
  const showBook = tapeMarket !== null && (showing('orderflow') || showing('book'));
  // Only the order flow panel's footprint looks back at saved books.
  const recordBook = tapeMarket !== null && showing('orderflow');
  // Markets with an active alert stream too, on screen or not, in the interval it reads.
  const alertSeries = useMemo(() => [...new Set(priceAlerts.alerts.filter((a) => a.active).map((a) => `${a.instrument} ${barsFor(a) ?? ''}`))].sort().join('\n'), [priceAlerts.alerts]);
  const liveWants = useMemo((): LiveWant[] => {
    if (!liveSettings.enabled) return [];
    const byMarket = new Map<string, { venue: LiveVenue; symbol: string; timeframes: Set<string>; book: boolean }>();
    for (const pane of shownPanes) {
      const m = liveMarketOf(pane.instrument);
      if (m === null) continue;
      const tf = streamInterval(m.venue, pane.timeframe ?? liveSettings.timeframe);
      if (tf === null) continue;
      const id = `${m.symbol}@${m.venue}`;
      const entry = byMarket.get(id) ?? { venue: m.venue, symbol: m.symbol, timeframes: new Set<string>(), book: false };
      entry.timeframes.add(tf);
      if (showBook && id === tapeMarket) entry.book = true;
      byMarket.set(id, entry);
    }
    for (const line of alertSeries === '' ? [] : alertSeries.split('\n')) {
      const [id = '', timeframe = ''] = line.split(' ');
      const m = liveMarketOf(id);
      if (m === null) continue;
      const tf = timeframe === '' ? null : streamInterval(m.venue, timeframe);
      const entry = byMarket.get(id);
      if (entry !== undefined) {
        if (tf !== null) entry.timeframes.add(tf);
      } else byMarket.set(id, { ...m, timeframes: new Set([tf ?? '1m']), book: false });
    }
    return [...byMarket.values()].map((e) => ({ venue: e.venue, symbol: e.symbol, timeframes: [...e.timeframes].sort(), book: e.book }));
  }, [liveSettings.enabled, liveSettings.timeframe, shownPanes, tapeMarket, showBook, alertSeries]);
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
    () => (feed.series.length === 0 ? baseSeries : [...baseSeries.filter((s) => !liveKeys.has(s.key)), ...feed.series]),
    [baseSeries, feed.series, liveKeys],
  );
  const pendingLive = useMemo(() => liveWants.map((w) => `${w.symbol}@${w.venue}`), [liveWants]);
  const seriesCatalog = useMemo(() => new SeriesCatalog(allSeries), [allSeries]);
  useEffect(() => dispatch({ type: 'data', available: seriesCatalog.available, keep: pendingLive }), [seriesCatalog, pendingLive]);
  // Daily bars for the risk cockpit and seasonals (native 1d, or resampled from a finer series).
  const dailySource = useMemo<BarSource>(() => {
    const instruments = seriesCatalog.instruments;
    return {
      instruments,
      daily: (instrument) => seriesCatalog.resolve(instrument, '1d')?.bars ?? null,
      last: (instrument) => {
        const summary = seriesCatalog.summary(instrument, '1d');
        return summary === null ? null : { close: summary.lastClose, assetClass: summary.assetClass };
      },
      loading: (instrument) => {
        const source = seriesCatalog.stored(instrument, '1d');
        return source !== null && source.bars === null && source.error === null;
      },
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

  // The lake series on screen: only their bars are read. The live feed reads the ones it streams.
  const [riskInstruments, setRiskInstruments] = useState<readonly string[]>(NO_STRINGS);
  const wantedSeries = useMemo(() => {
    const streamed = new Set(liveWants.flatMap((w) => w.timeframes.map((tf) => `${w.symbol}@${w.venue} ${tf}`)));
    const keys = new Set<string>();
    const want = (instrument: string | null, timeframe: string | null) => {
      const source = seriesCatalog.stored(instrument, timeframe);
      if (source !== null && (source.bars !== null || !streamed.has(source.key))) keys.add(source.key);
    };
    for (const pane of panes) {
      want(pane.instrument, pane.timeframe);
      for (const other of pane.compare) want(other, pane.timeframe !== null && seriesCatalog.has(other, pane.timeframe) ? pane.timeframe : null);
    }
    for (const line of alertSeries === '' ? [] : alertSeries.split('\n')) {
      const [instrument = '', timeframe = ''] = line.split(' ');
      if (timeframe !== '') want(instrument, timeframe);
    }
    if (showing('watchlist') || showing('seasonals')) want(activePane?.instrument ?? null, '1d');
    if (showing('risk')) for (const instrument of riskInstruments) want(instrument, '1d');
    return [...keys].sort();
  }, [seriesCatalog, panes, activePane?.instrument, liveWants, alertSeries, rightPanel, page, riskInstruments, mobile, phone.page]);
  const wantedKey = JSON.stringify(wantedSeries);
  useEffect(() => stored?.want(JSON.parse(wantedKey) as string[]), [stored, wantedKey]);
  const activeStored = seriesCatalog.stored(activePane?.instrument ?? null, activePane?.timeframe ?? null);
  const readError = useMemo(() => {
    const failed = storedSeries.find((s) => s.error !== null);
    return failed === undefined ? null : `Could not read ${failed.key}: ${failed.error}`;
  }, [storedSeries]);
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

  seriesOfPane.current = new Map(panes.flatMap((p, i) => (resolved[i] == null ? [] : [[p.id, resolved[i].key] as const])));

  // A replay ends when its pane switches to other data.
  const replayPane = replay.session === null ? -1 : panes.findIndex((p) => p.id === replay.session?.paneId);
  const replayKey = replayPane < 0 ? null : (resolved[replayPane]?.key ?? null);
  useEffect(() => {
    if (replay.session !== null && replayKey !== replay.session.key) replay.stop();
  }, [replay, replayKey]);
  const replayView = useMemo(
    () =>
      replay.snapshot === null ? null : { bars: replay.snapshot.bars, markers: replayMarkers(replay.snapshot), priceLines: replayPriceLines(replay.snapshot) },
    [replay.snapshot],
  );

  // Each pane's bars (the replayed ones while it replays) and their identity.
  const paneBars = useMemo(
    () => panes.map((_, i) => (i === replayPane && replayView !== null ? replayView.bars : (resolved[i]?.bars ?? null))),
    [panes, resolved, replayPane, replayView],
  );
  const paneKeys = useMemo(
    () => panes.map((_, i) => (i === replayPane && replayView !== null ? `${resolved[i]?.key ?? ''} replay` : (resolved[i]?.key ?? null))),
    [panes, resolved, replayPane, replayView],
  );
  // What the panes draw: those bars, or what a price-driven chart type builds from them.
  const shown = useMemo(
    () =>
      panes.map((pane, i) => {
        const [bars, key] = [paneBars[i] ?? null, paneKeys[i] ?? null];
        return bars === null || key === null ? null : shownBars(pane, bars, key);
      }),
    [panes, paneBars, paneKeys],
  );
  const catalogIndicators = useMemo(
    () =>
      panes.map((pane, i) => {
        const bars = shown[i]?.bars;
        const known = pane.indicators.filter((x) => scriptIdOf(x.id) === null);
        return indicatorSpecs === null || bars === undefined ? NO_PANE_INDICATORS : computePaneIndicators(indicatorSpecs, bars, known);
      }),
    [panes, shown, indicatorSpecs],
  );
  const offline = useOfflineWorkspace({ drawings: workspace.drawings, dispatch, oms: omsSession.connection, me: omsSession.me });
  const scripts = useScripts(offline.workspace, offline.loaded && core.status === 'ready');
  const scriptPanes = useMemo(
    () =>
      panes.map((pane, i): ScriptPane | null => {
        const drawn = shown[i];
        return drawn == null ? null : { id: pane.id, instances: pane.indicators, key: drawn.key, bars: drawn.bars, replayed: i === replayPane && replayView !== null };
      }),
    [panes, shown, replayPane, replayView],
  );
  const paneIndicators = useScriptRuns(scriptPanes, catalogIndicators, scripts, core.status === 'ready');
  useScriptAlerts(scriptPanes, paneIndicators, (texts) => setRung((before) => [...before, ...texts].slice(-MOST_RUNG)));
  const scriptSpecs = useMemo(() => (core.status === 'ready' ? scripts.list.map(scriptSpec) : NO_SPECS), [scripts.list, core.status]);
  const [openScriptId, setOpenScriptId] = useState<string | null>(() => readStored(SCRIPT_KEY));
  useEffect(() => writeStored(SCRIPT_KEY, openScriptId ?? ''), [openScriptId]);
  const showScript = useCallback(
    (id: string | null) => {
      setOpenScriptId(id);
      setRightPanel('scripts');
    },
    [setRightPanel],
  );
  const activeIndicators = paneIndicators[workspace.active] ?? NO_PANE_INDICATORS;
  const indicatorLists = useMemo(() => paneIndicators.map((p) => p.indicators), [paneIndicators]);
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
      if (newest !== undefined) alerted(newest.text, 'sessions', `${newest.pane}:${newest.key}`);
    }
  }, [panes, paneKeys, sessionsByPane, sessionSetup, alerted]);
  const passing = messages.find((m) => !m.stays)?.key;
  useEffect(() => {
    if (passing === undefined) return;
    const timer = window.setTimeout(() => setMessages((list) => withoutToast(list, passing)), 6000);
    return () => window.clearTimeout(timer);
  }, [passing]);

  const loadTrades = useCallback(
    async (bars: readonly NormalizedBar[], start: number): Promise<ReadonlyMap<number, readonly RecordedTrade[]>> => {
      const first = bars[start];
      const last = bars[bars.length - 1];
      if (lakeState.status !== 'ready' || first === undefined || last === undefined) return new Map();
      const ticks = await lakeState.lake.fetch('NormalizedTick', {
        symbols: [first.symbol],
        venues: [first.venue],
        startMs: first.ts_open,
        endMs: barEnd(last.ts_open, last.timeframe),
      });
      const trades = ticks.map((t) => ({ time: Number(t.ts_ns / 1_000_000n), price: t.price, size: t.size }));
      return tradesByBar(bars, trades);
    },
    [lakeState],
  );

  const timeframesOf = useCallback((instrument: string) => seriesCatalog.timeframes(instrument), [seriesCatalog]);
  const collab = useCollab({ oms: omsSession.connection, me: omsSession.me, hub, drawings: workspace.drawings, panes, dispatch, timeframes: timeframesOf });
  const { roomFor, canEdit } = collab;
  const screenerAlerts = useScreenerAlerts(openedLake?.engine ?? null, core.status === 'ready', onScreenerEvent, offline.loaded ? (offline.workspace?.alerts ?? null) : null);

  const createDrawing = useCallback(
    (paneIndex: number, drawing: NewDrawing) => {
      const pane = workspace.panes[paneIndex];
      if (pane === undefined || pane.instrument === null) return;
      const room = roomFor(pane.id);
      dispatch({
        type: 'draw',
        drawing: { ...lookFor(drawing.kind), ...drawing, id: crypto.randomUUID(), paneId: pane.id, instrument: pane.instrument, ...(room === undefined ? {} : { room }) },
      });
    },
    [workspace.panes, roomFor],
  );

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
    for (const spec of scriptSpecs) {
      list.push({ id: `indicator/${spec.id}`, group: 'Indicator', title: spec.name, keywords: 'my script own custom', hint: 'mine', run: () => dispatch({ type: 'add-indicator', pane, id: spec.id }) });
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
    for (const m of MODULES) {
      list.push({ id: `panel/${m.id}`, group: 'Panel', title: m.label, keywords: 'open show side', run: () => setRightPanel(m.id) });
    }
    for (const t of DOCK_TABS) {
      list.push({ id: `panel/${t.id}`, group: 'Panel', title: t.label, keywords: 'open show bottom dock', run: () => openDock(t.id) });
    }
    list.push({ id: 'panel/replay', group: 'Panel', title: 'Bar replay', keywords: 'open show bottom dock', run: () => openDock('replay') });
    for (const t of CHART_TYPES) {
      list.push({ id: `chart-type/${t}`, group: 'Chart type', title: CHART_TYPE_LABELS[t], keywords: 'style candles bars line area', run: () => dispatch({ type: 'chart-type', pane, chartType: t }) });
    }
    for (const t of ['zoom', 'ruler'] as const) {
      list.push({ id: `draw/${t}`, group: 'Draw', title: TOOL_LABELS[t], keywords: 'tool measure', run: () => dispatch({ type: 'tool', tool: t }) });
    }
    list.push({
      id: 'indicator/clear',
      group: 'Indicator',
      title: 'Remove all indicators from this chart',
      run: () => dispatch({ type: 'indicators', pane, ids: [] }),
    });
    const pages = PAGES.map((id): Command => ({ id: `page/${id}`, group: 'Page', title: id === 'home' ? pageTitle(id) : `${pageTitle(id)} in a tab`, keywords: 'open full tab', run: () => openPage(id) }));
    // Whatever else a command does, it does to the chart.
    return [
      ...list.map((c) =>
        c.group === 'Panel' && !c.keywords?.includes('dock')
          ? c
          : {
              ...c,
              run: () => {
                toChart();
                c.run();
              },
            },
      ),
      ...pages,
    ];
  }, [workspace.active, workspace.layoutId, workspace.sync, activePane, seriesCatalog, indicatorSpecs, scriptSpecs, sessionSetup, setRightPanel, openPage, openDock, toChart]);

  const priceOf = useCallback(
    (symbol: string) => {
      const instrument = seriesCatalog.instruments.find((i) => i.split('@')[0] === symbol);
      return instrument === undefined ? null : (seriesCatalog.summary(instrument, null)?.lastClose ?? null);
    },
    [seriesCatalog],
  );

  const indicatorError = activeIndicators.errors[0] ?? (core.status === 'failed' ? core.error : null);

  /** Runs a lake write (waiting for the lake to open), makes it durable, and reads the list of series again. */
  async function writeLake(write: (lake: DataLake) => Promise<string>): Promise<boolean> {
    setLakeError(null);
    try {
      const browserLake = await openBrowserLake();
      const note = await write(browserLake.lake);
      if (browserLake.persistent) await browserLake.lake.checkpoint();
      const series = lakeSeriesOf(browserLake.lake);
      await series.refresh();
      setStored(series);
      const storedBars = await browserLake.lake.count('NormalizedBar');
      setLakeState({ status: 'ready', ...browserLake, storedBars });
      setActivity(note);
      return true;
    } catch (error) {
      setLakeError(message(error));
      return false;
    }
  }

  async function onFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (file === undefined) return;
    const loaded = loadBars(await file.text());
    setFileName(loaded.series.length > 0 ? file.name : null);
    setOpened(loaded);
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
    const imported = await writeLake(async (lake) => `Imported ${await lake.importFile('NormalizedBar', bytes, { fileName: file.name })} bars from ${file.name}`);
    if (!imported) return;
    setFileName(file.name);
    setOpened(EMPTY);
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
      const name = exportName(bar, file.fileName);
      downloadFile(file.bytes, name, file.mimeType);
      setActivity(`Exported ${file.rows} bars to ${name}`);
    } catch (error) {
      setLakeError(message(error));
    }
  }

  // ---- Shell: live switch, quotes, tabs, timeframes, compare, ranges ----
  const liveControls = controlsOf(liveSettings, activeLiveChart);
  const liveVenueStatus = liveControls.streaming ? feed.status[liveControls.venue] : undefined;
  const bookConnected = feed.online && activeLiveMarket !== null && feed.status[activeLiveMarket.venue]?.state === 'live';
  const badge = badgeOf(liveSettings.enabled, feed.online, liveControls.streaming, liveVenueStatus);
  const liveDetail =
    feed.error ??
    liveVenueStatus?.lastError ??
    (badge === 'idle'
      ? 'Pick a Binance spot pair or a Hyperliquid perp to stream it'
      : liveVenueStatus !== undefined
        ? `${VENUE_LABELS[liveControls.venue]}: ${liveVenueStatus.connections} connection(s), ${liveVenueStatus.streams} streams, ${liveVenueStatus.reconnects} reconnects`
        : '');
  const liveLatency = liveControls.streaming && badge === 'live' ? (liveVenueStatus?.latencyMs ?? null) : null;
  const toggleLive = () => {
    if (liveSettings.enabled) {
      setLiveSettings({ ...liveSettings, enabled: false });
      return;
    }
    // Switching on streams what the active chart shows when it is a live market.
    const { venue, symbol, timeframe } = liveControls;
    setLiveSettings({ ...liveSettings, enabled: true, venue, symbol, timeframe: supportsInterval(venue, timeframe) ? timeframe : liveSettings.timeframe });
    dispatch({ type: 'series', pane: workspace.active, instrument: `${symbol}@${venue}`, timeframe });
  };

  // Venue market lists (24 h price and change for the watchlist and tabs): only while Live is on.
  const binanceList = useMarketList('binance', liveSettings.enabled);
  const hyperliquidList = useMarketList('hyperliquid', liveSettings.enabled);
  const refreshBinance = binanceList.refresh;
  const refreshHyperliquid = hyperliquidList.refresh;
  useEffect(() => {
    if (!liveSettings.enabled) return undefined;
    const timer = window.setInterval(() => {
      refreshBinance();
      refreshHyperliquid();
    }, MARKET_LIST_TTL_MS);
    return () => window.clearInterval(timer);
  }, [liveSettings.enabled, refreshBinance, refreshHyperliquid]);
  const marketIndex = useMemo(() => {
    const m = new Map<string, LiveMarketInfo>();
    for (const info of [...(binanceList.markets ?? []), ...(hyperliquidList.markets ?? [])]) m.set(`${info.symbol}@${info.venue}`, info);
    return m;
  }, [binanceList.markets, hyperliquidList.markets]);
  const liveKeyByInstrument = useMemo(() => {
    const m = new Map<string, string>();
    for (const s of feed.series) {
      const instrument = s.key.slice(0, s.key.lastIndexOf(' '));
      if (!m.has(instrument)) m.set(instrument, s.key);
    }
    return m;
  }, [feed.series]);
  const quoteSource = useMemo<QuoteSource>(
    () => ({
      tap: feed.tap,
      liveKeyOf: (i) => liveKeyByInstrument.get(i) ?? null,
      // A streamed series stands in while a finer one is only in the lake.
      barsOf: (i) => seriesCatalog.resolve(i, null)?.bars ?? feed.series.find((s) => s.key === liveKeyByInstrument.get(i))?.bars ?? null,
      summaryOf: (i) => seriesCatalog.summary(i, null),
      marketOf: (i) => marketIndex.get(i) ?? null,
      listedAt: (venue) => (venue === 'binance' ? binanceList.fetchedMs : venue === 'hyperliquid' ? hyperliquidList.fetchedMs : null),
    }),
    [feed.tap, feed.series, liveKeyByInstrument, seriesCatalog, marketIndex, binanceList.fetchedMs, hyperliquidList.fetchedMs],
  );

  const activeInstrument = activePane?.instrument ?? null;
  /** Charts `instrument` in the active pane; a live market without lake bars (or `live`) switches Live on. */
  const showInstrument = useCallback(
    (instrument: string, live = false) => {
      toChart(instrument);
      const market = liveMarketOf(instrument);
      if (market !== null && (live || !seriesCatalog.instruments.includes(instrument))) {
        const wanted = activePane?.timeframe ?? liveSettings.timeframe;
        const tf = streamInterval(market.venue, wanted) !== null ? wanted : supportsInterval(market.venue, liveSettings.timeframe) ? liveSettings.timeframe : '1m';
        setLiveSettings((s) => ({ ...s, venue: market.venue, symbol: market.symbol, timeframe: supportsInterval(market.venue, tf) ? tf : s.timeframe, enabled: true }));
        dispatch({ type: 'series', pane: workspace.active, instrument, timeframe: tf });
        return;
      }
      // Saved bars may not go down to the interval on screen: the nearest one beats an empty chart.
      const wanted = activePane?.timeframe ?? null;
      const streamed = liveSettings.enabled && market !== null && wanted !== null && streamInterval(market.venue, wanted) !== null;
      const timeframe = wanted === null || streamed ? wanted : seriesCatalog.nearest(instrument, wanted);
      dispatch({ type: 'series', pane: workspace.active, instrument, ...(timeframe !== null && timeframe !== wanted && { timeframe }) });
    },
    [seriesCatalog, activePane?.timeframe, liveSettings.timeframe, liveSettings.enabled, workspace.active, toChart],
  );
  useEffect(() => writeStored(ZONE_KEY, timeZone), [timeZone]);

  /** The streaming series a pane's bars come from: its own, or the one its interval is built from. */
  const streamOf = (bars: { key: string; resampledFrom: string | null }): string | null => {
    const key = bars.resampledFrom === null ? bars.key : `${bars.key.slice(0, bars.key.lastIndexOf(' '))} ${bars.resampledFrom}`;
    return liveSettings.enabled && liveKeys.has(key) ? key : null;
  };
  const activeLiveKey = activeLiveMarket !== null && active !== undefined ? streamOf(active) : null;
  /** The intervals the active chart has bars for, and those its market streams. */
  const offeredIntervals = useMemo(() => {
    const loaded = activeInstrument === null ? [] : seriesCatalog.timeframes(activeInstrument);
    const streamed = activeLiveMarket === null ? [] : liveIntervals(activeLiveMarket.venue);
    const shownNow = activePane?.timeframe ?? null;
    const own = intervals.custom.filter((tf) => (activeInstrument !== null && seriesCatalog.has(activeInstrument, tf)) || (activeLiveMarket !== null && streamInterval(activeLiveMarket.venue, tf) !== null));
    return [...new Set([...loaded, ...streamed, ...own, ...(shownNow === null ? [] : [shownNow])])].sort(byDuration);
  }, [activeInstrument, activePane?.timeframe, activeLiveMarket?.venue, seriesCatalog, intervals.custom]);
  const intervalAvailable = (tf: string) =>
    (activeInstrument !== null && seriesCatalog.has(activeInstrument, tf)) || (liveSettings.enabled && activeLiveMarket !== null && streamInterval(activeLiveMarket.venue, tf) !== null);
  /** Whether a chart in this interval would move with the market now. */
  const intervalLive = (tf: string) =>
    liveSettings.enabled && feed.online && activeLiveMarket !== null && feed.status[activeLiveMarket.venue]?.state !== 'offline' && streamInterval(activeLiveMarket.venue, tf) !== null;
  const onTimeframe = (tf: string) => {
    dispatch({ type: 'series', pane: workspace.active, timeframe: tf });
    if (activeLiveMarket !== null && supportsInterval(activeLiveMarket.venue, tf)) setLiveSettings((s) => ({ ...s, timeframe: tf }));
  };

  // Compared instruments per pane, aligned on the pane's own timeframe when they have it.
  const paneCompare = useMemo(
    () =>
      panes.map((pane, i): readonly CompareSeries[] => {
        if (pane.compare.length === 0) return NO_COMPARE;
        const tf = resolved[i]?.bars[0]?.timeframe ?? null;
        return pane.compare.flatMap((instrument) => {
          const bars = seriesCatalog.resolve(instrument, tf !== null && seriesCatalog.has(instrument, tf) ? tf : null)?.bars;
          return bars === undefined ? [] : [{ instrument, bars }];
        });
      }),
    [panes, resolved, seriesCatalog],
  );

  const [rangeTarget, setRangeTarget] = useState<{ paneId: string; request: RangeRequest } | null>(null);
  /** Brings a trade into view, if its chart still shows the series it was made on. */
  const showSpan = (paneId: string, key: string, from: number, to: number) => {
    if (mobile) toChart();
    if (seriesOfPane.current.get(paneId) === key) charts.show(paneId, from, to);
    else notice(`Open ${key} on that chart again to see the trade`);
  };

  const onRange = (id: RangeId) => {
    const newest = active?.bars.at(-1)?.ts_open;
    if (newest === undefined || activePane === undefined) return;
    setRangeTarget((r) => ({ paneId: activePane.id, request: { seq: (r?.request.seq ?? 0) + 1, fromMs: rangeStart(id, newest), toMs: null } }));
  };

  const sessionsOn = sessionSetup.shaded.length > 0;
  const toggleSessions = () =>
    setSessionSetup((s) => {
      if (s.shaded.length > 0) {
        lastShaded.current = s.shaded;
        return { ...s, shaded: [] };
      }
      const ids = new Set(allTemplates(s).map((t) => t.id));
      const back = lastShaded.current.filter((id) => ids.has(id));
      return { ...s, shaded: back.length > 0 ? back : DEFAULT_SHADED.filter((id) => ids.has(id)) };
    });

  const bestOf = useCallback((instrument: string | null) => (feed.tape !== null && instrument !== null && feed.tape.market === instrument ? feed.tape.best : null), [feed.tape]);
  const openTicket = useCallback(
    (side: Side, price: number | null, type: EntryType = 'MARKET') => {
      setTicketDraft((d) => ({ seq: (d?.seq ?? 0) + 1, side, price, type }));
      openDock('trade');
    },
    [openDock],
  );
  const marketPrice = active?.bars.at(-1)?.close ?? null;
  const openWaitingTicket = (side: Side, price: number) => openTicket(side, price, entryTypeAt(side, price, marketPrice));
  const templateBook = useTemplateBook(offline.workspace, offline.loaded);
  const charts = useChartCommands({ workspace, dispatch, shown, indicators: indicatorLists, timeZone, templates: templateBook.templates, alerts: priceAlerts, canEdit, createDrawing, openTicket: openWaitingTicket, openPanel: setRightPanel, openScript: showScript, notice });
  const { dialog, setDialog, menu } = charts;

  // Named layouts.
  const layoutBook = useLayoutBook(offline.workspace, offline.loaded);
  const [layoutName, setLayoutName] = useState<string | null>(() => readStored(LAYOUT_KEY));
  useEffect(() => writeStored(LAYOUT_KEY, layoutName ?? ''), [layoutName]);
  const openLayout = layoutBook.layouts.find((l) => l.id === layoutName) ?? null;
  const saveLayoutAs = (name: string) => {
    setLayoutName(layoutBook.save(name, savedPart(workspace)));
    notice(`Saved layout ${name}`);
  };
  const saveLayout = () => (openLayout === null ? setDialog({ kind: 'layout-name' }) : saveLayoutAs(openLayout.name));
  /** One chart of the symbol on screen, saved as `name`. Charts that had no name are kept under one, not dropped. */
  const newLayout = (name: string) => {
    if (openLayout === null && (workspace.panes.length > 1 || workspace.panes.some((p) => p.indicators.length > 0))) layoutBook.save('Unnamed charts', savedPart(workspace));
    const blank = initialWorkspace();
    const saved = savedPart({ ...blank, settings: workspace.settings, panes: [{ ...emptyPane(0), instrument: activeInstrument, timeframe: activePane?.timeframe ?? null }] });
    setLayoutName(layoutBook.save(name, saved));
    dispatch({ type: 'restore', saved });
    charts.setMaximized(false);
    toChart();
  };
  const showLayout = (named: NamedLayout) => {
    toChart();
    dispatch({ type: 'restore', saved: named.saved });
    setLayoutName(named.id);
    charts.setMaximized(false);
  };

  const shortcuts: ShortcutActions = {
    ...charts.keys,
    escape: () => {
      replay.setPicking(false);
      charts.keys.escape();
    },
    replay: (move) => {
      if (replay.session === null) return false;
      if (move === 'play') replay.togglePlay();
      else if (move === 'forward') replay.stepForward();
      else replay.stepBack();
      return true;
    },
    palette: () => setPaletteOpen((open) => !open),
    search: (text) => setSymbolSearch(text),
    indicators: () => core.status === 'ready' && setIndicatorsOpen(true),
    watchlist: () => setRightPanel(rightPanel === 'watchlist' ? null : 'watchlist'),
    saveLayout,
    fullScreen: () => void (document.fullscreenElement === null ? document.documentElement.requestFullscreen() : document.exitFullscreen()).catch(() => notice('This browser did not allow full screen')),
  };
  useShortcuts(page === null ? shortcuts : withoutChart(shortcuts));

  // A phone's back button closes what lies on top, from the last of these to the first.
  const over: (() => void)[] = [];
  if (mobile) {
    if (workspace.tool !== null && phone.page === null) over.push(() => dispatch({ type: 'tool', tool: null }));
    for (let i = 0; i < phone.depth; i += 1) over.push(phone.back);
    if (phone.sheet !== null) over.push(() => phone.setSheet(null));
    if (symbolSearch !== null) over.push(() => setSymbolSearch(null));
    if (indicatorsOpen) over.push(() => setIndicatorsOpen(false));
    if (browsing) over.push(() => setBrowsing(false));
    if (dialog !== null) over.push(() => setDialog(null));
    if (menu !== null) over.push(() => charts.setMenu(null));
    if (paletteOpen) over.push(() => setPaletteOpen(false));
  }
  useBackButton(over.length, () => over.at(-1)?.());

  // Price alerts, watched while the page is open.
  const alertWorld = useMemo<AlertWorld>(
    () => ({
      barsOf: (instrument, timeframe) => seriesCatalog.resolve(instrument, timeframe)?.bars ?? null,
      drawings: workspace.drawings,
      drawingsLoaded: offline.loaded,
      scripts: scripts.byId,
      coreReady,
    }),
    [seriesCatalog, workspace.drawings, offline.loaded, scripts.byId, coreReady],
  );
  useAlertWatch(priceAlerts, quoteSource, alertWorld, (alert, text) => alerted(text, 'alerts', `${alert.id}:${alert.fires}`));
  const alertLines = useMemo(
    () =>
      panes.map((pane): readonly ChartAlert[] => {
        const own = priceAlerts.alerts.filter((a) => a.active && a.instrument === pane.instrument);
        if (own.length === 0) return NO_ALERTS;
        const drawing = (id: string) => workspace.drawings.find((d) => d.id === id) ?? null;
        const followed = own.flatMap((a) => {
          const timeframe = barsFor(a);
          const bars = timeframe === null ? null : (seriesCatalog.resolve(a.instrument, timeframe)?.bars ?? null);
          return bars === null ? [] : drawnLines(a, bars, { drawing, outputs: () => null }).map((line) => ({ ...line, follows: true }));
        });
        return [...own.flatMap(levelsOf), ...followed];
      }),
    [panes, priceAlerts.alerts, workspace.drawings, seriesCatalog],
  );
  /** What an alert on `instrument` can compare: the active chart's indicators, and the drawings on that market. */
  const alertOptions = (instrument: string): AlertOptions => {
    const own = instrument === activeInstrument;
    const timeframe = own ? (active?.bars[0]?.timeframe ?? activePane?.timeframe ?? null) : null;
    const market = liveMarketOf(instrument);
    const offered = own ? offeredIntervals : [...new Set([...seriesCatalog.timeframes(instrument), ...(market === null ? [] : liveIntervals(market.venue))])].sort(byDuration);
    const drawings = workspace.drawings.filter((d) => d.instrument === instrument && d.hidden !== true);
    return {
      indicators: indicatorOptions(activeIndicators.indicators),
      ...drawingOptions(drawings, own && activePane?.scale.mode === 'log', own ? (active?.bars ?? null) : null, charts.formatPrice),
      timeframe,
      intervals: offered,
      otherBars: own && activePane !== undefined && (activePane.chartType === 'heikin_ashi' || isPriceDriven(activePane.chartType)),
    };
  };
  const { orders: showOrders, positions: showPositions, fills: showFills, fillLabels } = workspace.settings;
  /** The price a day before the newest one, which a replay takes from the bars it has shown. */
  const dayReferenceOf = (instrument: string, replayed: readonly NormalizedBar[] | null): number | null => {
    if (!workspace.settings.percentLabel) return null;
    if (replayed !== null) return referenceClose(replayed);
    const { price, change } = quoteOf(quoteSource, instrument);
    return price === null || change === null ? null : price - change;
  };
  const orderLines = useMemo(
    () =>
      panes.map((pane): readonly OrderLine[] => {
        const own = shownLines(orders.lines.filter((line) => tradesOn(line, pane.instrument)), { orders: showOrders, positions: showPositions });
        return own.length === 0 ? NO_ORDERS : own;
      }),
    [panes, orders.lines, showOrders, showPositions],
  );
  const fillArrows = useMemo(
    () =>
      panes.map((pane): readonly ChartMarker[] => {
        const marks = showFills && orders.fills.length > 0 ? fillMarkers(orders.fills, pane.instrument, spanOf(pane.timeframe ?? '1m'), fillLabels) : [];
        return marks.length === 0 ? NO_MARKERS : marks;
      }),
    [panes, orders.fills, showFills, fillLabels],
  );
  const moveAlert = (line: string, price: number) => {
    const alert = priceAlerts.alerts.find((a) => a.id === alertIdOf(line));
    const change = alert === undefined ? null : dragged(alert, line, price);
    if (alert !== undefined && change !== null) priceAlerts.update(alert.id, change);
  };
  // The crosshair of the chart left behind says nothing about the new one.
  useEffect(() => hover.set(null), [hover, workspace.active, shown[workspace.active]?.key]);

  const changeDrawing = (drawing: Drawing) => {
    if (!canEdit(drawing)) return;
    const before = workspace.drawings.find((d) => d.id === drawing.id);
    if (before !== undefined && (before.style !== drawing.style || before.props !== drawing.props)) rememberLook(drawing);
    dispatch({ type: 'update-drawing', drawing });
  };

  const toastBadges = useMemo(() => new Set<ModuleId>(messages.flatMap((m) => m.panel ?? [])), [messages]);
  // Daily bars of the active instrument (native, or resampled from a finer series).
  const dailyOfActive = useMemo(() => seriesCatalog.resolve(activeInstrument, '1d')?.bars ?? null, [activeInstrument, seriesCatalog]);

  /** The status dot of a pane's legend. */
  const legendStatus = (stream: string | null, replaying: boolean, venue: string): LegendStatus => {
    if (replaying) return 'replay';
    if (stream === null) return null;
    const state = feed.status[venue as LiveVenue]?.state;
    return !feed.online || state === 'offline' ? 'offline' : state === 'live' ? 'live' : state === 'reconnecting' ? 'reconnecting' : 'connecting';
  };

  const summaries = useMemo(
    () =>
      new Map(
        seriesCatalog.instruments.flatMap((i) => {
          const summary = seriesCatalog.summary(i, null);
          return summary === null ? [] : [[i, summary] as const];
        }),
      ),
    [seriesCatalog],
  );
  const onActiveChart = useMemo(() => activePane?.indicators.map((x) => x.id) ?? NO_STRINGS, [activePane?.indicators]);
  const compareChoices = useMemo(() => seriesCatalog.instruments.filter((i) => i !== activeInstrument), [seriesCatalog, activeInstrument]);
  const lakeOnly = useMemo(() => seriesCatalog.instruments.filter((i) => !liveSettings.favorites.includes(i)), [seriesCatalog, liveSettings.favorites]);
  const lakeChoices = useMemo(() => seriesCatalog.instruments.map((instrument) => ({ instrument, timeframes: seriesCatalog.timeframes(instrument) })), [seriesCatalog]);

  // What the open menu is about.
  const menuDrawing = menu?.kind === 'drawing' ? (workspace.drawings.find((d) => d.id === menu.id) ?? null) : null;
  const menuAlert = menu?.kind === 'alert' ? priceAlerts.alerts.find((a) => a.id === alertIdOf(menu.id)) : undefined;
  const menuAt = menu?.kind === 'indicator' ? activeIndicators.indicators.findIndex((x) => x.key === menu.key) : -1;
  const menuRow = activeIndicators.indicators[menuAt];
  const menuIndicator = menuRow === undefined ? null : { name: `${menuRow.title.short} ${menuRow.title.inputs}`.trim(), hidden: menuRow.hidden, first: menuAt === 0, last: menuAt === activeIndicators.indicators.length - 1, script: menuRow.script !== undefined };

  // One object per series: panels run effects on it, and some of those come back to this component.
  const target = useMemo(
    () => (activePane === undefined || active === undefined ? null : { paneId: activePane.id, key: active.key, bars: active.bars }),
    [activePane?.id, active?.key, active?.bars],
  );
  const favorites = liveSettings.favorites;
  const activeIsLiveMarket = activeInstrument !== null && liveMarketOf(activeInstrument) !== null;
  const persistedAny = feed.persisted.bars + feed.persisted.ticks + feed.persisted.book > 0;
  const dataAlert = lakeError !== null || readError !== null || opened.rejected.length > 0 || indicatorError !== null || lakeState.status === 'failed';

  const statusLines = (
    <>
      <p data-testid="status">
        {active ? `${active.bars.length} bars · ${active.key}${fileName ? ` · ${fileName}` : ''}` : activeStored === null ? 'No data loaded' : `Loading ${activeStored.key}…`}
      </p>
      <p data-testid="lake-status" data-loaded-bars={storedSeries.reduce((sum, s) => sum + (s.bars?.length ?? 0), 0)} title={lakeState.status === 'ready' ? (lakeState.notice ?? '') : ''}>
        {lakeState.status === 'opening' && 'Opening lake…'}
        {lakeState.status === 'failed' && `Lake unavailable: ${lakeState.error}`}
        {lakeState.status === 'ready' &&
          (lakeState.persistent ? `Lake: ${lakeState.storedBars} bars saved in this browser` : `Lake: ${lakeState.storedBars} bars in memory only, not saved`)}
      </p>
      {persistedAny && (
        <p data-testid="live-persisted" data-bars={feed.persisted.bars} data-ticks={feed.persisted.ticks} data-book={feed.persisted.book}>
          Saved from live: {feed.persisted.bars} bars, {feed.persisted.ticks} ticks{feed.persisted.book > 0 ? `, ${feed.persisted.book} book rows` : ''}
        </p>
      )}
      {liveLatency !== null && (
        <p data-testid="live-latency-line" className="tnum">
          {liveVenueStatus?.latencyKind === 'event-age' ? 'Trade age on arrival' : 'Round trip'}: <span data-testid="live-latency">{Math.max(0, Math.round(liveLatency))} ms</span>
        </p>
      )}
      {activity !== null && <p data-testid="lake-activity">{activity}</p>}
      {(lakeError ?? readError) !== null && (
        <p data-testid="lake-error" className="text-down">
          {lakeError ?? readError}
        </p>
      )}
      {opened.rejected.length > 0 && (
        <p data-testid="rejected" className="text-down" title={opened.rejected.map((r) => `#${r.index}: ${r.reason}`).join('\n')}>
          {opened.rejected.length} rejected
        </p>
      )}
      {activeIndicators.indicators.length > 0 && (
        <p data-testid="indicator-status">{activeIndicators.indicators.map((i) => `${i.spec.name}: ${i.series.map((s) => s.name).join(', ')}`).join(' · ')}</p>
      )}
      {indicatorError !== null && (
        <p data-testid="indicator-error" className="text-down">
          {indicatorError}
        </p>
      )}
    </>
  );

  const watchlist = () => (
    <Watchlist
      favorites={favorites}
      lake={lakeOnly}
      active={activeInstrument}
      onPick={(instrument) => showInstrument(instrument)}
      onAdd={() => activeInstrument !== null && setLiveSettings((s) => (s.favorites.includes(activeInstrument) ? s : toggleFavorite(s, activeInstrument)))}
      onRemove={(instrument) => setLiveSettings((s) => toggleFavorite(s, instrument))}
      onBrowse={() => setBrowsing(true)}
      canAdd={activeIsLiveMarket && !favorites.includes(activeInstrument ?? '')}
    />
  );
  const symbolDetails = () => (
    <SymbolInspector
      instrument={activeInstrument}
      daily={dailyOfActive}
      // The rating is worked out once per set of bars, so not before the engine is there.
      chart={coreReady ? (active?.bars ?? null) : null}
      best={bestOf(activeInstrument)}
      streaming={activeLiveKey !== null}
      starred={activeInstrument !== null && favorites.includes(activeInstrument)}
      onStar={activeIsLiveMarket ? () => activeInstrument !== null && setLiveSettings((s) => toggleFavorite(s, activeInstrument)) : null}
    />
  );

  /** The contents of a module, in the side panel or on its own page. */
  const renderModule = (id: ModuleId): ReactNode => {
    switch (id) {
      case 'watchlist':
        return <WatchPanel list={watchlist()} details={symbolDetails()} />;
      case 'book':
        return feed.tape !== null ? (
          <Fill>
            <OrderBook key={feed.tape.market} source={feed.tape} connected={bookConnected} />
          </Fill>
        ) : (
          <PanelEmpty
            icon={BookOpen}
            testId="order-book-empty"
            className="flex-1"
            title={liveSettings.enabled ? 'This chart is not a live market' : 'Live data is off'}
            action={
              <button type="button" className={EMPTY_ACTION} onClick={liveSettings.enabled ? () => setSymbolSearch('') : toggleLive}>
                {liveSettings.enabled ? 'Pick a crypto market' : 'Turn on Live'}
              </button>
            }
          >
            The order book shows the resting bids and asks of a Binance or Hyperliquid market.
          </PanelEmpty>
        );
      case 'objects':
        return (
          <ObjectsPanel
            instrument={activeInstrument}
            bars={shown[workspace.active]?.bars ?? NO_BARS}
            decimals={charts.decimals}
            timeZone={timeZone}
            dates={workspace.settings}
            indicators={activeIndicators.indicators}
            drawings={activePane === undefined ? NO_DRAWINGS : drawingsForPane(workspace, activePane)}
            selected={workspace.selectedDrawing}
            hover={hover}
            onIndicator={(key, action) => charts.indicatorAction(workspace.active, key, action)}
            onDrawing={(drawing, action) => (action === 'select' ? dispatch({ type: 'select-drawing', id: drawing.id }) : charts.drawingAction(drawing.id, action))}
            onSymbol={() => setSymbolSearch('')}
          />
        );
      case 'heatmap':
        return (
          <HeatmapPage
            active
            store={market}
            summaries={summaries}
            watched={liveSettings.favorites}
            version={marketVersion}
            onWritten={onMarketWritten}
            onOpen={(instrument) => showInstrument(instrument)}
            notice={notice}
          />
        );
      case 'scripts':
        return (
          <Fill>
            <ScriptPanel
              book={scripts}
              coreReady={core.status === 'ready'}
              open={openScriptId}
              onOpen={setOpenScriptId}
              onChart={(id) => activeIndicators.indicators.find((i) => i.spec.id === scriptIndicatorId(id)) ?? null}
              bars={shown[workspace.active]?.bars ?? NO_BARS}
              timeZone={timeZone}
              dates={workspace.settings}
              onAdd={(id) => {
                dispatch({ type: 'add-indicator', pane: workspace.active, id: scriptIndicatorId(id) });
                // On a page of its own the editor hides what it just drew.
                if (mobile || page === 'scripts') toChart();
              }}
              onDelete={(id) => {
                setOpenScriptId(null);
                dispatch({ type: 'drop-indicator', id: scriptIndicatorId(id) });
                scripts.remove(id);
              }}
              notice={notice}
            />
          </Fill>
        );
      case 'seasonals':
        return (
          <Scroll>
            <SeasonalsPanel instrument={activeInstrument} bars={dailyOfActive} loading={activeInstrument !== null && dailySource.loading(activeInstrument)} coreReady={core.status === 'ready'} />
          </Scroll>
        );
      case 'fundamentals':
        return (
          <Scroll>
            <FundamentalsPanel store={market} activeSymbol={activeInstrument?.split('@')[0] ?? null} priceOf={priceOf} version={marketVersion} onWritten={onMarketWritten} />
          </Scroll>
        );
      case 'calendar':
        return (
          <Scroll>
            <CalendarPanel
              store={market}
              showOnCharts={calendarShown}
              onShowOnCharts={setCalendarShown}
              onEvents={setCalendarEvents}
              version={marketVersion}
              onWritten={onMarketWritten}
            />
          </Scroll>
        );
      case 'sessions':
        return (
          <Fill>
            <SessionsPanel
              setup={sessionSetup}
              onSetup={setSessionSetup}
              active={target === null ? null : (sessionsByPane[workspace.active] ?? null)}
              activeLabel={active?.key ?? null}
              fired={firedAlerts}
              onClearFired={() => setFiredAlerts([])}
            />
          </Fill>
        );
      case 'screener':
        return (
          <Fill>
            <ScreenerPanel
              lake={openedLake}
              coreReady={core.status === 'ready'}
              alerts={screenerAlerts}
              instruments={seriesCatalog.instruments}
              onSelect={(instrument) => showInstrument(instrument)}
            />
          </Fill>
        );
      case 'alerts':
        return (
          <>
            <PriceAlertList
              world={alertWorld}
              book={priceAlerts}
              timeZone={timeZone}
              current={activeInstrument === null || active === undefined ? null : { instrument: activeInstrument, price: Number((active.bars.at(-1)?.close ?? 0).toFixed(charts.decimals)) }}
              onEdit={(draft) => setDialog({ kind: 'price-alert', draft })}
              onSelect={(instrument) => showInstrument(instrument)}
            />
            <Fill>
              <SmartAlertPanel coreReady={core.status === 'ready'} target={target} onMarkers={onTesterTrades} />
            </Fill>
          </>
        );
      case 'risk':
        return (
          <Fill>
            <RiskPanel coreReady={core.status === 'ready'} source={dailySource} onNeed={setRiskInstruments} onSelect={(instrument) => showInstrument(instrument)} />
          </Fill>
        );
      case 'workspace':
        return (
          <Fill>
            <WorkspacePanel
              offline={offline}
              collab={collab}
              symbol={active?.bars[0]?.symbol ?? null}
              lastPrice={active?.bars.at(-1)?.close ?? null}
              drawingCount={workspace.drawings.filter((d) => d.room === undefined).length}
              alertCount={screenerAlerts.alerts.length}
            />
          </Fill>
        );
      case 'collab':
        return (
          <Fill>
            <CollabPanel collab={collab} activePane={activePane ?? null} />
          </Fill>
        );
      case 'social':
        return (
          <Fill>
            <SocialPanel />
          </Fill>
        );
      case 'market':
        return (
          <Fill>
            <MarketplacePanel
              defaults={active?.bars[0] === undefined ? null : { symbol: active.bars[0].symbol, venue: active.bars[0].venue, timeframe: active.bars[0].timeframe }}
            />
          </Fill>
        );
      case 'orderflow':
        return (
          <Fill>
            <OrderFlowPanel lake={openedLake} coreReady={core.status === 'ready'} onWritten={onLakeWritten} live={feed.tape} connected={bookConnected} />
          </Fill>
        );
    }
  };

  /** The contents of a tab of the bottom dock, which on a phone is a page. */
  const dockContents = (id: DockId): ReactNode => {
    switch (id) {
      case 'tester':
        return <StrategyTester target={target} onTrades={onTesterTrades} onShow={showSpan} />;
      case 'replay':
        return <ReplayPanel replay={replay} target={target} timeZone={timeZone} loadTrades={loadTrades} />;
      case 'agent':
        return (
          <AgentPanel lake={openedLake} coreReady={core.status === 'ready'} context={chartContext} paneId={activePane?.id ?? null} paneKey={active?.key ?? null} onTrades={onTesterTrades} />
        );
      case 'trade':
        return <TradePanel instrument={activeInstrument} lastPrice={marketPrice} draft={ticketDraft} orders={orders} />;
    }
  };

  const chartArea =
    allSeries.length === 0 ? (
      <EmptyState
        live={liveSettings.enabled}
        ready={startupDone}
        onLive={toggleLive}
        onSearch={() => setSymbolSearch('')}
        onFile={(e) => void onFile(e)}
      />
    ) : (
      <ChartGrid
        layout={layout}
        cols={workspace.cols}
        rows={workspace.rows}
        active={workspace.active}
        maximized={charts.maximized}
        onResize={(axis, index, delta) => dispatch({ type: 'resize', axis, index, delta })}
        renderPane={(i) => {
          const pane = panes[i];
          const series = resolved[i];
          const drawn = shown[i];
          if (pane === undefined || series === null || series === undefined || drawn === null || drawn === undefined) {
            const source = seriesCatalog.stored(pane?.instrument ?? null, pane?.timeframe ?? null);
            return (
              <div data-testid="pane-empty" className="flex h-full items-center justify-center text-xs text-ink-faint">
                {source === null ? 'No bars for this pane' : source.error === null ? 'Loading bars…' : 'Could not read the saved bars'}
              </div>
            );
          }
          const replaying = i === replayPane ? replayView : null;
          // Sessions are spans of time, which bricks and boxes do not keep.
          const sessions = isPriceDriven(pane.chartType) ? NO_PANE_SESSIONS : (sessionsByPane[i] ?? NO_PANE_SESSIONS);
          const [symbol = '', venue = ''] = (pane.instrument ?? series.key).split('@');
          const isActive = i === workspace.active;
          const stream = streamOf(series);
          const streams = replaying === null && drawn.key === stream;
          const lastClose = series.bars.at(-1)?.close ?? null;
          return (
            <ChartPane
              paneId={pane.id}
              instrument={pane.instrument}
              bars={drawn.bars}
              dataKey={drawn.key}
              indicators={(paneIndicators[i] ?? NO_PANE_INDICATORS).indicators}
              settings={workspace.settings}
              scale={pane.scale}
              {...(drawn.step === null ? {} : { boxSize: drawn.step })}
              alerts={replaying === null && workspace.settings.alertLines ? (alertLines[i] ?? NO_ALERTS) : NO_ALERTS}
              onAlertMove={moveAlert}
              orders={replaying === null ? (orderLines[i] ?? NO_ORDERS) : NO_ORDERS}
              ordersBusy={orders.busy}
              marketPrice={lastClose}
              best={replaying === null ? bestOf(pane.instrument) : null}
              dayReference={dayReferenceOf(pane.instrument ?? series.key, replaying?.bars ?? null)}
              onOrderMove={orders.move}
              onOrderClose={orders.close}
              onOrderReverse={orders.reverse}
              onMenu={(at) => charts.setMenu(at)}
              onHandle={charts.onHandle}
              onAutoScale={(on) => charts.onAutoScale(pane.id, on)}
              onHover={(index) => isActive && hover.set(index)}
              markers={mergeMarkers(
                replaying === null ? (testerMarkers.paneId === pane.id && testerMarkers.key === series.key ? testerMarkers.markers : NO_MARKERS) : replaying.markers,
                calendarMarkers,
                sessions.markers,
                replaying === null ? (fillArrows[i] ?? NO_MARKERS) : NO_MARKERS,
              )}
              sessionScene={sessions.scene}
              overlayLines={sessions.lines}
              {...(replaying === null ? {} : { priceLines: replaying.priceLines })}
              drawings={drawingsForPane(workspace, pane)}
              selectedDrawing={workspace.selectedDrawing}
              tool={isActive && !collab.readOnly(pane.id) ? workspace.tool : null}
              hub={hub}
              active={isActive}
              syncDateRange={workspace.sync.dateRange}
              onActivate={() => dispatch({ type: 'activate', pane: i })}
              onDrawingCreate={(drawing) => createDrawing(i, drawing)}
              onDrawingChange={changeDrawing}
              onDrawingOpen={(drawing) => charts.drawingAction(drawing.id, 'settings')}
              onDrawingSelect={(id) => dispatch({ type: 'select-drawing', id })}
              collab={collab.sceneFor(pane)}
              pickMode={collab.pickMode && pane.id === collab.roomPaneId}
              onPick={collab.pick}
              onReplayPick={replay.picking && replaying === null && isActive ? (time) => replay.onPicked.current?.(time) : null}
              onPinSelect={(id) => {
                collab.selectThread(id);
                setRightPanel('collab');
              }}
              {...(streams ? { liveTap: feed.tap, liveKey: stream } : {})}
              {...(stream !== null && replaying === null ? { onNeedOlder: () => feed.loadOlder(stream) } : {})}
              chartType={pane.chartType}
              compare={paneCompare[i] ?? NO_COMPARE}
              drawingPrefs={workspace.drawingPrefs}
              rangeRequest={rangeTarget !== null && rangeTarget.paneId === pane.id ? rangeTarget.request : null}
              timeZone={timeZone}
              legend={{
                symbol,
                venue,
                timeframe: series.bars[0]?.timeframe ?? pane.timeframe,
                title: describe(quoteSource, pane.instrument ?? series.key),
                status: legendStatus(stream, replaying !== null, venue),
              }}
              legendExtra={
                isActive && replaying === null && !mobile ? (
                  <QuickOrder
                    best={bestOf(pane.instrument)}
                    last={lastClose}
                    live={legendStatus(stream, false, venue) === 'live'}
                    symbol={executionSymbol(pane.instrument)}
                    orders={orders}
                    onTicket={openTicket}
                  />
                ) : undefined
              }
              onIndicator={(key, action) => charts.indicatorAction(i, key, action)}
              onRemoveCompare={(instrument) => dispatch({ type: 'compare', pane: i, instrument, on: false })}
              onToolDone={() => {
                if (!workspace.drawingPrefs.keep) dispatch({ type: 'tool', tool: null });
              }}
              onDrawingDelete={(id) => charts.drawingAction(id, 'delete')}
              onDrawingClone={(drawing) => charts.drawingAction(drawing.id, 'clone')}
              onDrawingAlert={(drawing) => charts.drawingAction(drawing.id, 'alert')}
              onToolCancel={mobile ? () => dispatch({ type: 'tool', tool: null }) : undefined}
            />
          );
        }}
      />
    );

  const toasts = (
    <>
      {rung.length > 0 && (
        <button type="button" data-testid="script-toast" title="Close" className={TOAST} onClick={() => setRung([])}>
          <BellRing className="mt-0.5 size-4 shrink-0 self-start text-accent" strokeWidth={1.75} />
          <span className="min-w-0">
            {rung.length > SHOWN_RINGS && <span className="block text-ink-muted">{rung.length - SHOWN_RINGS} earlier</span>}
            {rung.slice(-SHOWN_RINGS).map((text, i) => (
              <span key={`${rung.length}:${i}`} className="line-clamp-3 break-words not-first:mt-1">
                {text}
              </span>
            ))}
          </span>
        </button>
      )}
      <Toasts
        toasts={messages}
        onOpen={(toast) => {
          setMessages((list) => withoutToast(list, toast.key));
          if (toast.panel !== null) setRightPanel(toast.panel);
        }}
        onClose={(toast) => setMessages((list) => withoutToast(list, toast.key))}
        onCloseAll={() => setMessages([])}
      />
    </>
  );

  const dataProps: DataPanelProps = {
    importAccept: IMPORT_ACCEPT,
    lakeReady: lakeState.status === 'ready',
    canExport: lakeState.status === 'ready' && active !== undefined,
    exportFormat,
    onExportFormat: setExportFormat,
    onExport: () => void onExport(),
    onFile: (e) => void onFile(e),
    onImport: (e) => void onImport(e),
    sync: workspace.sync,
    onSync: (key, on) => dispatch({ type: 'sync', key, on }),
    onPalette: () => setPaletteOpen(true),
    onShortcuts: () => setDialog({ kind: 'shortcuts' }),
    status: statusLines,
  };

  // ---- The phone's layout ----
  const watched = [...favorites, ...lakeOnly];
  const liveLine = {
    on: liveSettings.enabled,
    text: !liveSettings.enabled ? 'Stream crypto markets, no account needed' : liveLatency === null ? BADGE_TEXT[badge] : `${BADGE_TEXT[badge]}, ${Math.max(0, Math.round(liveLatency))} ms`,
    dot: BADGE_DOT[badge],
  };
  const phonePage = (id: PhonePage): ReactNode => {
    switch (id) {
      case 'home':
        return (
          <PhoneHome live={liveLine} onLive={toggleLive} onSearch={() => setSymbolSearch('')}>
            {watchlist()}
          </PhoneHome>
        );
      case 'details':
        return <Scroll>{symbolDetails()}</Scroll>;
      case 'data':
        return (
          <Scroll>
            <div className="p-2">
              <DataPanel {...dataProps} />
            </div>
          </Scroll>
        );
      case 'account':
        return (
          <Scroll>
            <div className="p-4">
              <OmsConnection />
            </div>
          </Scroll>
        );
      case 'tester':
      case 'trade':
        return <Scroll>{dockContents(id)}</Scroll>;
      case 'agent':
        return <Fill>{dockContents(id)}</Fill>;
      default:
        return renderModule(id);
    }
  };
  const onToolAction = (action: ToolAction) => {
    if (typeof action === 'object') return phone.open(action.page);
    if (action === 'live') return toggleLive();
    // The rest is about the chart, so that is what has to be on screen.
    phone.toChart();
    switch (action) {
      case 'grid':
      case 'type':
      case 'compare':
      case 'layouts':
        return phone.setSheet(action);
      case 'chart-settings':
        return setDialog({ kind: 'chart' });
      case 'new-layout':
        return setDialog({ kind: 'new-layout' });
      case 'save-layout':
        return saveLayout();
      case 'indicators':
        return setIndicatorsOpen(true);
      case 'replay':
        return setDock((d) => (d === 'replay' ? null : 'replay'));
      case 'share':
        return void charts.snapshot('share');
    }
  };
  const setTool = (tool: ChartTool | null) => {
    phone.setSheet(null);
    dispatch({ type: 'tool', tool });
  };
  const history = {
    canUndo: workspace.history.past.length > 0,
    canRedo: workspace.history.future.length > 0,
    onUndo: () => dispatch({ type: 'undo' }),
    onRedo: () => dispatch({ type: 'redo' }),
  };
  const closeSheet = () => phone.setSheet(null);
  const phoneSheet = (): ReactNode => {
    switch (phone.sheet) {
      case null:
        return null;
      case 'interval':
        return (
          <IntervalSheet
            timeframe={activeTimeframe ?? activePane?.timeframe ?? null}
            available={intervalAvailable}
            book={intervals}
            onPick={(tf) => {
              closeSheet();
              onTimeframe(tf);
            }}
            onRange={(id) => {
              closeSheet();
              onRange(id);
            }}
            onGoTo={() => {
              closeSheet();
              charts.keys.goTo();
            }}
            onCustom={() => {
              closeSheet();
              setDialog({ kind: 'interval', text: '' });
            }}
            onClose={closeSheet}
          />
        );
      case 'tools':
        return (
          <ToolsSheet
            onAction={onToolAction}
            onClose={closeSheet}
            layout={layout}
            layoutName={openLayout?.name ?? null}
            chartType={activePane?.chartType ?? 'candles'}
            live={liveLine}
            charted={active !== undefined}
            indicatorsReady={coreReady}
            account={omsSession.me?.name ?? 'Order server'}
            badges={toastBadges}
            {...history}
          />
        );
      case 'draw':
        return (
          <DrawSheet
            tool={workspace.tool}
            onTool={setTool}
            bar={toolBar}
            prefs={workspace.drawingPrefs}
            onPref={(key, on) => dispatch({ type: 'drawing-pref', key, on })}
            drawings={workspace.drawings.length}
            onClear={() => dispatch({ type: 'clear-drawings' })}
            onClose={closeSheet}
            {...history}
          />
        );
      case 'type':
        return (
          <TypeSheet
            type={activePane?.chartType ?? 'candles'}
            onType={(chartType) => {
              closeSheet();
              dispatch({ type: 'chart-type', pane: workspace.active, chartType });
            }}
            onClose={closeSheet}
          />
        );
      case 'grid':
        return (
          <GridSheet
            layoutId={workspace.layoutId}
            onLayout={(id) => {
              dispatch({ type: 'layout', id });
              charts.setMaximized(false);
            }}
            maximized={charts.maximized}
            onMaximize={charts.keys.maximize}
            sync={workspace.sync}
            onSync={(key, on) => dispatch({ type: 'sync', key, on })}
            onClose={closeSheet}
          />
        );
      case 'compare':
        return (
          <CompareSheet
            choices={compareChoices}
            chosen={activePane?.compare ?? NO_STRINGS}
            onCompare={(instrument, on) => dispatch({ type: 'compare', pane: workspace.active, instrument, on })}
            onClose={closeSheet}
          />
        );
      case 'layouts':
        return <LayoutsSheet book={layoutBook} current={openLayout} onOpen={showLayout} onSaveAs={() => setDialog({ kind: 'layout-name' })} onClose={closeSheet} />;
    }
  };
  const canDraw = active !== undefined && activePane !== undefined && !collab.readOnly(activePane.id);
  const phoneLayout = () => (
    <>
      <PhoneShell
        phone={phone}
        alerted={toastBadges.has('alerts')}
        chart={chartArea}
        over={canDraw && dock !== 'replay' ? <FavoriteTools bar={toolBar} tool={workspace.tool} onTool={setTool} /> : null}
        under={
          dock === 'replay' ? (
            <PhoneReplay onClose={() => {
              replay.stop();
              setDock(null);
            }}>
              {dockContents('replay')}
            </PhoneReplay>
          ) : null
        }
        bar={
          <PhoneBar
            instrument={activeInstrument}
            timeframe={activeTimeframe ?? activePane?.timeframe ?? null}
            tool={workspace.tool}
            canDraw={canDraw}
            onSymbol={() => setSymbolSearch('')}
            onInterval={() => phone.setSheet('interval')}
            onStep={(step) => {
              const next = neighbour(watched, activeInstrument, step);
              if (next !== null) showInstrument(next);
            }}
            onDraw={() => phone.setSheet('draw')}
            onTrade={() => phone.open('trade')}
            onMore={() => phone.setSheet('tools')}
          />
        }
        renderPage={phonePage}
        toasts={toasts}
      />
      {phoneSheet()}
    </>
  );

  const desktop = () => (
    <div className="flex h-full flex-col bg-canvas text-ink">
      <TabStrip
        tabs={tabs.tabs}
        active={tabs.active}
        onSelect={(tab) => tabs.select(tab, showInstrument)}
        onClose={(tab) => tabs.close(tab, showInstrument)}
        onNew={() => openPage('home')}
        live={activeLiveKey === null || activeInstrument === null ? null : { instrument: activeInstrument, tap: feed.tap, key: activeLiveKey }}
        account={<AccountMenu open={omsMenuOpen} onOpenChange={setOmsMenuOpen} onPalette={() => setPaletteOpen(true)} />}
        notice={
          !offline.online || !feed.online ? (
            <span data-testid="offline-notice" className="rounded-full border border-warn/40 px-2 py-0.5 text-[12px] text-warn">
              Offline
            </span>
          ) : null
        }
      />
      <div className="flex min-h-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col">
          <div className={page === null ? 'contents' : 'hidden'}>
            <TopToolbar
              live={{
                enabled: liveSettings.enabled,
                badge,
                latencyMs: liveLatency,
                latencyKind: liveVenueStatus?.latencyKind ?? 'rtt',
                detail: liveDetail,
                onToggle: toggleLive,
              }}
              instrument={activeInstrument}
              onSymbolSearch={() => setSymbolSearch('')}
              compareChoices={compareChoices}
              compare={activePane?.compare ?? NO_STRINGS}
              onCompare={(instrument, on) => dispatch({ type: 'compare', pane: workspace.active, instrument, on })}
              interval={{ timeframe: activeTimeframe ?? activePane?.timeframe ?? null, available: intervalAvailable, live: intervalLive, offered: offeredIntervals, book: intervals, onPick: onTimeframe }}
              chartType={activePane?.chartType ?? 'candles'}
              onChartType={(chartType) => dispatch({ type: 'chart-type', pane: workspace.active, chartType })}
              indicatorsReady={core.status === 'ready'}
              onIndicators={() => setIndicatorsOpen(true)}
              onAlert={() => (active === undefined ? setRightPanel('alerts') : charts.newAlert(null))}
              replayOn={dock === 'replay'}
              onReplay={() => setDock((d) => (d === 'replay' ? null : 'replay'))}
              canUndo={workspace.history.past.length > 0}
              canRedo={workspace.history.future.length > 0}
              onUndo={() => dispatch({ type: 'undo' })}
              onRedo={() => dispatch({ type: 'redo' })}
              layoutMenu={
                <LayoutMenu
                  layoutId={workspace.layoutId}
                  onLayout={(id) => {
                    dispatch({ type: 'layout', id });
                    charts.setMaximized(false);
                  }}
                  book={layoutBook}
                  current={openLayout}
                  onOpen={showLayout}
                  onSave={saveLayout}
                  onSaveAs={() => setDialog({ kind: 'layout-name' })}
                  maximized={charts.maximized}
                  onMaximize={charts.keys.maximize}
                />
              }
              onSnapshot={(to) => void charts.snapshot(to)}
              canSnapshot={active !== undefined}
              onTrade={() => setDock((d) => (d === 'trade' ? null : 'trade'))}
              dataMenu={
                <DataMenu alert={dataAlert} {...dataProps} />
              }
            />
          </div>
          <div className="flex min-h-0 flex-1">
            <div className="relative flex min-w-0 flex-1">
              {/* The charts keep their size and their state behind a page. */}
              <div inert={page !== null} className={cn('flex min-w-0 flex-1', page !== null && 'invisible')}>
                <DrawingRail
                  tool={workspace.tool}
                  prefs={workspace.drawingPrefs}
                  drawingCount={workspace.drawings.length}
                  onTool={(tool) => dispatch({ type: 'tool', tool })}
                  onPref={(key, on) => dispatch({ type: 'drawing-pref', key, on })}
                  onClearDrawings={() => dispatch({ type: 'clear-drawings' })}
                  onClearIndicators={() => dispatch({ type: 'indicators', pane: workspace.active, ids: [] })}
                />
                <div className="flex min-w-0 flex-1 flex-col">
                  <main className="relative min-h-0 flex-1">
                    {chartArea}
                  </main>
                  <BottomBar
                    rangeEnabled={active !== undefined && active.bars.length > 0}
                    onRange={onRange}
                    dock={dock}
                    onDock={setDock}
                    replayOpen={dock === 'replay' || replay.session !== null}
                    timeZone={timeZone}
                    hours12={workspace.settings.hours12}
                    onTimeZone={setTimeZone}
                    sessionsOn={sessionsOn}
                    onSessions={toggleSessions}
                    onGoTo={charts.keys.goTo}
                    scale={activePane?.scale ?? NORMAL_SCALE}
                    comparing={(activePane?.compare.length ?? 0) > 0}
                    autoScale={charts.autoScale}
                    onScale={(change) => dispatch({ type: 'scale', pane: workspace.active, change })}
                    onAutoScale={charts.setAutoScale}
                  />
                  {dock !== null && (
                    <BottomDock tab={dock}>
                      {dockContents(dock)}
                    </BottomDock>
                  )}
                </div>
              </div>
              {page !== null && (
                <div data-testid="page" data-page={page} className="absolute inset-0 z-20 bg-canvas">
                  {page === 'home' ? (
                    <NewTabPage
                      book={layoutBook}
                      current={openLayout?.id ?? null}
                      onLayout={showLayout}
                      onNewLayout={newLayout}
                      onSymbol={(text) => setSymbolSearch(text)}
                      onTool={(id) => {
                        if (id !== 'tester' && id !== 'agent') return openPage(id);
                        toChart();
                        setDock(id);
                      }}
                    />
                  ) : page === 'heatmap' ? (
                    <div className="@container h-full">{renderModule(page)}</div>
                  ) : (
                    <ModulePage
                      id={page}
                      onDock={() => {
                        tabs.leavePage();
                        showPanel(page);
                      }}
                    >
                      {renderModule(page)}
                    </ModulePage>
                  )}
                </div>
              )}
              {(messages.length > 0 || rung.length > 0) && (
                <div className="pointer-events-none absolute right-4 bottom-4 z-30 flex w-[min(420px,80%)] flex-col items-end gap-2">
                  {toasts}
                </div>
              )}
            </div>
            {page !== 'home' && (
              <ModulePanel open={rightPanel} onOpen={setRightPanel} onPage={openPage}>
                {rightPanel !== null && renderModule(rightPanel)}
              </ModulePanel>
            )}
          </div>
        </div>
        {page !== 'home' && <ModuleRail open={rightPanel} page={page} onOpen={setRightPanel} onPage={openPage} badges={toastBadges} />}
      </div>
    </div>
  );

  return (
    <OmsProvider session={omsSession} openMenu={openOmsMenu}>
    <QuoteContext value={quoteSource}>
      <TooltipProvider>
        {mobile ? phoneLayout() : desktop()}
        <SymbolSearch
          open={symbolSearch !== null}
          onOpenChange={(open) => setSymbolSearch(open ? '' : null)}
          {...(symbolSearch === null ? {} : { initial: symbolSearch })}
          lake={lakeChoices}
          current={activeInstrument}
          onPick={(instrument, live) => showInstrument(instrument, live)}
          onBrowse={() => {
            setSymbolSearch(null);
            setBrowsing(true);
          }}
        />
        <IndicatorDialog
          open={indicatorsOpen}
          onOpenChange={setIndicatorsOpen}
          catalog={indicatorSpecs ?? NO_SPECS}
          scripts={scriptSpecs}
          onChart={onActiveChart}
          onAdd={(id) => dispatch({ type: 'add-indicator', pane: workspace.active, id })}
          onClear={() => dispatch({ type: 'indicators', pane: workspace.active, ids: [] })}
          onEdit={(id) => {
            setIndicatorsOpen(false);
            showScript(id === null ? scripts.create(STARTER).id : scriptIdOf(id));
          }}
        />
        {browsing && (
          <MarketBrowser
            venue={activeLiveMarket?.venue ?? liveSettings.venue}
            current={activeLiveMarket === null ? null : `${activeLiveMarket.symbol}@${activeLiveMarket.venue}`}
            favorites={favorites}
            onToggleFavorite={(m) => setLiveSettings((s) => toggleFavorite(s, m))}
            onPick={(venue, symbol) => {
              setBrowsing(false);
              showInstrument(`${symbol}@${venue}`, true);
            }}
            onClose={() => setBrowsing(false)}
          />
        )}
        <ChartDialogs
          dialog={dialog}
          covered={page !== null}
          onClose={() => setDialog(null)}
          catalog={indicatorSpecs ?? NO_SPECS}
          scripts={scripts.byId}
          indicators={paneIndicators}
          panes={panes}
          active={activePane}
          bars={shown[workspace.active]?.bars ?? NO_BARS}
          drawnStep={shown[workspace.active]?.step ?? 1}
          drawings={workspace.drawings}
          timeZone={timeZone}
          settings={workspace.settings}
          layoutNames={layoutBook.layouts.map((l) => l.name)}
          templates={templateBook}
          onIndicator={(pane, key, change) => dispatch({ type: 'update-indicator', pane, key, change })}
          onDrawing={changeDrawing}
          onSettings={(settings) => dispatch({ type: 'settings', settings })}
          onSynthetic={(paneId, change) => dispatch({ type: 'synthetic', pane: workspace.panes.findIndex((x) => x.id === paneId), change })}
          onGo={charts.goTo}
          intervalAvailable={intervalAvailable}
          onInterval={(tf) => {
            if (!isListed(tf)) intervals.add(tf);
            onTimeframe(tf);
          }}
          onLayoutName={saveLayoutAs}
          onNewLayout={newLayout}
          alertOptions={alertOptions}
          onAlert={(id, alert) => (id === null ? priceAlerts.add(alert) : priceAlerts.update(id, { ...alert, active: true, firedAt: null, firedPrice: null, fires: 0 }))}
        />
        <ChartMenu
          menu={menu}
          onClose={() => charts.setMenu(null)}
          onCommand={charts.run}
          formatPrice={charts.formatPrice}
          symbol={activeInstrument?.split('@')[0] ?? ''}
          last={marketPrice}
          scale={activePane?.scale ?? NORMAL_SCALE}
          comparing={(activePane?.compare.length ?? 0) > 0}
          autoScale={charts.autoScale}
          settings={workspace.settings}
          templates={templateBook.templates}
          drawing={menuDrawing}
          editable={menuDrawing !== null && canEdit(menuDrawing)}
          indicator={menuIndicator}
          alert={menuAlert === undefined ? null : alertText(menuAlert, formatFor(menuAlert))}
          drawings={activePane === undefined ? 0 : workspace.drawings.filter((d) => d.paneId === activePane.id && d.room === undefined).length}
          indicators={activePane?.indicators.length ?? 0}
          canPaste={charts.canPaste}
        />
        <OrderQuestionDialog question={orders.question} onAnswer={orders.answer} />
        {paletteOpen && <CommandPalette commands={commands} onClose={() => setPaletteOpen(false)} />}
      </TooltipProvider>
    </QuoteContext>
    </OmsProvider>
  );
}

/** A module panel that scrolls as a whole. */
function Scroll({ children }: { children: ReactNode }) {
  return <div className="min-h-0 flex-1 overflow-auto">{children}</div>;
}

/** A module panel that fills the side panel and scrolls its own parts. */
function Fill({ children }: { children: ReactNode }) {
  return <div className="flex min-h-0 flex-1 flex-col overflow-hidden [&>*]:min-h-0 [&>*]:flex-1">{children}</div>;
}

interface EmptyStateProps {
  live: boolean;
  ready: boolean;
  onLive: () => void;
  onSearch: () => void;
  onFile: (event: ChangeEvent<HTMLInputElement>) => void;
}

function EmptyState({ live, ready, onLive, onSearch, onFile }: EmptyStateProps) {
  return (
    <div data-testid="empty-state" className="flex h-full items-center justify-center p-6">
      <div className="flex max-w-md flex-col items-center gap-4 text-center">
        <BrandMark className="size-10 text-ink-faint" />
        {live ? (
          <p className="text-[14px] text-ink-muted">Loading live bars…</p>
        ) : (
          <>
            <div className="space-y-1.5">
              <h1 className="text-[16px] font-semibold text-ink">{ready ? 'Nothing charted yet' : 'Opening your workspace…'}</h1>
              <p className="text-[14px] leading-relaxed text-ink-muted">
                Stream a crypto market for free, or open bars you already have: a JSON array of NormalizedBar rows, or a CSV, Parquet or Arrow file{' '}
                {onPhone() ? 'under Tools, Data and files' : 'from the Data menu'}.
              </p>
            </div>
            <div className="touch flex flex-wrap items-center justify-center gap-2 phone:w-full phone:max-w-72 phone:flex-col phone:items-stretch phone:[&>*]:justify-center phone:[&>*]:text-[16px]">
              <button type="button" data-testid="empty-live" className="h-8 rounded-md bg-accent px-3 text-[14px] font-medium text-canvas hover:bg-accent-strong" onClick={onLive}>
                Turn on Live
              </button>
              <button type="button" className="h-8 rounded-md bg-panel-raised px-3 text-[14px] text-ink hover:bg-panel-hover" onClick={onSearch}>
                Search symbols
              </button>
              <label className="flex h-8 cursor-pointer items-center rounded-md bg-panel-raised px-3 text-[14px] text-ink hover:bg-panel-hover phone:h-10">
                Open bars (JSON)
                <input type="file" accept="application/json,.json" className="sr-only" onChange={onFile} />
              </label>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
