/** Everything the menus, the keyboard and the bars around the charts can do with the charts. */

import { useCallback, useMemo, useRef, useState, type Dispatch } from 'react';

import { drawingClause, indicatorClause } from '../alerts/options.ts';
import { draftOf, type AlertDraft } from '../alerts/PriceAlertDialog.tsx';
import { alertIdOf } from '../alerts/priceAlerts.ts';
import type { PriceAlerts } from '../alerts/usePriceAlerts.ts';
import { priceDecimals } from '../chart/adapters.ts';
import type { ChartCommand } from '../chart/ChartMenu.tsx';
import type { NewDrawing } from '../chart/ChartPane.tsx';
import type { ChartHandle, PaneMenu } from '../chart/handle.ts';
import { priceFormatter } from '../chart/priceFormat.ts';
import { DEFAULT_LOOK, withLook } from '../chart/settings.ts';
import { composeSnapshot } from '../chart/snapshot.ts';
import { axisTimeLabel } from '../chart/timeFormat.ts';
import { downloadFile } from '../data/download.ts';
import type { ChartTool, Drawing } from '../drawings/model.ts';
import type { ChartIndicator } from '../indicators/instance.ts';
import { scriptIdOf } from '../scripts/ids.ts';
import type { ChartDialog } from '../shell/ChartDialogs.tsx';
import type { ModuleId } from '../shell/RightDock.tsx';
import type { ShortcutActions } from '../shell/useShortcuts.ts';
import type { Side } from '../trade/orders.ts';
import type { ShownBars } from './shown.ts';
import type { WorkspaceAction, WorkspaceState } from './state.ts';
import type { ChartTemplate } from './templateBook.ts';

interface ChartCommandDeps {
  workspace: WorkspaceState;
  dispatch: Dispatch<WorkspaceAction>;
  /** What each pane draws. */
  shown: readonly (ShownBars | null)[];
  indicators: readonly (readonly ChartIndicator[])[];
  timeZone: string;
  templates: readonly ChartTemplate[];
  alerts: PriceAlerts;
  canEdit: (drawing: Drawing) => boolean;
  createDrawing: (pane: number, drawing: NewDrawing) => void;
  /** Opens the ticket for an order that waits at `price`. */
  openTicket: (side: Side, price: number) => void;
  openPanel: (id: ModuleId) => void;
  /** Opens the code of one of the user's own indicators. */
  openScript: (id: string) => void;
  /** Says what happened, for a few seconds. */
  notice: (text: string) => void;
}

/** Bars a clone or a copy lands to the right of the original. */
const CLONE_BARS = 10;
/** Lines a shortcut draws at the crosshair at once. */
const ONE_POINT: ReadonlySet<ChartTool> = new Set(['hline', 'hray', 'vline', 'crossline']);
/** How far an arrow key moves a drawing with Ctrl held. */
const FAR = 10;

