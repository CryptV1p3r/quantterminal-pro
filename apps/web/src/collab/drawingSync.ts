/**
 * Two-way binding between the workspace's drawings (React state) and a Yjs map of drawings
 * keyed by id, the shape both a chart room (`room:<id>`) and the offline workspace document
 * (`workspace:<user>`) use. A flat map keyed by drawing id is what lets two people (or two
 * devices merging after a day offline) add drawings at the same time without losing any: Yjs
 * resolves concurrent writes per key, so only two edits of the *same* drawing compete, and the
 * later one wins.
 *
 * Local changes are found by comparing each local snapshot with the previous one, never with
 * the map: a remote drawing that has reached the map but not yet the React state is therefore
 * never mistaken for a local deletion.
 */

import type * as Y from 'yjs';

import { DRAWING_KINDS, anchorBounds, type Anchor, type Drawing, type DrawingKind, type DrawingStyle, type PropValue } from '../drawings/model.ts';
import { readProps, readStyle } from '../drawings/stored.ts';

/** A drawing as it is stored in a shared document. */
export interface SharedDrawing {
  id: string;
  kind: DrawingKind;
  anchors: Anchor[];
  /** `symbol@venue`. */
  chart: string;
  text?: string;
  /** The pane it was drawn on (workspace documents only: a room has one chart). */
  pane?: string;
  style?: Partial<DrawingStyle>;
  props?: Record<string, PropValue>;
  locked?: boolean;
  hidden?: boolean;
}

export interface DrawingChange {
  upsert: Drawing[];
  remove: string[];
}

export interface DrawingSyncOptions {
  /** Which local drawings belong to this document. */
  select: (drawing: Drawing) => boolean;
  /** The local drawing for a stored one. */
  materialize: (shared: SharedDrawing) => Drawing;
  /** Applies remote changes to the local state. */
  apply: (change: DrawingChange) => void;
  /** Whether local changes may be written (a room viewer only reads). */
  writable: () => boolean;
  /** Whether stored drawings keep their pane (workspace) or not (room). */
  keepPane: boolean;
  /** The most drawings to take from a document that others write. */
  limit?: number;
  /** Hears how many are left out. */
  onSkipped?: (count: number) => void;
}

/** Drawings a page takes from a chart room. The OMS keeps to the same number (`MAX_ROOM_DRAWINGS`). */
export const MAX_ROOM_DRAWINGS = 2_000;

const KINDS = new Set<string>(DRAWING_KINDS);
const MAX_TEXT = 500;
const MAX_CHART = 200;

const finite = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

/** A stored value as a drawing, or `null` when it is not one (a stored value is untrusted). */
export function parseShared(id: string, value: unknown): SharedDrawing | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  if (v.id !== id || typeof v.kind !== 'string' || !KINDS.has(v.kind) || typeof v.chart !== 'string' || v.chart === '' || v.chart.length > MAX_CHART) return null;
  const [fewest, most] = anchorBounds(v.kind as DrawingKind);
  if (!Array.isArray(v.anchors) || v.anchors.length < fewest || v.anchors.length > most) return null;
  const anchors: Anchor[] = [];
  for (const a of v.anchors as unknown[]) {
    if (typeof a !== 'object' || a === null) return null;
    const { time, price } = a as { time?: unknown; price?: unknown };
    if (!finite(time) || !finite(price)) return null;
    anchors.push({ time, price });
  }
  const out: SharedDrawing = { id, kind: v.kind as DrawingKind, anchors, chart: v.chart };
  if (typeof v.text === 'string') out.text = v.text.slice(0, MAX_TEXT);
  if (typeof v.pane === 'string') out.pane = v.pane;
  const style = readStyle(v.style);
  if (style !== undefined) out.style = style;
  const props = readProps(out.kind, v.props);
  if (props !== undefined) out.props = props;
  if (v.locked === true) out.locked = true;
  if (v.hidden === true) out.hidden = true;
  return out;
}

/** The parts of a drawing beyond its place, as `materialize` hands them back. */
export const extrasOf = ({ text, style, props, locked, hidden }: Pick<Drawing, 'text' | 'style' | 'props' | 'locked' | 'hidden'>): Pick<Drawing, 'text' | 'style' | 'props' | 'locked' | 'hidden'> => ({
  ...(text === undefined ? {} : { text }),
  ...(style === undefined ? {} : { style }),
  ...(props === undefined ? {} : { props }),
  ...(locked === true ? { locked } : {}),
  ...(hidden === true ? { hidden } : {}),
});

/** The stored form of a local drawing. */
export function shareOf(drawing: Drawing, keepPane: boolean): SharedDrawing {
  const out: SharedDrawing = {
    id: drawing.id,
    kind: drawing.kind,
    anchors: drawing.anchors.map((a) => ({ time: a.time, price: a.price })),
    chart: drawing.instrument,
  };
  // The same key order as `parseShared`, so an unchanged drawing compares equal.
  const { text, ...rest } = extrasOf(drawing);
  if (text !== undefined) out.text = text;
  if (keepPane) out.pane = drawing.paneId;
  return Object.assign(out, rest);
}

