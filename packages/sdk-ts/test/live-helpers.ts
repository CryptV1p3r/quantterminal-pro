/** Shared helpers of the live-feed tests: fixtures, fake timers and fake sockets. */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { LiveSocket, SocketFactory, SocketHandlers, Timers } from '../src/live/connection.ts';

const FIXTURES = fileURLToPath(new URL('../../../fixtures/live/', import.meta.url));

export function fixtureJson<T>(name: string): T {
  return JSON.parse(readFileSync(FIXTURES + name, 'utf8')) as T;
}

export interface RecordedFrame {
  recv_ms: number;
  frame: string;
}

export function fixtureFrames(name: string): RecordedFrame[] {
  return readFileSync(FIXTURES + name, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as RecordedFrame);
}

/** The recorded Hyperliquid BTC session's frames or candles as another coin would stream them (`xyz:XYZ100`). */
export function asHyperliquidCoin(json: string, coin: string): string {
  const quoted = JSON.stringify(coin);
  return json.replaceAll('"coin":"BTC"', `"coin":${quoted}`).replaceAll('"s":"BTC"', `"s":${quoted}`);
}

/** Deterministic timers: `advance` runs due callbacks in time order. */
export class FakeTimers implements Timers {
  private time: number;
  private seq = 0;
  private readonly pending = new Map<number, { at: number; fn: () => void }>();

  constructor(start = 1_800_000_000_000) {
    this.time = start;
  }

  now(): number {
    return this.time;
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const id = ++this.seq;
    this.pending.set(id, { at: this.time + Math.max(0, ms), fn });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.pending.delete(handle as number);
  }

  /** Moves the clock forward, running every callback that falls due. */
  advance(ms: number): void {
    const end = this.time + ms;
    for (;;) {
      let nextId = -1;
      let nextAt = Infinity;
      for (const [id, t] of this.pending) {
        if (t.at <= end && (t.at < nextAt || (t.at === nextAt && id < nextId))) {
          nextAt = t.at;
          nextId = id;
        }
      }
      if (nextId < 0) break;
      const task = this.pending.get(nextId) as { at: number; fn: () => void };
      this.pending.delete(nextId);
      this.time = Math.max(this.time, task.at);
      task.fn();
    }
    this.time = end;
  }

  get scheduled(): number {
    return this.pending.size;
  }
}

/** A socket the test drives by hand. */
export class FakeSocket implements LiveSocket {
  readonly sent: string[] = [];
  closed: { code: number | undefined; reason: string | undefined } | null = null;

  constructor(
    readonly url: string,
    readonly handlers: SocketHandlers,
  ) {}

  send(data: string): void {
    if (this.closed !== null) throw new Error('send on a closed socket');
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    if (this.closed !== null) return;
    this.closed = { code, reason };
  }

  /** Server side: open, push a frame, drop. */
  open(): void {
    this.handlers.open();
  }

  push(frame: string): void {
    this.handlers.message(frame);
  }

  drop(code = 1006, reason = ''): void {
    this.closed ??= { code, reason };
    this.handlers.close(code, reason);
  }
}

export function fakeSockets(): { factory: SocketFactory; sockets: FakeSocket[] } {
  const sockets: FakeSocket[] = [];
  return {
    sockets,
    factory: (url, handlers) => {
      const s = new FakeSocket(url, handlers);
      sockets.push(s);
      return s;
    },
  };
}
