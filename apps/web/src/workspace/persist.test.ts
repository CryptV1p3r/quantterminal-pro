import { describe, expect, it } from 'vitest';

import { DEFAULT_CHART_SETTINGS, readChartSettings } from '../chart/settings.ts';
import { readWorkspace, savedPart, storedForm } from './persist.ts';
import { initialWorkspace, workspaceReducer, type WorkspaceAction, type WorkspaceState } from './state.ts';

const run = (actions: WorkspaceAction[], state: WorkspaceState = initialWorkspace()) => actions.reduce(workspaceReducer, state);
/** Through storage and back. */
const reload = (state: WorkspaceState) => readWorkspace(JSON.parse(JSON.stringify(storedForm(savedPart(state)))));

describe('saved workspaces', () => {
  it('come back as they were: layout, series, chart types, scales, indicators and colours', () => {
    const state = run([
      { type: 'data', available: [{ instrument: 'BTCUSDT@binance', timeframe: '1h' }] },
      { type: 'layout', id: '2v' },
      { type: 'series', pane: 1, instrument: 'xyz:SP500@hyperliquid', timeframe: '45m' },
      { type: 'resize', axis: 'cols', index: 0, delta: 0.1 },
      { type: 'chart-type', pane: 0, chartType: 'renko' },
      { type: 'synthetic', pane: 0, change: { step: 250 } },
      { type: 'scale', pane: 0, change: { mode: 'log', inverted: true } },
      { type: 'add-indicator', pane: 0, id: 'ema' },
      { type: 'update-indicator', pane: 0, key: 'i1', change: { params: { period: 50 }, styles: { value: { color: '#aabbcc' } } } },
      { type: 'compare', pane: 1, instrument: 'BTCUSDT@binance', on: true },
      { type: 'sync', key: 'dateRange', on: true },
      { type: 'settings', settings: { ...DEFAULT_CHART_SETTINGS, upColor: '#00ff00', grid: 'none' } },
      { type: 'drawing-pref', key: 'magnet', on: true },
      { type: 'activate', pane: 1 },
    ]);
    const saved = reload(state);
    expect(saved).toEqual(savedPart(state));
    // Restored over another workspace, new indicators get keys of their own.
    const restored = run([{ type: 'restore', saved: saved ?? savedPart(state) }, { type: 'add-indicator', pane: 0, id: 'ema' }]);
    expect(restored.panes[0]?.indicators.map((x) => x.key)).toEqual(['i1', 'i2']);
    expect(restored.panes[0]).toMatchObject({ chartType: 'renko', synthetic: { step: 250 }, scale: { mode: 'log', inverted: true } });
  });

  it('give defaults for whatever cannot be read', () => {
    for (const bad of [null, 'x', [], {}, { v: 2, panes: [] }, { v: 1 }]) expect(readWorkspace(bad)).toBeNull();
    const fresh = savedPart(initialWorkspace());
    expect(readWorkspace({ v: 1, panes: [] })).toEqual(fresh);
    const damaged = readWorkspace({
      v: 1,
      layoutId: 'nine-hundred',
      active: 12,
      cols: [0.9, 0.9],
      rows: 'x',
      sync: { crosshair: 'no', symbol: true },
      panes: [{ instrument: 'no venue', timeframe: 7, chartType: 'pie', scale: { mode: 'log2' }, synthetic: { step: -1, lines: 1e9 }, compare: ['A@b', 5, 'C'], indicators: [{ key: 'i1', id: 'ema' }, { key: 'i1', id: 'rsi' }, 4] }],
      settings: { upColor: 'green', marginTop: 4000, wicks: 1 },
    });
    expect(damaged).toMatchObject({ layoutId: '1', active: 0, cols: [1], rows: [1], settings: DEFAULT_CHART_SETTINGS, nextKey: 2 });
    expect(damaged?.sync).toEqual({ ...fresh.sync, symbol: true });
    expect(damaged?.panes[0]).toEqual({ ...fresh.panes[0], compare: ['A@b'], indicators: [{ key: 'i1', id: 'ema', params: {}, styles: {}, hidden: false, tint: 0 }] });
  });

  it('check every chart setting on its own', () => {
    expect(readChartSettings(undefined)).toEqual(DEFAULT_CHART_SETTINGS);
    expect(readChartSettings({ decimals: 3, countdown: false, background: '#ffffff', grid: 'vertical', marginRight: 20 })).toEqual({ ...DEFAULT_CHART_SETTINGS, decimals: 3, countdown: false, background: '#ffffff', grid: 'vertical', marginRight: 20 });
    expect(readChartSettings({ decimals: 2.5 }).decimals).toBeNull();
  });
});
