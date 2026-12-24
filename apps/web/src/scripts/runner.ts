/**
 * Runs the scripts on the charts in a few workers. Each script on each series is one piece of
 * work: it runs at once when it is new or its settings changed, and again as bars arrive, no more
 * often than its own speed allows, always on the newest bars. The last result stays until the next
 * one is there.
 */

import type { ScriptOptions, ScriptRun, ScriptValue } from '@quantterminal/quant-wasm';
import type { NormalizedBar } from '@quantterminal/sdk';

import { priceDecimals } from '../chart/adapters.ts';
import { toBarArrays } from '../indicators/series.ts';
import { PALETTE } from '../ui/palette.ts';
import { barEnd } from '../workspace/barSpan.ts';
import type { RunRequest, RunResponse } from './protocol.ts';

/** A script to run on a series. */
export interface ScriptWant {
  /** Names the work: the series, the code and the inputs. */
  key: string;
  source: string;
  bars: readonly NormalizedBar[];
  inputs: Record<string, ScriptValue>;
  /** A replay lives at the end of its newest bar, not now. */
  replayed: boolean;
}

export interface ScriptResult {
  run: ScriptRun;
  /** Open time of the first bar it ran on. */
  from: number;
  /** Open time of the last one. */
  to: number;
  /** Older bars it was not run on. */
  left: number;
  /** How long it took. */
  ms: number;
  /** The code that ran. */
  source: string;
}

