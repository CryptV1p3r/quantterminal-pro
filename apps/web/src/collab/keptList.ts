/**
 * A list of records (scripts, saved layouts) kept in a shared document, one key per record. It
 * holds the list itself, not a copy that a render hands back later: only then is a record that
 * was read from the document and is missing from the next list known to be deleted.
 */

import type * as Y from 'yjs';

import { MapSync } from './drawingSync.ts';

export interface KeptListOptions<T, S> {
  /** The stored form of a record, with the key order `parse` gives. */
  store: (item: T) => S;
  /** A stored value as a record's stored form, or `null` when it is not one. */
  parse: (id: string, value: unknown) => S | null;
  materialize: (stored: S) => T;
  /** The order of the list. */
  compare: (a: T, b: T) => number;
  /** Hears every change, made here or elsewhere. */
  onChange: (items: readonly T[]) => void;
}

export class KeptList<T extends { id: string }, S> {
  private list: readonly T[] = [];
  private sync: MapSync<T, S> | null = null;

  constructor(private readonly options: KeptListOptions<T, S>) {}

  get items(): readonly T[] {
    return this.list;
  }

  /** Shows what `map` holds. Records of the document before it leave with that document. */
  open(map: Y.Map<unknown>): void {
    this.close();
    const { store, parse, materialize } = this.options;
    this.show([]);
    this.sync = new MapSync<T, S>(map, {
      select: () => true,
      store,
      parse,
      materialize,
      apply: ({ upsert, remove }) => {
        const incoming = new Set([...remove, ...upsert.map((item) => item.id)]);
        this.show([...this.list.filter((item) => !incoming.has(item.id)), ...upsert]);
        this.sync?.note(this.list);
      },
      writable: () => true,
    });
    this.sync.pull();
  }

  /** Stops writing and listening; the list stays as it is. */
  close(): void {
    this.sync?.destroy();
    this.sync = null;
  }

  /** The list as the user made it: written to the document, deletions too. */
  set(items: readonly T[]): void {
    this.show(items);
    this.sync?.push(this.list);
  }

  private show(items: readonly T[]): void {
    this.list = items.toSorted(this.options.compare);
    this.options.onChange(this.list);
  }
}
