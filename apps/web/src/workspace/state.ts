/**
 * Workspace state: which layout is on screen, what each pane shows, which synchronizations are
 * on, the resizable tracks, the drawings, and the active drawing tool. One reducer owns it, so
 * every change (from the toolbar, the command palette, a pane or a keyboard shortcut) follows
 * the same synchronization rules.
 */

import type { Drawing, DrawingKind } from '../drawings/model.ts';
import { MAX_PANES, evenTracks, layoutById, resizeTracks, type Layout } from './layouts.ts';

/** What one pane charts. `instrument` is `symbol@venue`. */
export interface PaneState {
  id: string;
  instrument: string | null;
  timeframe: string | null;
  /** Catalog indicator ids, drawn in this order. */
  indicators: string[];
}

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
  tool: DrawingKind | null;
  selectedDrawing: string | null;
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
  | { type: 'tool'; tool: DrawingKind | null }
  | { type: 'draw'; drawing: Drawing }
  | { type: 'update-drawing'; drawing: Drawing }
  | { type: 'delete-drawing'; id: string }
  | { type: 'select-drawing'; id: string | null }
  | { type: 'clear-drawings'; paneId?: string }
  /** Drawings changed elsewhere (a room, another device): replace or add by id, remove by id. */
  | { type: 'merge-drawings'; upsert: readonly Drawing[]; remove: readonly string[] };

const emptyPane = (i: number): PaneState => ({ id: `p${i}`, instrument: null, timeframe: null, indicators: [] });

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
    case 'tool':
      return { ...state, tool: action.tool, selectedDrawing: null };
    case 'draw':
      return { ...state, drawings: [...state.drawings, action.drawing], selectedDrawing: action.drawing.id, tool: null };
    case 'update-drawing':
      return { ...state, drawings: state.drawings.map((d) => (d.id === action.drawing.id ? action.drawing : d)) };
    case 'delete-drawing':
      return {
        ...state,
        drawings: state.drawings.filter((d) => d.id !== action.id),
        selectedDrawing: state.selectedDrawing === action.id ? null : state.selectedDrawing,
      };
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
      return {
        ...state,
        // Room drawings belong to the room's document: they are deleted one by one, by co-editors.
        drawings: state.drawings.filter((d) => d.room !== undefined || (paneId !== undefined && d.paneId !== paneId)),
        selectedDrawing: null,
      };
    }
  }
}
