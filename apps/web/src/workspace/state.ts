/**
 * Workspace state: which layout is on screen, what each pane shows, which synchronizations are
 * on, the resizable tracks, the drawings, and the active drawing tool. One reducer owns it, so
 * every change (from the toolbar, the command palette, a pane or a keyboard shortcut) follows
 * the same synchronization rules.
 */

import type { ChartTool, Drawing } from '../drawings/model.ts';
import { MAX_PANES, evenTracks, layoutById, resizeTracks, type Layout } from './layouts.ts';

/** How a pane draws its bars. */
export const CHART_TYPES = ['candles', 'hollow', 'heikin_ashi', 'bars', 'line', 'area'] as const;
export type ChartType = (typeof CHART_TYPES)[number];

export const CHART_TYPE_LABELS: Record<ChartType, string> = {
  candles: 'Candles',
  hollow: 'Hollow candles',
  heikin_ashi: 'Heikin Ashi',
  bars: 'Bars',
  line: 'Line',
  area: 'Area',
};

/** What one pane charts. `instrument` is `symbol@venue`. */
export interface PaneState {
  id: string;
  instrument: string | null;
  timeframe: string | null;
  /** Catalog indicator ids, drawn in this order. */
  indicators: string[];
  chartType: ChartType;
  /** Instruments drawn over this pane's own as percentage lines (the price scale turns to %). */
  compare: string[];
}

/** How drawing tools behave. */
export interface DrawingPrefs {
  /** Stay on the drawing tool after placing a drawing. */
  keep: boolean;
  /** Snap anchors to the nearest open, high, low or close. */
  magnet: boolean;
  /** Drawings cannot be moved or edited. */
  locked: boolean;
  /** Drawings are not shown. */
  hidden: boolean;
}

/** One local drawing change, kept so it can be undone and redone. */
export type DrawingOp =
  | { kind: 'add'; drawing: Drawing }
  | { kind: 'update'; before: Drawing; after: Drawing }
  | { kind: 'delete'; drawing: Drawing }
  | { kind: 'clear'; drawings: Drawing[] };

/** Undo history depth. */
export const HISTORY_LIMIT = 100;

/** What a change in one pane carries over to the others. */
export interface SyncSettings {
  crosshair: boolean;
  symbol: boolean;
  timeframe: boolean;
  dateRange: boolean;
  drawings: boolean;
}

export const SYNC_KEYS = ['crosshair', 'symbol', 'timeframe', 'dateRange', 'drawings'] as const satisfies readonly (keyof SyncSettings)[];
export type SyncKey = (typeof SYNC_KEYS)[number];

export const SYNC_LABELS: Record<SyncKey, string> = {
  crosshair: 'Crosshair',
  symbol: 'Symbol',
  timeframe: 'Timeframe',
  dateRange: 'Date range',
  drawings: 'Drawings',
};

export interface WorkspaceState {
  layoutId: string;
  /** Always {@link MAX_PANES} entries; the layout shows the first `cells.length`. */
  panes: PaneState[];
  active: number;
  sync: SyncSettings;
  cols: number[];
  rows: number[];
  drawings: Drawing[];
  tool: ChartTool | null;
  selectedDrawing: string | null;
  drawingPrefs: DrawingPrefs;
  /** Local drawing changes to undo (newest last) and undone changes to redo. */
  history: { past: DrawingOp[]; future: DrawingOp[] };
}

/** An instrument and timeframe the data holds. */
export interface Available {
  instrument: string;
  timeframe: string;
}