/**
 * The same binding for any list of records keyed by `id` (drawings, alerts): local snapshots
 * diffed against the previous one, remote changes applied per key.
 */
export class MapSync<T extends { id: string }, S> {
  private readonly map: Y.Map<unknown>;
  private last = new Map<string, string>();
  private readonly observer: (event: Y.YMapEvent<unknown>, transaction: Y.Transaction) => void;
  private readonly origin = {};
  /** With a limit: the records shown here, and those left out for now. */
  private readonly taken = new Set<string>();
  private readonly skipped = new Set<string>();

  constructor(
    map: Y.Map<unknown>,
    private readonly codec: {
      select: (item: T) => boolean;
      store: (item: T) => S;
      parse: (id: string, value: unknown) => S | null;
      materialize: (stored: S) => T;
      apply: (change: { upsert: T[]; remove: string[] }) => void;
      writable: () => boolean;
      limit?: number | undefined;
      onSkipped?: ((count: number) => void) | undefined;
    },
  ) {
    this.map = map;
    this.observer = (event, transaction) => {
      if (transaction.origin === this.origin) return;
      this.applyKeys([...event.keysChanged]);
    };
    map.observe(this.observer);
  }

  /** Sends everything the document holds to the local state (on joining or opening it). */
  pull(): void {
    this.applyKeys([...this.map.keys()]);
  }

  private applyKeys(keys: readonly string[]): void {
    const change: { upsert: T[]; remove: string[] } = { upsert: [], remove: [] };
    const { limit = Infinity } = this.codec;
    const before = this.skipped.size;
    const take = (id: string) => {
      if (!this.taken.has(id) && this.taken.size >= limit && this.map.has(id)) return void this.skipped.add(id);
      const stored = this.map.has(id) ? this.codec.parse(id, this.map.get(id)) : null;
      this.skipped.delete(id);
      if (stored === null) {
        this.taken.delete(id);
        change.remove.push(id);
      } else {
        this.taken.add(id);
        change.upsert.push(this.codec.materialize(stored));
      }
    };
    for (const id of keys) take(id);
    for (const id of [...this.skipped]) {
      if (this.taken.size >= limit) break;
      take(id);
    }
    if (this.skipped.size !== before) this.codec.onSkipped?.(this.skipped.size);
    if (change.upsert.length > 0 || change.remove.length > 0) this.codec.apply(change);
  }

  /** Takes `items` as what the document holds, without writing: a list that applied its changes calls this, so that a record gone from its next `push` counts as deleted. */
  note(items: readonly T[]): void {
    this.last = new Map([...this.storedOf(items)].map(([id, s]) => [id, JSON.stringify(s)]));
  }

  private storedOf(items: readonly T[]): Map<string, S> {
    return new Map(items.filter((item) => this.codec.select(item)).map((item) => [item.id, this.codec.store(item)]));
  }

  /** Writes what changed locally since the previous call (an effect calls it on every change). */
  push(items: readonly T[]): void {
    const stored = this.storedOf(items);
    const current = new Map([...stored].map(([id, s]) => [id, JSON.stringify(s)]));
    const previous = this.last;
    this.last = current;
    for (const id of current.keys()) this.taken.add(id);
    let freed = false;
    for (const id of previous.keys()) if (!current.has(id)) freed = this.taken.delete(id) || freed;
    if (this.codec.writable()) this.write(stored, current, previous);
    if (freed && this.skipped.size > 0) this.applyKeys([]);
  }

  private write(stored: ReadonlyMap<string, S>, current: ReadonlyMap<string, string>, previous: ReadonlyMap<string, string>): void {
    const write = () => {
      for (const [id, key] of current) {
        if (previous.get(id) === key) continue;
        const existing = this.map.has(id) ? this.codec.parse(id, this.map.get(id)) : null;
        if (existing !== null && JSON.stringify(existing) === key) continue;
        this.map.set(id, stored.get(id));
      }
      for (const id of previous.keys()) if (!current.has(id) && this.map.has(id)) this.map.delete(id);
    };
    const doc = this.map.doc;
    if (doc === null) write();
    else doc.transact(write, this.origin);
  }

  destroy(): void {
    this.map.unobserve(this.observer);
  }
}

/** Drawings in a shared document. */
export class DrawingSync extends MapSync<Drawing, SharedDrawing> {
  constructor(map: Y.Map<unknown>, options: DrawingSyncOptions) {
    super(map, {
      select: options.select,
      store: (d) => shareOf(d, options.keepPane),
      parse: parseShared,
      materialize: options.materialize,
      apply: options.apply,
      writable: options.writable,
      limit: options.limit,
      onSkipped: options.onSkipped,
    });
  }
}
