/**
 * The workspace across reloads, and named layouts. What is on screen (layout, each chart's
 * symbol, interval, type, scale, indicators with their settings, compared symbols, sync switches
 * and chart settings) is written to local storage as it changes; a named layout is the same thing
 * with a name. Drawings are not part of it: they live in the offline workspace document, on the
 * instrument they were drawn on, whichever layout is open.
 *
 * Everything read back is checked field by field, so an old, edited or damaged entry gives
 * defaults for what cannot be read instead of a broken page.
 */

import { readChartSettings } from '../chart/settings.ts';
import { DEFAULT_SYNTHETIC, type SyntheticOptions } from '../chart/synthetic.ts';
import { CHART_TYPES, NORMAL_SCALE, SCALE_MODES, type ChartType, type PriceScale, type ScaleMode } from '../chart/types.ts';
import { readInstance } from '../indicators/instance.ts';
import { LAYOUTS, MAX_PANES, evenTracks, layoutById } from './layouts.ts';
import { SYNC_KEYS, emptyPane, initialWorkspace, type PaneState, type SavedWorkspace, type SyncSettings, type WorkspaceState } from './state.ts';

export const WORKSPACE_KEY = 'qt.workspace';
const VERSION = 1;
const MAX_INDICATORS = 64;

/** What of the workspace is saved. */
export function savedPart(state: WorkspaceState): SavedWorkspace {
  const { layoutId, panes, active, sync, cols, rows, settings, nextKey } = state;
  return { layoutId, panes, active, sync, cols, rows, settings, nextKey, drawingPrefs: { keep: state.drawingPrefs.keep, magnet: state.drawingPrefs.magnet } };
}

const record = (x: unknown): Record<string, unknown> => (typeof x === 'object' && x !== null ? (x as Record<string, unknown>) : {});
const text = (x: unknown): string | null => (typeof x === 'string' && x !== '' && x.length <= 128 ? x : null);
const instrument = (x: unknown): string | null => {
  const s = text(x);
  return s !== null && /^[^\s@]+@[a-z0-9][a-z0-9_.-]*$/.test(s) ? s : null;
};

function readScale(value: unknown): PriceScale {
  const v = record(value);
  return SCALE_MODES.includes(v.mode as ScaleMode) ? { mode: v.mode as ScaleMode, inverted: v.inverted === true } : NORMAL_SCALE;
}

function readSynthetic(value: unknown): SyntheticOptions {
  const v = record(value);
  const count = (x: unknown, fallback: number) => (typeof x === 'number' && Number.isInteger(x) && x >= 1 && x <= 50 ? x : fallback);
  return {
    step: typeof v.step === 'number' && Number.isFinite(v.step) && v.step > 0 ? v.step : null,
    lines: count(v.lines, DEFAULT_SYNTHETIC.lines),
    reversal: count(v.reversal, DEFAULT_SYNTHETIC.reversal),
  };
}

function readPane(value: unknown, i: number): PaneState {
  const v = record(value);
  const pane = emptyPane(i);
  const keys = new Set<string>();
  return {
    ...pane,
    instrument: instrument(v.instrument),
    timeframe: text(v.timeframe),
    indicators: (Array.isArray(v.indicators) ? v.indicators : []).slice(0, MAX_INDICATORS).flatMap((x) => {
      const read = readInstance(x);
      if (read === null || keys.has(read.key)) return [];
      keys.add(read.key);
      return [read];
    }),
    chartType: CHART_TYPES.includes(v.chartType as ChartType) ? (v.chartType as ChartType) : pane.chartType,
    synthetic: readSynthetic(v.synthetic),
    scale: readScale(v.scale),
    compare: (Array.isArray(v.compare) ? v.compare : []).flatMap((x) => instrument(x) ?? []).slice(0, 8),
  };
}

function readTracks(value: unknown, count: number): number[] {
  if (!Array.isArray(value) || value.length !== count || !value.every((x) => typeof x === 'number' && x > 0 && x <= 1)) return evenTracks(count);
  const sum = (value as number[]).reduce((a, b) => a + b, 0);
  return Math.abs(sum - 1) < 1e-6 ? (value as number[]) : evenTracks(count);
}

/** A stored workspace, or `null` when `value` is not one. */
export function readWorkspace(value: unknown): SavedWorkspace | null {
  const v = record(value);
  if (v.v !== VERSION || !Array.isArray(v.panes)) return null;
  const layout = LAYOUTS.find((l) => l.id === v.layoutId) ?? layoutById('1');
  const defaults = initialWorkspace();
  const panes = Array.from({ length: MAX_PANES }, (_, i) => readPane((v.panes as unknown[])[i], i));
  const sync = record(v.sync);
  // New indicators must not take a key that is already on a chart.
  const used = panes.flatMap((p) => p.indicators.map((x) => Number(/^i(\d+)$/.exec(x.key)?.[1] ?? 0)));
  const prefs = record(v.drawingPrefs);
  return {
    layoutId: layout.id,
    panes,
    active: typeof v.active === 'number' && Number.isInteger(v.active) && v.active >= 0 && v.active < layout.cells.length ? v.active : 0,
    sync: Object.fromEntries(SYNC_KEYS.map((k) => [k, typeof sync[k] === 'boolean' ? sync[k] : defaults.sync[k]])) as unknown as SyncSettings,
    cols: readTracks(v.cols, layout.cols),
    rows: readTracks(v.rows, layout.rows),
    settings: readChartSettings(v.settings),
    nextKey: Math.max(0, ...used) + 1,
    drawingPrefs: { keep: prefs.keep === true, magnet: prefs.magnet === true },
  };
}

/** The stored form of a workspace. Panes the layout hides keep nothing worth storing beyond their series. */
export const storedForm = (saved: SavedWorkspace): Record<string, unknown> => ({ v: VERSION, ...saved });

export function loadWorkspace(): WorkspaceState {
  const fresh = initialWorkspace();
  try {
    const raw = window.localStorage.getItem(WORKSPACE_KEY);
    const saved = raw === null ? null : readWorkspace(JSON.parse(raw));
    if (saved === null) return fresh;
    return { ...fresh, ...saved, drawingPrefs: { ...fresh.drawingPrefs, ...saved.drawingPrefs } };
  } catch {
    return fresh;
  }
}

export function saveWorkspace(state: WorkspaceState): void {
  try {
    window.localStorage.setItem(WORKSPACE_KEY, JSON.stringify(storedForm(savedPart(state))));
  } catch {
    // Storage unavailable or full: the workspace lasts for this page.
  }
}
