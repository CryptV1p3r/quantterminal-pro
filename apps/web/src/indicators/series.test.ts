import type { IndicatorSeries, IndicatorSpec } from '@quantterminal/quant-wasm';
import { describe, expect, it } from 'vitest';

import { groupByCategory, toLineData } from './series.ts';

const series = (values: number[], offset: number): IndicatorSeries => ({
  name: 'value',
  offset,
  values: Float64Array.from(values),
});

const ts = [60_000, 120_000, 180_000];

describe('toLineData', () => {
  it('keeps warm-up as whitespace and maps values to bar times', () => {
    expect(toLineData(series([Number.NaN, 1, 2], 0), ts, 60_000)).toEqual([
      { time: 60 },
      { time: 120, value: 1 },
      { time: 180, value: 2 },
    ]);
  });

  it('projects forward offsets past the last bar', () => {
    expect(toLineData(series([1, 2, 3], 2), ts, 60_000)).toEqual([
      { time: 180, value: 1 },
      { time: 240, value: 2 },
      { time: 300, value: 3 },
    ]);
  });

  it('drops values shifted before the first bar', () => {
    expect(toLineData(series([1, 2, 3], -1), ts, 60_000)).toEqual([
      { time: 60, value: 2 },
      { time: 120, value: 3 },
    ]);
  });
});

describe('groupByCategory', () => {
  it('groups in catalog order', () => {
    const spec = (id: string, category: IndicatorSpec['category']): IndicatorSpec => ({
      id,
      name: id,
      category,
      overlay: true,
      inputs: [],
      params: [],
      outputs: ['value'],
      reference: 'talib',
    });
    const groups = groupByCategory([spec('sma', 'overlap'), spec('rsi', 'momentum'), spec('ema', 'overlap')]);
    expect(groups.map(([c, list]) => [c, list.map((s) => s.id)])).toEqual([
      ['overlap', ['sma', 'ema']],
      ['momentum', ['rsi']],
    ]);
  });
});
