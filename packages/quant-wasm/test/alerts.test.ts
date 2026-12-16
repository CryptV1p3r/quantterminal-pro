/**
 * The smart alert compiler in the WebAssembly build: English rules to AND / OR / NOT /
 * SEQUENCE trees, three-valued evaluation over bars with and without funding, and error spans.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { beforeAll, describe, expect, it } from 'vitest';

import { TextSpanError, alertCompile, alertEvaluate, loadQuantCoreSync, type AlertBars } from '../src/index.ts';

const H = 3_600_000;

function hourly(closes: number[], extra: Partial<AlertBars> = {}): AlertBars {
  return {
    tsOpenMs: closes.map((_, i) => i * H),
    open: closes,
    high: closes.map((c) => c + 1),
    low: closes.map((c) => c - 1),
    close: closes,
    volume: closes.map(() => 10),
    ...extra,
  };
}

beforeAll(() => {
  loadQuantCoreSync(readFileSync(fileURLToPath(new URL('../pkg/quant_core_bg.wasm', import.meta.url))));
});

describe('alertCompile', () => {
  it('compiles the example into a tree', () => {
    const rule = alertCompile('alert me if BTC reclaims 68k with volume > 2x 20-bar average and funding is positive');
    expect(rule.symbol).toBe('BTC');
    expect(rule.expr.op).toBe('and');
    const args = rule.expr.op === 'and' ? rule.expr.args : [];
    expect(args.map((a) => a.op)).toEqual(['cross', 'compare', 'compare']);
    expect(args[0]).toEqual({ op: 'cross', left: { series: { kind: 'close' } }, above: true, right: { number: 68000 } });
    expect(rule.explain).toBe(
      'close crosses above 68000 AND volume > 2 × mean volume of the 20 prior bars AND funding rate > 0',
    );
    expect(rule.needs_derivatives).toBe(true);
    expect(rule.history_bars).toBeGreaterThanOrEqual(22);
  });

  it('nests OR, NOT and SEQUENCE', () => {
    const rule = alertCompile(
      'ETH on the 4h: RSI(14) crosses below 30, then close crosses above EMA(20) within 6 bars, and not volume < 1.5x average',
    );
    expect(rule.symbol).toBe('ETH');
    expect(rule.timeframe).toBe('4h');
    const ops = JSON.stringify(rule.expr);
    expect(ops).toContain('"op":"sequence"');
    expect(ops).toContain('"op":"not"');
    const either = alertCompile('close > 100 or close < 50');
    expect(either.expr.op).toBe('or');
  });

  it('points at the words it cannot read', () => {
    const text = 'alert me if BTC wobbles';
    let error: unknown;
    try {
      alertCompile(text);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(TextSpanError);
    const span = error as TextSpanError;
    expect(Array.from(text).slice(span.start, span.end).join('')).toContain('wobbles');
  });
});

describe('alertEvaluate', () => {
  const closes = [100, 101, 99, 102, 103, 98, 104];
  const funding = [0.0001, Number.NaN, 0.0002, 0.0001, -0.0001, 0.0001, 0.0002];

  it('fires on edges in three-valued logic', () => {
    const rule = alertCompile('close crosses above 100 and funding is positive');
    const out = alertEvaluate(rule, hourly(closes, { funding }));
    // Crossings above 100 at bars 1 (funding unknown), 3 and 6.
    expect(out.fired).toEqual([3, 6]);
    expect(out.fired_ts).toEqual([3 * H, 6 * H]);
    expect(out.values[1]).toBe(-1);
    expect(out.fires_now).toBe(true);
    expect(out.last?.op).toBe('and');
    expect(out.last?.children?.map((c) => c.value)).toEqual([true, true]);
    expect(alertEvaluate(rule, hourly(closes, { funding }), 'every_bar').fired).toEqual([3, 6]);
  });

  it('reports series the bars do not carry', () => {
    const out = alertEvaluate(alertCompile('funding is positive'), hourly(closes));
    expect(out.missing).toEqual(['funding rate']);
    expect(out.fired).toEqual([]);
    expect(out.values.every((v) => v === -1)).toBe(true);
  });

  it('holds a sequence open for its window', () => {
    const rule = alertCompile('close crosses below 100, then close crosses above 103 within 3 bars');
    const out = alertEvaluate(rule, hourly([101, 99, 101, 104, 102, 99, 100, 101, 102, 104]));
    // 99 at bar 1 then 104 at bar 3 (inside 3 bars); 99 at bar 5 then 104 only at bar 9 (too late).
    expect(out.fired).toEqual([3]);
  });
});
