import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';

import type { Drawing } from '../drawings/model.ts';
import { initialWorkspace, workspaceReducer, type WorkspaceState } from '../workspace/state.ts';
import { DrawingSync, parseShared, shareOf } from './drawingSync.ts';

/** One browser: its workspace state, its copy of the shared document and the binding between them. */
class Browser {
  state: WorkspaceState = initialWorkspace();
  readonly doc = new Y.Doc();
  readonly sync: DrawingSync;
  writable = true;

  skipped = 0;

  constructor(
    readonly room: string,
    limit?: number,
  ) {
    this.sync = new DrawingSync(this.doc.getMap('drawings'), {
      select: (d) => d.room === room,
      materialize: (s) => ({ id: s.id, kind: s.kind, anchors: s.anchors, instrument: s.chart, paneId: 'p0', room, ...(s.text === undefined ? {} : { text: s.text }) }),
      apply: (change) => this.dispatch({ type: 'merge-drawings', upsert: change.upsert, remove: change.remove }, false),
      writable: () => this.writable,
      keepPane: false,
      ...(limit === undefined ? {} : { limit, onSkipped: (count) => (this.skipped = count) }),
    });
  }

  /** A reducer step, then (like the React effect) a push of the new drawings. */
  dispatch(action: Parameters<typeof workspaceReducer>[1], push = true): void {
    this.state = workspaceReducer(this.state, action);
    if (push) this.sync.push(this.state.drawings);
  }

  /** Re-runs the effect for the current state (after remote changes landed). */
  settle(): void {
    this.sync.push(this.state.drawings);
  }

  ids(): string[] {
    return this.state.drawings.map((d) => d.id).sort();
  }
}

/** Connects two documents the way the server relays updates (both directions, immediately). */
function link(a: Y.Doc, b: Y.Doc): () => void {
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
  const ab = (update: Uint8Array, origin: unknown) => origin !== 'remote' && Y.applyUpdate(b, update, 'remote');
  const ba = (update: Uint8Array, origin: unknown) => origin !== 'remote' && Y.applyUpdate(a, update, 'remote');
  a.on('update', ab);
  b.on('update', ba);
  return () => {
    a.off('update', ab);
    b.off('update', ba);
  };
}

const trend = (id: string, price = 100): Drawing => ({
  id,
  kind: 'trendline',
  anchors: [
    { time: 1_700_000_000_000, price },
    { time: 1_700_003_600_000, price: price + 5 },
  ],
  paneId: 'p0',
  instrument: 'BTCUSDT@binance',
  room: 'r1',
});

