/**
 * Chart scripts in the WebAssembly build: the samples of the editor, against the indicator
 * library, and scripts made to break the runtime.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { beforeAll, describe, expect, it } from 'vitest';

import { computeIndicator, loadQuantCoreSync, scriptCheck, scriptReference, scriptRun, zoneOffsets, type ScriptBars } from '../src/index.ts';

const path = (p: string): string => fileURLToPath(new URL(`../../../${p}`, import.meta.url));
const q = JSON.parse(readFileSync(path('fixtures/quant/bars.json'), 'utf8')) as Record<string, number[]>;
const bars: ScriptBars = { tsOpenMs: q.ts_open!, open: q.open!, high: q.high!, low: q.low!, close: q.close!, volume: q.volume! };
const samples = readdirSync(path('schemas/scripts'));
const sample = (name: string): string => readFileSync(path(`schemas/scripts/${name}.pine`), 'utf8');
const head = '//@version=6\nindicator("x", overlay = true)\n';

beforeAll(() => {
  loadQuantCoreSync(readFileSync(path('packages/quant-wasm/pkg/quant_core_bg.wasm')));
});

function expectSame(actual: Float64Array, expected: Float64Array): void {
  expect(actual.length).toBe(expected.length);
  expected.forEach((x, i) => {
    const y = actual[i]!;
    expect(Number.isNaN(x) ? Number.isNaN(y) : Math.abs(y - x) <= 1e-9 * Math.max(1, Math.abs(x)), `bar ${i}: ${y} vs ${x}`).toBe(true);
  });
}

describe('scriptRun', () => {
  it.each(samples)('reads and runs %s', (file) => {
    const source = readFileSync(path(`schemas/scripts/${file}`), 'utf8');
    const info = scriptCheck(source);
    expect(info.diagnostics).toEqual([]);
    const run = scriptRun(source, bars, { symbol: 'BTCUSDT', venue: 'binance' });
    expect(run.error).toBeNull();
    expect(run.bars).toBe(q.close!.length);
    expect(run.alerts.map((a) => a.title)).toEqual(info.alerts);
    expect(run.plots.map((p) => p.title)).toEqual(info.plots);
  });

  it('gives the bands of the indicator library', () => {
    const run = scriptRun(sample('bands'), bars, { inputs: { length: 30, width: 1.5 } });
    const [upper, middle, lower] = computeIndicator('bbands', { period: 30, multiplier: 1.5 }, bars);
    const plot = (title: string): Float64Array => run.plots.find((p) => p.title === title)!.numbers[0]!;
    expectSame(plot('Upper'), upper!.values);
    expectSame(plot('Average'), middle!.values);
    expectSame(plot('Lower'), lower!.values);
    const tint = run.plots[0]!.colors[0]!;
    expect(tint).toBeInstanceOf(Uint32Array);
    expect(new Set(tint as Uint32Array).size).toBeLessThanOrEqual(3);
  });

  it('describes drawings by the names of the language', () => {
    const run = scriptRun(sample('sessions'), bars, { inputs: { keep: 2 } });
    expect(run.drawings.boxes.length).toBeGreaterThan(0);
    expect(run.drawings.boxes.length).toBeLessThanOrEqual(6);
    expect(run.drawings.boxes[0]).toMatchObject({ xloc: 'bar_index', text_valign: 'top', border_width: 1 });
    expect(run.drawings.tables[0]!.cells).toHaveLength(8);
    expect(run.drawings.lines).toEqual([]);
  });

  it('follows the clock of a named zone', () => {
    const ts = ['2025-03-08T14:30:00Z', '2025-03-09T13:30:00Z', '2025-11-02T14:30:00Z'].map((t) => Date.parse(t));
    const flat = [1, 1, 1];
    const run = scriptRun(`${head}plot(hour(time, "America/New_York"))`, { tsOpenMs: ts, open: flat, high: flat, low: flat, close: flat, volume: flat });
    expect([...run.plots[0]!.numbers[0]!]).toEqual([9, 9, 9]);
    expect(zoneOffsets('America/New_York', ts[0]!, ts[2]!)!.map(([, minutes]) => minutes)).toEqual([-300, -240, -300]);
    expect(zoneOffsets('Nowhere/Else', 0, 1)).toBeNull();
  });

  it('says where a script is wrong, in code points', () => {
    const [problem] = scriptCheck(`${head}// 🚀\nplot(clos)`).diagnostics;
    expect(problem).toMatchObject({ severity: 'error', line: 4, column: 6 });
    const run = scriptRun(`${head}plot(clos)`, bars);
    expect(run.error).toMatchObject({ line: 3, bar: null });
    expect(run.plots).toEqual([]);
  });

  it('refuses bars that do not fit', () => {
    expect(() => scriptRun(sample('bands'), { ...bars, close: [1] })).toThrow('close has 1 values');
    expect(() => scriptRun(sample('bands'), { ...bars, volume: q.volume!.map(() => Number.NaN) })).toThrow('volume is not a number');
  });

  it('stops endless scripts and refuses deep ones without harm', () => {
    const endless = scriptRun(`${head}while true\n    x = 1\nplot(close)`, bars, { fuel: 1_000_000 });
    expect(endless.error).toMatchObject({ line: 3, bar: 0 });
    const nested = [
      `x = ${'math.abs(1 + '.repeat(60)}close${')'.repeat(60)}\nplot(x)`,
      `x = close${' + close'.repeat(127)}\nplot(x)`,
      `x = 0\nif close > 1\n    x := 1\n${'else if close > 2\n    x := 2\n'.repeat(127)}plot(x)`,
      `f0(x) => x\n${Array.from({ length: 300 }, (_, i) => `f${i + 1}(x) =>\n    if x > 1\n        f${i}(x) + 1\n    else\n        0\n`).join('')}plot(f50(close))`,
      `x = ${'('.repeat(50_000)}1`,
      `x = 1${' + 1'.repeat(50_000)}`,
    ];
    for (const body of nested) scriptRun(head + body, bars);
    // The module still works.
    expect(scriptRun(`${head}plot(close)`, bars).error).toBeNull();
  });
});

describe('scriptReference', () => {
  it('has help for every function', () => {
    const { functions, keywords, constants } = scriptReference();
    expect(functions.length).toBeGreaterThan(300);
    expect(functions.every((f) => f.doc !== '' && f.overloads.length > 0)).toBe(true);
    expect(keywords).toContain('switch');
    expect(constants.find((c) => c.name === 'color.red')?.type).toBe('color');
  });
});