export function useChartCommands(deps: ChartCommandDeps) {
  const { workspace, dispatch, shown, timeZone, alerts, canEdit, openTicket, openPanel, notice } = deps;
  const { active } = workspace;
  const pane = workspace.panes[active];
  const bars = shown[active]?.bars ?? null;
  const [dialog, setDialog] = useState<ChartDialog | null>(null);
  const [menu, setMenu] = useState<PaneMenu | null>(null);
  const [copied, setCopied] = useState<Drawing | null>(null);
  const [maximized, setMaximized] = useState(false);
  /** Panes whose price scale the user moved by hand. */
  const [fixedScale, setFixedScale] = useState<ReadonlySet<string>>(new Set());
  const handles = useRef(new Map<string, ChartHandle>());

  const onHandle = useCallback((id: string, handle: ChartHandle | null) => {
    if (handle === null) handles.current.delete(id);
    else handles.current.set(id, handle);
  }, []);
  const onAutoScale = useCallback((id: string, on: boolean) => {
    setFixedScale((old) => {
      const next = new Set(old);
      if (on) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  const chart = (): ChartHandle | null => handles.current.get(pane?.id ?? '') ?? null;

  const decimals = useMemo(() => workspace.settings.decimals ?? priceDecimals(bars ?? []), [workspace.settings.decimals, bars]);
  const formatPrice = useMemo(() => priceFormatter(decimals), [decimals]);

  /** A copy of `drawing` on the active chart: a little later, or, from another market, at that market's price. */
  const place = (drawing: Drawing) => {
    if (pane === undefined || bars === null || bars.length === 0) return;
    const first = drawing.anchors[0];
    const newest = bars.at(-1);
    let anchors = chart()?.nudge(drawing, CLONE_BARS, 0).anchors ?? drawing.anchors;
    if (drawing.instrument !== pane.instrument && first !== undefined && newest !== undefined && first.price !== 0) {
      const ratio = newest.close / first.price;
      anchors = drawing.anchors.map((a) => ({ time: a.time, price: a.price * ratio }));
    }
    const { kind, text, style, props } = drawing;
    deps.createDrawing(active, { kind, anchors, ...(text === undefined ? {} : { text }), ...(style === undefined ? {} : { style }), ...(props === undefined ? {} : { props }) });
  };

  const newAlert = (price: number | null, more: Partial<AlertDraft> = {}) => {
    const last = bars?.at(-1)?.close;
    const at = price ?? last ?? null;
    if (pane === undefined || pane.instrument === null || at === null) return;
    setDialog({ kind: 'price-alert', draft: { id: null, instrument: pane.instrument, price: Number(at.toFixed(decimals)), ...(last === undefined ? {} : { last: Number(last.toFixed(decimals)) }), ...more } });
  };

  const snapshot = async (to: 'file' | 'clipboard' | 'share') => {
    const picture = chart()?.screenshot() ?? null;
    const newest = bars?.at(-1);
    if (picture === null || newest === undefined || pane === undefined) return;
    const now = Date.now();
    const compose = () =>
      composeSnapshot(
        picture,
        {
          symbol: newest.symbol,
          venue: newest.venue,
          timeframe: newest.timeframe,
          values: `O ${formatPrice(newest.open)}  H ${formatPrice(newest.high)}  L ${formatPrice(newest.low)}  C ${formatPrice(newest.close)}`,
          indicators: (deps.indicators[active] ?? []).filter((i) => !i.hidden).map((i) => `${i.title.short} ${i.title.inputs}`.trim()).join(', '),
          time: `${axisTimeLabel(now, timeZone, workspace.settings)} ${timeZone.replaceAll('_', ' ')}`,
        },
        workspace.settings.background,
      );
    try {
      if (to === 'clipboard') {
        // The picture is handed over as a promise: Safari and Chrome only allow the write while the click still counts.
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': compose() })]);
        notice('Chart image copied');
        return;
      }
      const stamp = new Date(now).toISOString().slice(0, 16).replace('T', '_').replace(':', '-');
      const name = `${[newest.symbol, newest.venue, newest.timeframe].map((s) => s.replace(/[^A-Za-z0-9._-]+/g, '_')).join('_')}_${stamp}.png`;
      const image = await compose();
      const file = new File([image], name, { type: 'image/png' });
      if (to === 'share' && navigator.canShare?.({ files: [file] })) {
        await navigator.share({ files: [file], title: `${newest.symbol} ${newest.timeframe}` });
        return;
      }
      downloadFile(new Uint8Array(await image.arrayBuffer()), name, 'image/png');
      notice(`Saved ${name}`);
    } catch (error) {
      // Closing the phone's share sheet without choosing anyone is not a failure.
      if (error instanceof DOMException && error.name === 'AbortError') return;
      notice(`The chart image could not be ${to === 'file' ? 'saved' : to === 'share' ? 'shared' : 'copied'}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const drawingAction = (id: string, what: Extract<ChartCommand, { type: 'drawing' }>['do']) => {
    const drawing = workspace.drawings.find((d) => d.id === id);
    if (drawing === undefined) return;
    switch (what) {
      case 'clone':
        return place(drawing);
      case 'copy':
        return setCopied(drawing);
      case 'alert':
        return newAlert(null, drawingClause(drawing, pane?.scale.mode === 'log') ?? {});
    }
    if (!canEdit(drawing)) return;
    switch (what) {
      case 'settings':
        return setDialog({ kind: 'drawing', id });
      case 'text':
        return chart()?.editText(id);
      case 'lock':
        return dispatch({ type: 'update-drawing', drawing: { ...drawing, locked: drawing.locked !== true } });
      case 'hide':
        dispatch({ type: 'update-drawing', drawing: { ...drawing, hidden: drawing.hidden !== true } });
        if (drawing.hidden !== true) dispatch({ type: 'select-drawing', id: null });
        return;
      case 'delete':
        return dispatch({ type: 'delete-drawing', id });
    }
  };

  const indicatorClauseOf = (index: number, key: string) => {
    const indicator = deps.indicators[index]?.find((i) => i.key === key);
    return indicator === undefined ? null : indicatorClause(indicator);
  };
  const indicatorAction = (index: number, key: string, what: Extract<ChartCommand, { type: 'indicator' }>['do']) => {
    const instance = workspace.panes[index]?.indicators.find((x) => x.key === key);
    if (instance === undefined) return;
    switch (what) {
      case 'settings':
        return setDialog({ kind: 'indicator', pane: index, key });
      case 'source': {
        const script = scriptIdOf(instance.id);
        return script === null ? undefined : deps.openScript(script);
      }
      case 'alert': {
        const clause = indicatorClauseOf(index, key);
        if (clause === null) return notice('This indicator has no line to watch');
        const { price, ...rest } = clause;
        return newAlert(null, price === null ? rest : { ...rest, price });
      }
      case 'hide':
        return dispatch({ type: 'update-indicator', pane: index, key, change: { hidden: !instance.hidden } });
      case 'duplicate':
        return dispatch({ type: 'duplicate-indicator', pane: index, key });
      case 'up':
      case 'down':
        return dispatch({ type: 'move-indicator', pane: index, key, by: what === 'up' ? -1 : 1 });
      case 'remove':
        return dispatch({ type: 'remove-indicator', pane: index, key });
    }
  };

  const setAutoScale = (on: boolean) => chart()?.setAutoScale(on);

  /** Runs a menu's command on the active chart. */
  const run = (command: ChartCommand): void => {
    switch (command.type) {
      case 'reset-view':
        return chart()?.resetView();
      case 'newest':
        return chart()?.toNewest();
      case 'go-to':
        return setDialog({ kind: 'goto' });
      case 'snapshot':
        return void snapshot('file');
      case 'chart-settings':
        return setDialog({ kind: 'chart' });
      case 'save-template':
        return setDialog({ kind: 'template-name' });
      case 'default-look':
        return dispatch({ type: 'settings', settings: withLook(workspace.settings, DEFAULT_LOOK) });
      case 'template': {
        const template = deps.templates.find((t) => t.id === command.id);
        if (template !== undefined) dispatch({ type: 'settings', settings: withLook(workspace.settings, template.look) });
        return;
      }
      case 'objects':
        return openPanel('objects');
      case 'paste':
        return copied === null ? undefined : place(copied);
      case 'remove-drawings':
        return dispatch({ type: 'clear-drawings', ...(pane === undefined ? {} : { paneId: pane.id }) });
      case 'remove-indicators':
        return dispatch({ type: 'indicators', pane: active, ids: [] });
      case 'copy-price':
        void navigator.clipboard.writeText(command.price.toFixed(decimals)).then(
          () => notice(`Copied ${formatPrice(command.price)}`),
          () => notice('This browser did not allow copying'),
        );
        return;
      case 'alert':
        return newAlert(command.price);
      case 'line':
        return deps.createDrawing(active, { kind: 'hline', anchors: [{ time: bars?.at(-1)?.ts_open ?? 0, price: Number(command.price.toFixed(decimals)) }] });
      case 'buy':
      case 'sell':
        return openTicket(command.type === 'buy' ? 'BUY' : 'SELL', Number(command.price.toFixed(decimals)));
      case 'auto-scale':
        return setAutoScale(command.on);
      case 'scale':
        return dispatch({ type: 'scale', pane: active, change: command.change });
      case 'settings':
        return dispatch({ type: 'settings', settings: { ...workspace.settings, ...command.change } });
      case 'drawing':
        return drawingAction(command.id, command.do);
      case 'indicator':
        return indicatorAction(active, command.key, command.do);
      case 'price-alert': {
        const alert = alerts.alerts.find((a) => a.id === alertIdOf(command.id));
        if (alert === undefined) return;
        if (command.do === 'edit') setDialog({ kind: 'price-alert', draft: draftOf(alert) });
        else if (command.do === 'pause') alerts.update(alert.id, { active: false });
        else alerts.remove(alert.id);
      }
    }
  };

  const selected = workspace.drawings.find((d) => d.id === workspace.selectedDrawing);
  const comparing = (pane?.compare.length ?? 0) > 0;
  /** The keys that act on the charts; the shell adds those that open its own parts. */
  const keys: Omit<ShortcutActions, 'palette' | 'search' | 'indicators' | 'watchlist' | 'saveLayout' | 'fullScreen' | 'replay'> = {
    undo: () => dispatch({ type: 'undo' }),
    redo: () => dispatch({ type: 'redo' }),
    tool: (tool) => {
      // A line through one point goes where the pointer already is.
      const at = ONE_POINT.has(tool) ? (chart()?.pointed() ?? null) : null;
      if (at !== null && tool !== 'zoom' && tool !== 'ruler') deps.createDrawing(active, { kind: tool, anchors: [{ time: at.time, price: Number(at.price.toFixed(decimals)) }] });
      else dispatch({ type: 'tool', tool });
    },
    escape: () => {
      if (workspace.tool === null && workspace.selectedDrawing === null) setMaximized(false);
      dispatch({ type: 'tool', tool: null });
      dispatch({ type: 'select-drawing', id: null });
    },
    selected: () => selected !== undefined,
    deleteSelected: () => selected !== undefined && drawingAction(selected.id, 'delete'),
    copy: () => {
      // Selected text on the page is what Ctrl+C is for first.
      if (selected === undefined || window.getSelection()?.isCollapsed === false) return false;
      setCopied(selected);
      return true;
    },
    paste: () => {
      if (copied === null) return false;
      place(copied);
      return true;
    },
    interval: (text) => pane !== undefined && pane.instrument !== null && setDialog({ kind: 'interval', text }),
    resetView: () => run({ type: 'reset-view' }),
    goTo: () => run({ type: 'go-to' }),
    newest: () => run({ type: 'newest' }),
    maximize: () => setMaximized((on) => !on),
    invert: () => dispatch({ type: 'scale', pane: active, change: { inverted: pane?.scale.inverted !== true } }),
    scale: (mode) => !comparing && dispatch({ type: 'scale', pane: active, change: { mode: pane?.scale.mode === mode ? 'normal' : mode } }),
    alert: () => newAlert(chart()?.pointed()?.price ?? null),
    snapshot: () => run({ type: 'snapshot' }),
    hideDrawings: () => dispatch({ type: 'drawing-pref', key: 'hidden', on: !workspace.drawingPrefs.hidden }),
    shortcuts: () => setDialog({ kind: 'shortcuts' }),
    arrow: (dx, dy, far) => {
      const handle = chart();
      if (handle === null) return false;
      if (selected !== undefined && selected.locked !== true && canEdit(selected)) {
        const by = far ? FAR : 1;
        dispatch({ type: 'update-drawing', drawing: handle.nudge(selected, dx * by, -dy * by) });
        return true;
      }
      if (dx !== 0) handle.scrollBy(far ? dx * handle.visibleBars() : dx);
      else if (far) handle.zoomBy(dy > 0 ? 0.8 : 1.25);
      else return false;
      return true;
    },
  };

  return {
    dialog,
    setDialog,
    menu,
    setMenu,
    run,
    indicatorAction,
    drawingAction,
    newAlert,
    snapshot,
    keys,
    onHandle,
    onAutoScale,
    setAutoScale,
    autoScale: pane === undefined || !fixedScale.has(pane.id),
    goTo: (time: number) => chart()?.goTo(time),
    /** Shows a span of time on one pane, whichever is active. */
    show: (paneId: string, from: number, to: number) => handles.current.get(paneId)?.show(from, to),
    maximized,
    setMaximized,
    formatPrice,
    decimals,
    canPaste: copied !== null,
  };
}
