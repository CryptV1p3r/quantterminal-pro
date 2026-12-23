import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';

import { KeptList } from './keptList.ts';

interface Note {
  id: string;
  name: string;
}

/** A page with one list on a document of its own. */
function open(doc: Y.Doc = new Y.Doc()) {
  const seen: string[][] = [];
  const list = new KeptList<Note, Note>({
    store: (n) => n,
    parse: (id, value) => (typeof value === 'object' && value !== null && typeof (value as Note).name === 'string' ? { id, name: (value as Note).name } : null),
    materialize: (n) => n,
    compare: (a, b) => a.name.localeCompare(b.name),
    onChange: (items) => seen.push(items.map((n) => n.name)),
  });
  list.open(doc.getMap('notes'));
  return { doc, list, seen, names: () => list.items.map((n) => n.name) };
}

const copy = (doc: Y.Doc): Y.Doc => {
  const other = new Y.Doc();
  Y.applyUpdate(other, Y.encodeStateAsUpdate(doc));
  return other;
};

describe('a list kept in a shared document', () => {
  it('is sorted and comes back after a reload', () => {
    const first = open();
    first.list.set([
      { id: '2', name: 'Bands' },
      { id: '1', name: 'Averages' },
    ]);
    expect(first.names()).toEqual(['Averages', 'Bands']);
    expect(open(copy(first.doc)).names()).toEqual(['Averages', 'Bands']);
  });

  it('forgets for good what is deleted right after a reload', () => {
    const first = open();
    first.list.set([
      { id: '1', name: 'Averages' },
      { id: '2', name: 'Bands' },
    ]);
    const second = open(copy(first.doc));
    second.list.set(second.list.items.filter((n) => n.id !== '1'));
    expect(open(copy(second.doc)).names()).toEqual(['Bands']);
  });

  it('forgets what another device added and this one deleted', () => {
    const here = open();
    const there = open(copy(here.doc));
    there.list.set([{ id: '1', name: 'Averages' }]);
    Y.applyUpdate(here.doc, Y.encodeStateAsUpdate(there.doc));
    expect(here.names()).toEqual(['Averages']);
    here.list.set([]);
    Y.applyUpdate(there.doc, Y.encodeStateAsUpdate(here.doc));
    expect(there.names()).toEqual([]);
  });

  it('writes nothing when it only reads', () => {
    const doc = new Y.Doc();
    doc.getMap('notes').set('1', { id: '1', name: 'Averages', extra: 'from a newer version' });
    let writes = 0;
    doc.on('update', () => (writes += 1));
    expect(open(doc).names()).toEqual(['Averages']);
    expect(writes).toBe(0);
  });

  it('shows the records of the next document only, and leaves the first one alone', () => {
    const mine = open();
    mine.list.set([{ id: '1', name: 'Averages' }]);
    const theirs = new Y.Doc();
    theirs.getMap('notes').set('9', { id: '9', name: 'Ribbon' });
    mine.list.open(theirs.getMap('notes'));
    expect(mine.names()).toEqual(['Ribbon']);
    expect([...mine.doc.getMap('notes').keys()]).toEqual(['1']);
    expect([...theirs.getMap('notes').keys()]).toEqual(['9']);
  });
});