/** What a worker is asked and answers, as far as the runner cares: tests bring their own. */
export interface ScriptWorker {
  postMessage(message: RunRequest, transfer: Transferable[]): void;
  terminate(): void;
  onmessage: ((event: MessageEvent<RunResponse>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
}

/** A script runs on this many of the newest bars at most. */
export const MAX_BARS = 20_000;
/** The first bar moves in steps, so that one more bar does not move what a script counted from it. */
const WINDOW_STEP = 5_000;
export const windowStart = (count: number): number => Math.max(0, Math.ceil((count - MAX_BARS) / WINDOW_STEP) * WINDOW_STEP);

/** Runs on new bars leave the processor this many times as long as a run takes, and at least the pause. */
const REST = 3;
const PAUSE_MS = 700;
/** A run nobody waits for any more is stopped after this long when its worker is needed. */
const ABANDON_MS = 400;
/** Results kept for series the user may come back to. */
const KEPT = 8;

/** Markets that keep New York time, and Chicago for the futures there. */
const zoneOf = (bar: NormalizedBar): string => {
  if (bar.asset_class === 'EQUITY' || bar.asset_class === 'OPTIONS') return 'America/New_York';
  return bar.asset_class === 'FUTURES' && /^(cme|cbot|nymex|comex)/.test(bar.venue) ? 'America/Chicago' : 'UTC';
};

interface Work {
  want: ScriptWant;
  wanted: boolean;
  result: ScriptResult | null;
  error: string | null;
  /** What the newest run, finished or under way, was given. */
  given: { first: NormalizedBar; last: NormalizedBar; count: number } | null;
  seat: Seat | null;
  /** Not before this time (`performance.now()`). */
  readyAt: number;
}

interface Seat {
  worker: ScriptWorker;
  work: Work | null;
  id: number;
  since: number;
}

const sameBar = (a: NormalizedBar, b: NormalizedBar): boolean => a === b || (a.ts_open === b.ts_open && a.close === b.close && a.high === b.high && a.low === b.low && a.volume === b.volume && a.open === b.open);

const colorOf = (hex: string): number => Number.parseInt(`${hex.slice(1)}ff`, 16);

export class ScriptRunner {
  private readonly works = new Map<string, Work>();
  private readonly seats: Seat[] = [];
  private readonly listeners = new Set<() => void>();
  private nextId = 1;
  private count = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly spawn: () => ScriptWorker,
    private readonly places = 3,
  ) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Changes when a result or an error arrived. */
  version = (): number => this.count;

  /** Sets what is on the charts now. */
  want(wants: readonly ScriptWant[]): void {
    for (const work of this.works.values()) work.wanted = false;
    for (const want of wants) {
      const work = this.works.get(want.key);
      if (work === undefined) {
        this.works.set(want.key, { want, wanted: true, result: null, error: null, given: null, seat: null, readyAt: 0 });
        continue;
      }
      // Used last: kept longest.
      this.works.delete(want.key);
      this.works.set(want.key, work);
      // A replay that steps back must not show what comes after it any longer than it takes to run.
      if ((want.bars.at(-1)?.ts_open ?? 0) < (work.want.bars.at(-1)?.ts_open ?? 0)) work.readyAt = 0;
      work.want = want;
      work.wanted = true;
    }
    const idle = [...this.works].filter(([, w]) => !w.wanted && w.seat === null);
    for (const [key, work] of idle) if (work.result === null) this.works.delete(key);
    for (const [key] of idle.slice(0, Math.max(0, idle.length - KEPT))) this.works.delete(key);
    this.pump();
  }

  result(key: string): ScriptResult | null {
    return this.works.get(key)?.result ?? null;
  }

  /** Why a script could not be run at all, which is not the script's own fault. */
  error(key: string): string | null {
    return this.works.get(key)?.error ?? null;
  }

  dispose(): void {
    clearTimeout(this.timer);
    for (const seat of this.seats) seat.worker.terminate();
    this.seats.length = 0;
    this.works.clear();
    this.listeners.clear();
  }

  private pump(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const now = performance.now();
    const due = [...this.works.values()].filter((w) => w.wanted && w.seat === null && this.stale(w));
    // What has nothing on the chart yet goes first.
    due.sort((a, b) => Number(a.result !== null) - Number(b.result !== null));
    let next = Number.POSITIVE_INFINITY;
    for (const work of due) {
      if (work.readyAt > now) {
        next = Math.min(next, work.readyAt);
        continue;
      }
      const seat = this.seat(now);
      // Every worker is busy: the next answer comes back here.
      if (seat === null) {
        if (this.seats.some((s) => s.work?.wanted === false)) next = Math.min(next, now + ABANDON_MS);
        break;
      }
      this.start(work, seat, now);
    }
    if (next !== Number.POSITIVE_INFINITY) this.timer = setTimeout(() => this.pump(), Math.max(0, next - now));
  }

  private stale({ want, given }: Work): boolean {
    const first = want.bars[windowStart(want.bars.length)];
    const last = want.bars.at(-1);
    if (first === undefined || last === undefined) return false;
    return given === null || given.count !== want.bars.length - windowStart(want.bars.length) || given.first.ts_open !== first.ts_open || !sameBar(given.last, last);
  }

  /** A worker without work, a new one, or one whose work nobody waits for. */
  private seat(now: number): Seat | null {
    const free = this.seats.find((s) => s.work === null);
    if (free !== undefined) return free;
    if (this.seats.length < this.places) return this.open();
    const idle = this.seats.find((s) => s.work?.wanted === false && now - s.since > ABANDON_MS);
    if (idle === undefined) return null;
    this.close(idle);
    return this.open();
  }

  private open(): Seat {
    const seat: Seat = { worker: this.spawn(), work: null, id: 0, since: 0 };
    seat.worker.onmessage = ({ data }) => this.finish(seat, data);
    // The engine itself gave up (out of memory): the next run gets a new worker.
    seat.worker.onerror = (event) => {
      const { work } = seat;
      this.close(seat);
      if (work !== null) this.fail(work, event.message === '' ? 'The browser stopped this script, most likely because it ran out of memory.' : event.message);
    };
    this.seats.push(seat);
    return seat;
  }

  private close(seat: Seat): void {
    seat.worker.terminate();
    if (seat.work !== null) {
      seat.work.seat = null;
      seat.work.given = null;
      seat.work = null;
    }
    this.seats.splice(this.seats.indexOf(seat), 1);
  }

  private start(work: Work, seat: Seat, now: number): void {
    const { want } = work;
    const left = windowStart(want.bars.length);
    const bars = left === 0 ? want.bars : want.bars.slice(left);
    const [first, last] = [bars[0], bars.at(-1)];
    if (first === undefined || last === undefined) return;
    work.given = { first, last, count: bars.length };
    work.seat = seat;
    seat.work = work;
    seat.id = this.nextId++;
    seat.since = now;
    const columns = toBarArrays(bars);
    const { open, high, low, close, volume } = columns;
    const tsOpenMs = columns.tsOpenMs ?? new Float64Array();
    const options: ScriptOptions = {
      symbol: last.symbol,
      venue: last.venue,
      asset_class: last.asset_class,
      timeframe: last.timeframe,
      timezone: zoneOf(last),
      mintick: 10 ** -priceDecimals(bars),
      inputs: want.inputs,
      now: want.replayed ? barEnd(last.ts_open, last.timeframe) - 1 : Date.now(),
      foreground: colorOf(PALETTE.ink),
      background: colorOf(PALETTE.panel),
    };
    const buffers = [open, high, low, close, volume, tsOpenMs].map((column) => (column as Float64Array).buffer as ArrayBuffer);
    seat.worker.postMessage({ id: seat.id, source: want.source, bars: { tsOpenMs, open, high, low, close, volume }, options }, buffers);
  }

  private finish(seat: Seat, answer: RunResponse): void {
    const { work } = seat;
    if (work === null || answer.id !== seat.id) return;
    seat.work = null;
    work.seat = null;
    if (!answer.ok) {
      this.fail(work, answer.error);
      return;
    }
    const { given } = work;
    work.error = null;
    if (given !== null) work.result = { run: answer.run, from: given.first.ts_open, to: given.last.ts_open, left: windowStart(work.want.bars.length), ms: answer.ms, source: work.want.source };
    work.readyAt = performance.now() + Math.max(PAUSE_MS, answer.ms * REST);
    this.emit();
    this.pump();
  }

  private fail(work: Work, error: string): void {
    work.error = error;
    // Not again until something changes: the same bars would fail the same way.
    work.readyAt = performance.now() + 5_000;
    this.emit();
    this.pump();
  }

  private emit(): void {
    this.count += 1;
    for (const listener of this.listeners) listener();
  }
}

/** A runner on the app's own worker. */
export const createRunner = (): ScriptRunner =>
  new ScriptRunner(
    () => new Worker(new URL('./worker.ts', import.meta.url), { type: 'module', name: 'scripts' }) as unknown as ScriptWorker,
    Math.min(3, Math.max(1, (navigator.hardwareConcurrency || 2) - 1)),
  );
