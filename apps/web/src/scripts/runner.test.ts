import type { ScriptRun } from '@quantterminal/quant-wasm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RunRequest, RunResponse } from './protocol.ts';
import { MAX_BARS, ScriptRunner, windowStart, type ScriptWant, type ScriptWorker } from './runner.ts';
import { MINUTE, waves } from './testing.ts';

/** A worker the test answers for. */
class Hands implements ScriptWorker {
  asked: RunRequest[] = [];
  gone = false;
  onmessage: ScriptWorker['onmessage'] = null;
  onerror: ScriptWorker['onerror'] = null;
  postMessage(message: RunRequest): void {
    this.asked.push(message);
  }
  terminate(): void {
    this.gone = true;
  }
  get last(): RunRequest {
    const request = this.asked.at(-1);
    if (request === undefined) throw new Error('nothing was asked');
    return request;
  }
  answer(ms = 10, id = this.last.id): void {
    this.onmessage?.({ data: { id, ok: true, run: { bars: this.last.bars.close.length } as ScriptRun, ms } } as MessageEvent<RunResponse>);
  }
  refuse(error: string): void {
    this.onmessage?.({ data: { id: this.last.id, ok: false, error } } as MessageEvent<RunResponse>);
  }
}

const bars = waves(300);
const want = (key: string, over: Partial<ScriptWant> = {}): ScriptWant => ({ key, source: `// ${key}`, bars, inputs: {}, replayed: false, ...over });

let hands: Hands[] = [];
let runner: ScriptRunner;
beforeEach(() => {
  vi.useFakeTimers();
  hands = [];
  runner = new ScriptRunner(() => {
    const worker = new Hands();
    hands.push(worker);
    return worker;
  }, 2);
});
afterEach(() => {
  runner.dispose();
  vi.useRealTimers();
});
const hand = (i: number): Hands => {
  const worker = hands[i];
  if (worker === undefined) throw new Error(`no worker ${i}`);
  return worker;
};

describe('ScriptRunner', () => {
  it('runs a script once per series and settings, and keeps the result', () => {
    const heard = vi.fn();
    runner.subscribe(heard);
    runner.want([want('a')]);
    expect(hand(0).last).toMatchObject({ source: '// a', options: { symbol: 'BTCUSDT', venue: 'binance', timeframe: '1m', timezone: 'UTC' } });
    expect(hand(0).last.bars.close).toHaveLength(300);
    expect(runner.result('a')).toBeNull();
    hand(0).answer(12);
    expect(heard).toHaveBeenCalledTimes(1);
    expect(runner.result('a')).toMatchObject({ from: bars[0]?.ts_open, to: bars.at(-1)?.ts_open, left: 0, ms: 12, source: '// a' });
    // The same bars again are no work.
    runner.want([want('a')]);
    vi.advanceTimersByTime(60_000);
    expect(hands).toHaveLength(1);
    expect(hand(0).asked).toHaveLength(1);
  });

  it('runs again on new bars, but leaves the processor alone in between', () => {
    runner.want([want('a')]);
    hand(0).answer(500);
    const more = [...bars, ...waves(1, (bars.at(-1)?.ts_open ?? 0) + MINUTE)];
    runner.want([want('a', { bars: more })]);
    vi.advanceTimersByTime(1400);
    expect(hand(0).asked).toHaveLength(1);
    // What came in the meantime is not run one by one: only the newest state counts.
    const ticked = [...more.slice(0, -1), { ...(more.at(-1) as (typeof more)[number]), close: 123 }];
    runner.want([want('a', { bars: ticked })]);
    vi.advanceTimersByTime(200);
    expect(hand(0).asked).toHaveLength(2);
    expect(hand(0).last.bars.close[300]).toBe(123);
    // The old result stays on the chart until the next one is there.
    expect(runner.result('a')?.run.bars).toBe(300);
    hand(0).answer();
    expect(runner.result('a')?.run.bars).toBe(301);
  });

  it('runs at once when a replay steps back', () => {
    runner.want([want('a', { replayed: true })]);
    expect(hand(0).last.options.now).toBe((bars.at(-1)?.ts_open ?? 0) + MINUTE - 1);
    hand(0).answer(1000);
    runner.want([want('a', { bars: bars.slice(0, 200), replayed: true })]);
    expect(hand(0).asked).toHaveLength(2);
  });

  it('shares its workers, new scripts before those that are on the chart already', () => {
    runner.want([want('a'), want('b'), want('c')]);
    expect(hands).toHaveLength(2);
    hand(0).answer();
    // `c` had to wait and takes the worker that is free.
    expect(hand(0).last.source).toBe('// c');
    hand(1).answer();
    hand(0).answer();
    expect(['a', 'b', 'c'].map((key) => runner.result(key)?.source)).toEqual(['// a', '// b', '// c']);
  });

  it('stops a run nobody waits for when its worker is needed', () => {
    runner.want([want('a'), want('b')]);
    runner.want([want('c')]);
    expect(hands).toHaveLength(2);
    vi.advanceTimersByTime(1000);
    expect(hands.filter((h) => h.gone)).toHaveLength(1);
    expect(hand(2).last.source).toBe('// c');
  });

  it('says why a script could not be run and starts over with new bars', () => {
    runner.want([want('a')]);
    hand(0).refuse('no memory');
    expect(runner.error('a')).toBe('no memory');
    // The same bars would fail again.
    vi.advanceTimersByTime(60_000);
    expect(hand(0).asked).toHaveLength(1);
    runner.want([want('a', { bars: bars.slice(1) })]);
    hand(0).answer();
    expect(runner.error('a')).toBeNull();
    expect(runner.result('a')?.run.bars).toBe(299);
  });

  it('replaces a worker that broke', () => {
    runner.want([want('a')]);
    hand(0).onerror?.({ message: '' } as ErrorEvent);
    expect(hand(0).gone).toBe(true);
    expect(runner.error('a')).toMatch(/more than the browser can give/);
    runner.want([want('b')]);
    expect(hand(1).last.source).toBe('// b');
  });

  it('gives the newest bars of a long series and moves their start in steps', () => {
    expect([100, MAX_BARS, MAX_BARS + 1, MAX_BARS + 5000, MAX_BARS + 5001].map(windowStart)).toEqual([0, 0, 5000, 5000, 10_000]);
    const long = waves(MAX_BARS + 10);
    runner.want([want('a', { bars: long })]);
    expect(hand(0).last.bars.close).toHaveLength(15_010);
    hand(0).answer();
    expect(runner.result('a')).toMatchObject({ from: long[5000]?.ts_open, left: 5000 });
  });

  it('keeps a few results for series the user may come back to', () => {
    for (let i = 0; i < 12; i++) {
      runner.want([want(`s${i}`)]);
      hands.find((h) => !h.gone && h.asked.at(-1)?.source === `// s${i}`)?.answer();
    }
    expect(runner.result('s11')).not.toBeNull();
    expect(runner.result('s6')).not.toBeNull();
    expect(runner.result('s0')).toBeNull();
  });

  it('trades futures and shares in the time of their market', () => {
    runner.want([want('es', { bars: bars.map((b) => ({ ...b, asset_class: 'FUTURES' as const, venue: 'cme' })) }), want('aapl', { bars: bars.map((b) => ({ ...b, asset_class: 'EQUITY' as const, venue: 'nasdaq' })) })]);
    expect([hand(0).last.options.timezone, hand(1).last.options.timezone]).toEqual(['America/Chicago', 'America/New_York']);
  });
});