describe('DrawingSync', () => {
  it('shares drawings, edits and deletions between two browsers', () => {
    const a = new Browser('r1');
    const b = new Browser('r1');
    link(a.doc, b.doc);
    a.dispatch({ type: 'draw', drawing: trend('t1') });
    b.settle();
    expect(b.ids()).toEqual(['t1']);
    expect(b.state.drawings[0]?.anchors[1]?.price).toBe(105);

    b.dispatch({ type: 'update-drawing', drawing: { ...trend('t1', 120), text: 'moved' } });
    a.settle();
    expect(a.state.drawings[0]?.anchors[0]?.price).toBe(120);
    expect(a.state.drawings[0]?.text).toBe('moved');

    a.dispatch({ type: 'delete-drawing', id: 't1' });
    b.settle();
    expect(b.ids()).toEqual([]);
    expect(a.doc.getMap('drawings').size).toBe(0);
  });

  it('keeps both sides of concurrent offline drawing (flat map per id)', () => {
    const a = new Browser('r1');
    const b = new Browser('r1');
    a.dispatch({ type: 'draw', drawing: trend('ta') });
    a.dispatch({ type: 'draw', drawing: trend('tb') });
    b.dispatch({ type: 'draw', drawing: trend('tc') });
    link(a.doc, b.doc);
    a.settle();
    b.settle();
    expect(a.ids()).toEqual(['ta', 'tb', 'tc']);
    expect(b.ids()).toEqual(['ta', 'tb', 'tc']);
  });

  it('never mistakes a remote drawing not yet in the state for a local deletion', () => {
    const a = new Browser('r1');
    const b = new Browser('r1');
    link(a.doc, b.doc);
    // B's state is about to render without t1 (its effect runs late), while t1 arrives.
    const stale = b.state.drawings;
    a.dispatch({ type: 'draw', drawing: trend('t1') });
    b.sync.push(stale);
    expect(a.doc.getMap('drawings').has('t1')).toBe(true);
    b.settle();
    expect(b.ids()).toEqual(['t1']);
  });

  it('writes nothing for a viewer and ignores drawings of other rooms', () => {
    const editor = new Browser('r1');
    const viewer = new Browser('r1');
    viewer.writable = false;
    link(editor.doc, viewer.doc);
    viewer.dispatch({ type: 'draw', drawing: trend('mine') });
    editor.dispatch({ type: 'draw', drawing: { ...trend('elsewhere'), room: 'r2' } });
    expect(editor.doc.getMap('drawings').size).toBe(0);
    editor.dispatch({ type: 'draw', drawing: trend('shared') });
    viewer.settle();
    expect(viewer.ids()).toEqual(['mine', 'shared']);
  });

  it('takes a limited number of drawings from a room, and the rest as room frees up', () => {
    const map = new Y.Doc();
    for (let i = 0; i < 5; i += 1) map.getMap('drawings').set(`t${i}`, shareOf(trend(`t${i}`), false));
    const b = new Browser('r1', 3);
    link(map, b.doc);
    b.settle();
    expect(b.ids()).toHaveLength(3);
    expect(b.skipped).toBe(2);
    // The skipped ones stay in the document: they are not deleted for the others.
    expect(map.getMap('drawings').size).toBe(5);
    // A drawing that is shown can still change.
    const shown = b.ids()[0] ?? '';
    map.getMap('drawings').set(shown, shareOf(trend(shown, 7), false));
    expect(b.state.drawings.find((d) => d.id === shown)?.anchors[0]?.price).toBe(7);
    map.getMap('drawings').delete(shown);
    b.settle();
    expect(b.ids()).toHaveLength(3);
    expect(b.skipped).toBe(1);
    // The user's own deletion frees a place too.
    b.dispatch({ type: 'delete-drawing', id: b.ids()[0] ?? '' });
    b.settle();
    expect(b.ids()).toHaveLength(3);
    expect(b.skipped).toBe(0);
    expect(map.getMap('drawings').size).toBe(3);
  });

  it('refuses stored values that are not drawings', () => {
    expect(parseShared('x', { id: 'x', kind: 'trendline', chart: 'A'.repeat(1_000), anchors: trend('x').anchors })).toBeNull();
    expect(parseShared('x', { id: 'x', kind: 'trendline', chart: 'A@b', anchors: [{ time: 1, price: Number.NaN }] })).toBeNull();
    expect(parseShared('x', { id: 'y', kind: 'trendline', chart: 'A@b', anchors: [{ time: 1, price: 2 }] })).toBeNull();
    expect(parseShared('x', { id: 'x', kind: 'circle', chart: 'A@b', anchors: [{ time: 1, price: 2 }] })).toBeNull();
    const shared = shareOf({ ...trend('x'), text: 'n' }, true);
    expect(parseShared('x', JSON.parse(JSON.stringify(shared)))).toEqual(shared);
    expect(shared.pane).toBe('p0');
  });
});

describe('merge-drawings', () => {
  it('replaces by id, appends new ones, removes and clears a removed selection', () => {
    let state = initialWorkspace();
    state = workspaceReducer(state, { type: 'draw', drawing: trend('a') });
    state = workspaceReducer(state, { type: 'draw', drawing: trend('b') });
    state = workspaceReducer(state, { type: 'merge-drawings', upsert: [trend('a', 1), trend('c')], remove: ['b'] });
    expect(state.drawings.map((d) => [d.id, d.anchors[0]?.price])).toEqual([
      ['a', 1],
      ['c', 100],
    ]);
    expect(state.selectedDrawing).toBeNull();
  });

  it('leaves room drawings alone when the user clears drawings', () => {
    let state = initialWorkspace();
    state = workspaceReducer(state, { type: 'draw', drawing: trend('room') });
    const { room: _room, ...local } = trend('local');
    state = workspaceReducer(state, { type: 'draw', drawing: local });
    state = workspaceReducer(state, { type: 'clear-drawings' });
    expect(state.drawings.map((d) => d.id)).toEqual(['room']);
  });
});