export type WorkspaceAction =
  | { type: 'layout'; id: string }
  | { type: 'activate'; pane: number }
  | { type: 'series'; pane: number; instrument?: string; timeframe?: string }
  /** `keep`: instruments panes may show before their bars arrive (live series being backfilled). */
  | { type: 'data'; available: readonly Available[]; keep?: readonly string[] }
  | { type: 'sync'; key: SyncKey; on: boolean }
  | { type: 'resize'; axis: 'cols' | 'rows'; index: number; delta: number }
  | { type: 'indicators'; pane: number; ids: string[] }
  | { type: 'add-indicator'; pane: number; id: string }
  | { type: 'remove-indicator'; pane: number; id: string }
  | { type: 'tool'; tool: ChartTool | null }
  | { type: 'draw'; drawing: Drawing }
  | { type: 'update-drawing'; drawing: Drawing }
  | { type: 'delete-drawing'; id: string }
  | { type: 'select-drawing'; id: string | null }
  | { type: 'clear-drawings'; paneId?: string }
  /** Drawings changed elsewhere (a room, another device): replace or add by id, remove by id. */
  | { type: 'merge-drawings'; upsert: readonly Drawing[]; remove: readonly string[] }
  | { type: 'chart-type'; pane: number; chartType: ChartType }
  | { type: 'compare'; pane: number; instrument: string; on: boolean }
  | { type: 'drawing-pref'; key: keyof DrawingPrefs; on: boolean }
  | { type: 'undo' }
  | { type: 'redo' };

const emptyPane = (i: number): PaneState => ({ id: `p${i}`, instrument: null, timeframe: null, indicators: [], chartType: 'candles', compare: [] });

export function initialWorkspace(layoutId = '1'): WorkspaceState {
  const layout = layoutById(layoutId);
  return {
    layoutId,
    panes: Array.from({ length: MAX_PANES }, (_, i) => emptyPane(i)),
    active: 0,
    sync: { crosshair: true, symbol: false, timeframe: false, dateRange: false, drawings: true },
    cols: evenTracks(layout.cols),
    rows: evenTracks(layout.rows),
    drawings: [],
    tool: null,
    selectedDrawing: null,
    drawingPrefs: { keep: false, magnet: false, locked: false, hidden: false },
    history: { past: [], future: [] },
  };
}

/** The current layout. */
export function layoutOf(state: WorkspaceState): Layout {
  return layoutById(state.layoutId);
}

/** The panes the layout shows. */
export function visiblePanes(state: WorkspaceState): PaneState[] {
  return state.panes.slice(0, layoutOf(state).cells.length);
}

/** The drawings a pane shows: its own, and with drawings synced, those on the same instrument. */
export function drawingsForPane(state: WorkspaceState, pane: PaneState): Drawing[] {
  return state.drawings.filter(
    (d) => d.paneId === pane.id || (state.sync.drawings && pane.instrument !== null && d.instrument === pane.instrument),
  );
}

function updatePanes(state: WorkspaceState, pane: number, synced: boolean, change: (p: PaneState) => PaneState): PaneState[] {
  const shown = layoutOf(state).cells.length;
  return state.panes.map((p, i) => (i === pane || (synced && i < shown) ? change(p) : p));
}

function withPane(state: WorkspaceState, pane: number, change: (p: PaneState) => PaneState): WorkspaceState {
  return { ...state, panes: state.panes.map((p, i) => (i === pane ? change(p) : p)) };
}

/** Adds a local change to the undo history (and forgets what was undone). */
function recorded(state: WorkspaceState, op: DrawingOp): WorkspaceState['history'] {
  return { past: [...state.history.past, op].slice(-HISTORY_LIMIT), future: [] };
}

/** The drawings after applying `op` forward (`redo`) or backward (`undo`). */
function applyOp(drawings: readonly Drawing[], op: DrawingOp, direction: 'undo' | 'redo'): Drawing[] {
  const without = (ids: Set<string>) => drawings.filter((d) => !ids.has(d.id));
  switch (op.kind) {
    case 'add':
      return direction === 'redo' ? [...without(new Set([op.drawing.id])), op.drawing] : without(new Set([op.drawing.id]));
    case 'delete':
      return direction === 'undo' ? [...without(new Set([op.drawing.id])), op.drawing] : without(new Set([op.drawing.id]));
    case 'update': {
      const next = direction === 'undo' ? op.before : op.after;
      return drawings.some((d) => d.id === next.id) ? drawings.map((d) => (d.id === next.id ? next : d)) : [...drawings, next];
    }
    case 'clear': {
      const ids = new Set(op.drawings.map((d) => d.id));
      return direction === 'undo' ? [...without(ids), ...op.drawings] : without(ids);
    }
  }
}

