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
      { type: 'remove-indicator', pane: 0, id: 'rsi' },
    ]);
    expect(s.panes[0]?.indicators).toEqual(['bbands', 'rsi']);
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
});
