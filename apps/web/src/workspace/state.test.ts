import { describe, expect, it } from 'vitest';

import type { Drawing } from '../drawings/model.ts';
import { drawingsForPane, initialWorkspace, visiblePanes, workspaceReducer, type WorkspaceAction, type WorkspaceState } from './state.ts';

const run = (actions: WorkspaceAction[], state: WorkspaceState = initialWorkspace()) => actions.reduce(workspaceReducer, state);
const available = [
  { instrument: 'BTCUSDT@binance', timeframe: '1m' },
  { instrument: 'ETHUSDT@binance', timeframe: '1m' },
];

describe('workspace reducer', () => {
  it('fills panes from the data and copies the active pane into newly shown panes', () => {
    let s = run([{ type: 'data', available }]);
    expect(s.panes.every((p) => p.instrument === 'BTCUSDT@binance' && p.timeframe === '1m')).toBe(true);
    s = run([{ type: 'series', pane: 0, instrument: 'ETHUSDT@binance' }, { type: 'layout', id: '4' }], s);
    expect(visiblePanes(s)).toHaveLength(4);
    expect(s.cols).toEqual([0.5, 0.5]);
    expect(visiblePanes(s).map((p) => p.instrument)).toEqual(['ETHUSDT@binance', 'BTCUSDT@binance', 'BTCUSDT@binance', 'BTCUSDT@binance']);
  });

  it('keeps panes on live instruments still being backfilled, and returns the same state when nothing changes', () => {
    let s = run([{ type: 'data', available }, { type: 'series', pane: 0, instrument: 'SOLUSDT@binance', timeframe: '1s' }]);
    expect(run([{ type: 'data', available }], s).panes[0]?.instrument).toBe('BTCUSDT@binance');
    s = run([{ type: 'data', available, keep: ['SOLUSDT@binance'] }], s);
    expect(s.panes[0]).toMatchObject({ instrument: 'SOLUSDT@binance', timeframe: '1s' });
    expect(workspaceReducer(s, { type: 'data', available, keep: ['SOLUSDT@binance'] })).toBe(s);
  });

  it('applies symbol and timeframe changes to every visible pane only when synced', () => {
    let s = run([{ type: 'data', available }, { type: 'layout', id: '2v' }]);
    s = run([{ type: 'series', pane: 1, instrument: 'ETHUSDT@binance', timeframe: '5m' }], s);
    expect(visiblePanes(s).map((p) => `${p.instrument} ${p.timeframe}`)).toEqual(['BTCUSDT@binance 1m', 'ETHUSDT@binance 5m']);
    s = run([{ type: 'sync', key: 'timeframe', on: true }], s);
    expect(visiblePanes(s).map((p) => p.timeframe)).toEqual(['1m', '1m']);
    s = run([{ type: 'activate', pane: 1 }, { type: 'series', pane: 1, timeframe: '1h' }], s);
    expect(visiblePanes(s).map((p) => p.timeframe)).toEqual(['1h', '1h']);
    expect(s.panes[2]?.timeframe).toBe('1m');
    expect(visiblePanes(s).map((p) => p.instrument)).toEqual(['BTCUSDT@binance', 'ETHUSDT@binance']);
    s = run([{ type: 'sync', key: 'symbol', on: true }], s);
    expect(visiblePanes(s).map((p) => p.instrument)).toEqual(['ETHUSDT@binance', 'ETHUSDT@binance']);
  });

  it('keeps the active pane inside the layout and resizes tracks', () => {
    let s = run([{ type: 'layout', id: '16' }, { type: 'activate', pane: 15 }, { type: 'layout', id: '2v' }]);
    expect(s.active).toBe(1);
    expect(run([{ type: 'activate', pane: 5 }], s).active).toBe(1);
    s = run([{ type: 'resize', axis: 'cols', index: 0, delta: 0.2 }], s);
    expect(s.cols[0]).toBeCloseTo(0.7);
    expect(s.cols[1]).toBeCloseTo(0.3);
  });

  it('stacks indicators per pane', () => {
    const s = run([
      { type: 'indicators', pane: 0, ids: ['bbands'] },
      { type: 'add-indicator', pane: 0, id: 'rsi' },
      { type: 'add-indicator', pane: 0, id: 'rsi' },
    ]);
    const keys = s.panes[0]?.indicators.map((x) => x.key) ?? [];
    expect(new Set(keys).size).toBe(3);
    const after = run([{ type: 'remove-indicator', pane: 0, key: keys[1] ?? '' }], s);
    expect(after.panes[0]?.indicators.map((x) => [x.id, x.key])).toEqual([['bbands', keys[0]], ['rsi', keys[2]]]);
  });

  it('shares drawings between panes on the same instrument when drawings are synced', () => {
    const drawing: Drawing = { id: 'd1', kind: 'hline', anchors: [{ time: 0, price: 1 }], paneId: 'p0', instrument: 'BTCUSDT@binance' };
    let s = run([{ type: 'data', available }, { type: 'layout', id: '3v' }, { type: 'series', pane: 2, instrument: 'ETHUSDT@binance' }]);
    s = run([{ type: 'tool', tool: 'hline' }, { type: 'draw', drawing }], s);
    expect(s.tool).toBeNull();
    expect(s.selectedDrawing).toBe('d1');
    const shown = visiblePanes(s).map((p) => drawingsForPane(s, p).length);
    expect(shown).toEqual([1, 1, 0]);
    s = run([{ type: 'sync', key: 'drawings', on: false }], s);
    expect(visiblePanes(s).map((p) => drawingsForPane(s, p).length)).toEqual([1, 0, 0]);
    s = run([{ type: 'update-drawing', drawing: { ...drawing, anchors: [{ time: 0, price: 2 }] } }], s);
    expect(s.drawings[0]?.anchors[0]?.price).toBe(2);
    s = run([{ type: 'delete-drawing', id: 'd1' }], s);
    expect(s.drawings).toEqual([]);
    expect(s.selectedDrawing).toBeNull();
  });

  it('undoes and redoes everything a chart shows, drawings included, in order', () => {
    const drawing: Drawing = { id: 'd1', kind: 'hline', anchors: [{ time: 0, price: 1 }], paneId: 'p0', instrument: 'BTCUSDT@binance' };
    const steps: WorkspaceAction[] = [
      { type: 'chart-type', pane: 0, chartType: 'line' },
      { type: 'add-indicator', pane: 0, id: 'ema' },
      { type: 'update-indicator', pane: 0, key: 'i1', change: { params: { period: 50 } } },
      { type: 'draw', drawing },
      { type: 'scale', pane: 0, change: { inverted: true } },
      { type: 'compare', pane: 0, instrument: 'ETHUSDT@binance', on: true },
    ];
    const seen = [run([{ type: 'data', available }])];
    for (const step of steps) seen.push(workspaceReducer(seen.at(-1) as WorkspaceState, step));
    const shown = (s: WorkspaceState | undefined) => [s?.panes[0], s?.drawings];
    let s = seen.at(-1) as WorkspaceState;
    for (let i = steps.length - 1; i >= 0; i -= 1) {
      s = workspaceReducer(s, { type: 'undo' });
      expect(shown(s)).toEqual(shown(seen[i]));
    }
    expect(workspaceReducer(s, { type: 'undo' })).toBe(s);
    for (let i = 1; i <= steps.length; i += 1) {
      s = workspaceReducer(s, { type: 'redo' });
      expect(shown(s)).toEqual(shown(seen[i]));
    }
    // A new change forgets what was undone.
    s = run([{ type: 'undo' }, { type: 'chart-type', pane: 0, chartType: 'bars' }], s);
    expect(workspaceReducer(s, { type: 'redo' })).toBe(s);
  });

  it('copies, moves and restyles one of several copies of an indicator', () => {
    let s = run([
      { type: 'add-indicator', pane: 0, id: 'ema' },
      { type: 'add-indicator', pane: 0, id: 'rsi' },
      { type: 'update-indicator', pane: 0, key: 'i1', change: { params: { period: 50 } } },
      { type: 'duplicate-indicator', pane: 0, key: 'i1' },
    ]);
    const list = () => s.panes[0]?.indicators ?? [];
    expect(list().map((x) => [x.key, x.id, x.params.period])).toEqual([['i1', 'ema', 50], ['i3', 'ema', 50], ['i2', 'rsi', undefined]]);
    expect(new Set(list().map((x) => x.tint)).size).toBe(3);
    s = run([{ type: 'update-indicator', pane: 0, key: 'i3', change: { hidden: true } }, { type: 'move-indicator', pane: 0, key: 'i3', by: 1 }], s);
    expect(list().map((x) => [x.key, x.hidden])).toEqual([['i1', false], ['i2', false], ['i3', true]]);
    expect(run([{ type: 'move-indicator', pane: 0, key: 'i3', by: 1 }], s)).toBe(s);
    // A template replaces what is there, under keys of its own.
    s = run([{ type: 'apply-indicators', pane: 1, indicators: list() }], s);
    expect(s.panes[1]?.indicators.map((x) => x.key)).toEqual(['i4', 'i5', 'i6']);
  });

  it('takes a deleted script off every chart and keeps its alerts with the first copy', () => {
    const s = run([
      { type: 'add-indicator', pane: 0, id: 'script_a1' },
      { type: 'update-indicator', pane: 0, key: 'i1', change: { alerts: { Up: 'close' } } },
      { type: 'duplicate-indicator', pane: 0, key: 'i1' },
      { type: 'add-indicator', pane: 0, id: 'ema' },
      { type: 'add-indicator', pane: 3, id: 'script_a1' },
      { type: 'add-indicator', pane: 3, id: 'script_b2' },
    ]);
    expect(s.panes[0]?.indicators.map((x) => x.alerts)).toEqual([{ Up: 'close' }, undefined, undefined]);
    const rest = workspaceReducer(s, { type: 'drop-indicator', id: 'script_a1' });
    expect(rest.panes[0]?.indicators.map((x) => x.id)).toEqual(['ema']);
    expect(rest.panes[3]?.indicators.map((x) => x.id)).toEqual(['script_b2']);
    // Charts without it stay the very same.
    expect(rest.panes[1]).toBe(s.panes[1]);
  });

  it('leaves a brick size chosen by hand with the instrument it was chosen for', () => {
    const size = (s: WorkspaceState, pane = 0) => s.panes[pane]?.synthetic;
    let s = run([{ type: 'data', available }, { type: 'synthetic', pane: 0, change: { step: 25, lines: 2 } }]);
    s = run([{ type: 'series', pane: 0, instrument: s.panes[0]?.instrument ?? '', timeframe: '1h' }], s);
    expect(size(s)).toMatchObject({ step: 25, lines: 2 });
    expect(size(run([{ type: 'series', pane: 0, instrument: 'ETHUSDT@binance' }], s))).toMatchObject({ step: null, lines: 2 });
    // Turning symbol sync on moves the other charts too.
    let two = run([{ type: 'layout', id: '2v' }, { type: 'series', pane: 1, instrument: 'ETHUSDT@binance' }, { type: 'synthetic', pane: 1, change: { step: 5 } }], s);
    two = run([{ type: 'sync', key: 'symbol', on: true }], two);
    expect([size(two)?.step, size(two, 1)?.step]).toEqual([25, null]);
  });

  it('keeps locked drawings where they are and shows hidden ones when a drawing tool is picked', () => {
    const drawing: Drawing = { id: 'd1', kind: 'hline', anchors: [{ time: 0, price: 1 }], paneId: 'p0', instrument: 'BTCUSDT@binance' };
    let s = run([{ type: 'data', available }, { type: 'draw', drawing }, { type: 'drawing-pref', key: 'locked', on: true }]);
    expect(run([{ type: 'update-drawing', drawing: { ...drawing, anchors: [{ time: 0, price: 2 }] } }], s)).toBe(s);
    s = run([{ type: 'drawing-pref', key: 'hidden', on: true }], s);
    expect(s.selectedDrawing).toBeNull();
    expect(run([{ type: 'tool', tool: 'ruler' }], s).drawingPrefs.hidden).toBe(true);
    expect(run([{ type: 'tool', tool: 'trendline' }], s).drawingPrefs.hidden).toBe(false);
  });
});