export function workspaceReducer(state: WorkspaceState, action: WorkspaceAction): WorkspaceState {
  switch (action.type) {
    case 'layout': {
      const layout = layoutById(action.id);
      const source = state.panes[state.active];
      // Panes the new layout reveals for the first time copy the active pane.
      const panes = state.panes.map((p, i) =>
        i < layout.cells.length && p.instrument === null && source !== undefined
          ? { ...p, instrument: source.instrument, timeframe: source.timeframe }
          : p,
      );
      return {
        ...state,
        layoutId: layout.id,
        panes,
        active: Math.min(state.active, layout.cells.length - 1),
        cols: evenTracks(layout.cols),
        rows: evenTracks(layout.rows),
      };
    }
    case 'activate':
      if (action.pane < 0 || action.pane >= layoutOf(state).cells.length) return state;
      return { ...state, active: action.pane };
    case 'series': {
      let panes = state.panes;
      const { instrument, timeframe } = action;
      if (instrument !== undefined) {
        panes = updatePanes({ ...state, panes }, action.pane, state.sync.symbol, (p) => ({ ...p, instrument }));
      }
      if (timeframe !== undefined) {
        panes = updatePanes({ ...state, panes }, action.pane, state.sync.timeframe, (p) => ({ ...p, timeframe }));
      }
      return { ...state, panes };
    }
    case 'data': {
      const first = action.available[0];
      if (first === undefined) return state;
      const known = new Set([...action.available.map((a) => a.instrument), ...(action.keep ?? [])]);
      let changed = false;
      const panes = state.panes.map((p) => {
        if (p.instrument !== null && known.has(p.instrument)) {
          if (p.timeframe !== null) return p;
          const timeframe = action.available.find((a) => a.instrument === p.instrument)?.timeframe ?? null;
          if (timeframe === null) return p;
          changed = true;
          return { ...p, timeframe };
        }
        changed = true;
        return { ...p, instrument: first.instrument, timeframe: first.timeframe };
      });
      // Live data refreshes the catalog every second: an unchanged workspace stays the same object.
      if (!changed) return state;
      const ids = new Set(panes.map((p) => p.id));
      return { ...state, panes, drawings: state.drawings.filter((d) => ids.has(d.paneId)) };
    }
    case 'sync': {
      const sync = { ...state.sync, [action.key]: action.on };
      const source = state.panes[state.active];
      let next: WorkspaceState = { ...state, sync };
      // Turning symbol or timeframe sync on aligns every pane with the active one at once.
      if (action.on && source !== undefined && (action.key === 'symbol' || action.key === 'timeframe')) {
        const shown = layoutOf(state).cells.length;
        next = {
          ...next,
          panes: state.panes.map((p, i) =>
            i < shown
              ? action.key === 'symbol'
                ? { ...p, instrument: source.instrument }
                : { ...p, timeframe: source.timeframe }
              : p,
          ),
        };
      }
      return next;
    }
    case 'resize':
      return { ...state, [action.axis]: resizeTracks(state[action.axis], action.index, action.delta) };
    case 'indicators':
      return withPane(state, action.pane, (p) => ({ ...p, indicators: [...action.ids] }));
    case 'add-indicator':
      return withPane(state, action.pane, (p) => ({ ...p, indicators: [...p.indicators, action.id] }));
    case 'remove-indicator':
      return withPane(state, action.pane, (p) => {
        const at = p.indicators.lastIndexOf(action.id);
        return at < 0 ? p : { ...p, indicators: p.indicators.filter((_, i) => i !== at) };
      });
    case 'tool': {
      // Drawing while drawings are hidden would place one nobody sees: picking a drawing tool shows them.
      const draws = action.tool !== null && action.tool !== 'zoom' && action.tool !== 'ruler';
      const drawingPrefs = draws && state.drawingPrefs.hidden ? { ...state.drawingPrefs, hidden: false } : state.drawingPrefs;
      return { ...state, tool: action.tool, selectedDrawing: null, drawingPrefs };
    }
    case 'draw':
      return {
        ...state,
        drawings: [...state.drawings, action.drawing],
        selectedDrawing: state.drawingPrefs.keep ? null : action.drawing.id,
        tool: state.drawingPrefs.keep ? state.tool : null,
        history: recorded(state, { kind: 'add', drawing: action.drawing }),
      };
    case 'update-drawing': {
      const before = state.drawings.find((d) => d.id === action.drawing.id);
      if (before === undefined || state.drawingPrefs.locked) return state;
      return {
        ...state,
        drawings: state.drawings.map((d) => (d.id === action.drawing.id ? action.drawing : d)),
        history: recorded(state, { kind: 'update', before, after: action.drawing }),
      };
    }
    case 'delete-drawing': {
      const gone = state.drawings.find((d) => d.id === action.id);
      if (gone === undefined) return state;
      return {
        ...state,
        drawings: state.drawings.filter((d) => d.id !== action.id),
        selectedDrawing: state.selectedDrawing === action.id ? null : state.selectedDrawing,
        history: recorded(state, { kind: 'delete', drawing: gone }),
      };
    }
    case 'chart-type':
      return withPane(state, action.pane, (p) => ({ ...p, chartType: action.chartType }));
    case 'compare':
      return withPane(state, action.pane, (p) => {
        const has = p.compare.includes(action.instrument);
        if (has === action.on || action.instrument === p.instrument) return p;
        return { ...p, compare: action.on ? [...p.compare, action.instrument] : p.compare.filter((c) => c !== action.instrument) };
      });
    case 'drawing-pref':
      return {
        ...state,
        drawingPrefs: { ...state.drawingPrefs, [action.key]: action.on },
        selectedDrawing: action.key === 'hidden' && action.on ? null : state.selectedDrawing,
      };
    case 'undo':
    case 'redo': {
      const from = action.type === 'undo' ? state.history.past : state.history.future;
      const op = from.at(-1);
      if (op === undefined) return state;
      const rest = from.slice(0, -1);
      const drawings = applyOp(state.drawings, op, action.type);
      const present = new Set(drawings.map((d) => d.id));
      return {
        ...state,
        drawings,
        selectedDrawing: state.selectedDrawing !== null && present.has(state.selectedDrawing) ? state.selectedDrawing : null,
        history:
          action.type === 'undo'
            ? { past: rest, future: [...state.history.future, op] }
            : { past: [...state.history.past, op], future: rest },
      };
    }
    case 'select-drawing':
      return { ...state, selectedDrawing: action.id };
    case 'merge-drawings': {
      if (action.upsert.length === 0 && action.remove.length === 0) return state;
      const removed = new Set(action.remove);
      const incoming = new Map(action.upsert.map((d) => [d.id, d]));
      const drawings = state.drawings.filter((d) => !removed.has(d.id)).map((d) => incoming.get(d.id) ?? d);
      const present = new Set(drawings.map((d) => d.id));
      for (const d of action.upsert) if (!present.has(d.id) && !removed.has(d.id)) drawings.push(d);
      return {
        ...state,
        drawings,
        selectedDrawing: state.selectedDrawing !== null && removed.has(state.selectedDrawing) ? null : state.selectedDrawing,
      };
    }
    case 'clear-drawings': {
      const { paneId } = action;
      // Room drawings belong to the room's document: they are deleted one by one, by co-editors.
      const keep = (d: Drawing) => d.room !== undefined || (paneId !== undefined && d.paneId !== paneId);
      const cleared = state.drawings.filter((d) => !keep(d));
      if (cleared.length === 0) return state.selectedDrawing === null ? state : { ...state, selectedDrawing: null };
      return {
        ...state,
        drawings: state.drawings.filter(keep),
        selectedDrawing: null,
        history: recorded(state, { kind: 'clear', drawings: cleared }),
      };
    }
  }
}
