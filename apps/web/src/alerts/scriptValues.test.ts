import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ScriptResult, ScriptRunner, ScriptWant } from '../scripts/runner.ts';
import { loadCore, runOn, userScript, waves } from '../scripts/testing.ts';
import { ScriptValues } from './scriptValues.ts';

beforeAll(loadCore);

const bars = waves(80);
const BODY = 'plot(ta.sma(close, 5), "Average")\nplot(high, "Ahead", offset = 3)';
const source = `//@version=6\nindicator("Test", overlay = true)\n${BODY}\n`;
const book = new Map([['avg', userScript('avg', source)]]);

/** A runner that finishes what it was asked for when the test says so. */
class Later {
  wants: readonly ScriptWant[] = [];
  results = new Map<string, ScriptResult>();
  listeners = new Set<() => void>();
  disposed = false;
  want = (wants: readonly ScriptWant[]) => {
    this.wants = wants;
  };
  result = (key: string) => this.results.get(key) ?? null;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  dispose = () => {
    this.disposed = true;
  };
  /** Runs everything on the bars from place `from` on. */
  finish(from = 0): void {
    for (const want of this.wants) {
      const on = want.bars.slice(from);
      const { run } = runOn(on, BODY);
      this.results.set(want.key, { run, from: on[0]?.ts_open ?? 0, to: on.at(-1)?.ts_open ?? 0, left: from, ms: 1, source: want.source });
    }
    for (const listener of this.listeners) listener();
  }
}

let runner: Later;
let ran: ReturnType<typeof vi.fn<() => void>>;
let values: ScriptValues;
beforeEach(() => {
  runner = new Later();
  ran = vi.fn<() => void>();
  values = new ScriptValues(() => runner as unknown as ScriptRunner, ran);
});

describe('ScriptValues', () => {
  it('has nothing until the script has run, then its lines over the bars asked for', () => {
    expect(values.outputs('script_avg', {}, bars, true, book)).toBeNull();
    values.run();
    expect(runner.wants).toHaveLength(1);
    // It ran on the newest bars only: the ones before have no value.
    runner.finish(20);
    expect(ran).toHaveBeenCalledTimes(1);
    const outputs = values.outputs('script_avg', {}, bars, true, book);
    expect(outputs?.map((o) => [o.name, o.offset])).toEqual([['Average', 0], ['Ahead', 3]]);
    const average = outputs?.[0]?.values;
    expect(average).toHaveLength(80);
    expect(average?.[19]).toBeNaN();
    const mean = bars.slice(75).reduce((sum, b) => sum + b.close, 0) / 5;
    expect(average?.[79]).toBeCloseTo(mean, 10);
    // The same answer again costs nothing.
    expect(values.outputs('script_avg', {}, bars, true, book)).toBe(outputs);
  });

  it('waits for the newest bar, and keeps closed bars apart from a forming one', () => {
    values.outputs('script_avg', {}, bars.slice(0, 79), true, book);
    values.run();
    runner.finish();
    expect(values.outputs('script_avg', {}, bars.slice(0, 79), true, book)).not.toBeNull();
    expect(values.outputs('script_avg', {}, bars, true, book)).toBeNull();
    expect(values.outputs('script_avg', {}, bars.slice(0, 79), false, book)).toBeNull();
    values.run();
    expect(new Set(runner.wants.map((w) => w.key)).size).toBe(2);
  });

  it('asks for nothing when the script is gone, and stops the runs nobody needs', () => {
    expect(values.outputs('script_gone', {}, bars, true, book)).toBeNull();
    values.run();
    expect(runner.listeners.size).toBe(0);
    values.outputs('script_avg', {}, bars, true, book);
    values.run();
    values.run();
    expect(runner.wants).toEqual([]);
    values.dispose();
    expect(runner.disposed).toBe(true);
    expect(runner.listeners.size).toBe(0);
  });
});
