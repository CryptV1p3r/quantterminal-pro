import type { IndicatorSeries, IndicatorSpec } from '@quantterminal/quant-wasm';
import type { UTCTimestamp } from 'lightweight-charts';
import { describe, expect, it } from 'vitest';

import { breakAtGaps, changedFrom, groupByCategory, toLineData } from './series.ts';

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

describe('changedFrom', () => {
  const drawn = { series: series([Number.NaN, 1, 2], 0), times: ts };

  it('starts at the newest bar when only that bar moved or a bar was added', () => {
    expect(changedFrom(drawn, series([Number.NaN, 1, 2.5], 0), ts)).toBe(2);
    expect(changedFrom(drawn, series([Number.NaN, 1, 2], 0), ts)).toBe(2);
    expect(changedFrom(drawn, series([Number.NaN, 1, 2.5, 3], 0), [...ts, 240_000])).toBe(2);
  });

  it('asks for the whole line when an earlier point, the bars or the offset changed', () => {
    expect(changedFrom(undefined, drawn.series, ts)).toBeNull();
    expect(changedFrom(drawn, series([0, 1, 2], 0), ts)).toBeNull();
    expect(changedFrom(drawn, series([Number.NaN, 1.5, 2], 0), ts)).toBeNull();
    expect(changedFrom(drawn, series([Number.NaN, 1], 0), ts.slice(0, 2))).toBeNull();
    expect(changedFrom(drawn, series([Number.NaN, 1, 2, 3], 0), [0, ...ts])).toBeNull();
    expect(changedFrom(drawn, series([Number.NaN, 1, 2], 0), [60_000, 120_000, 240_000])).toBeNull();
    expect(changedFrom(drawn, series([Number.NaN, 1, 2], 1), ts)).toBeNull();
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

describe('breakAtGaps', () => {
  it('makes the stretch after each run of values transparent, and only that', () => {
    const t = (n: number) => n as UTCTimestamp;
    const data = [{ time: t(1), value: 1 }, { time: t(2), value: 2 }, { time: t(3) }, { time: t(4) }, { time: t(5), value: 5 }, { time: t(6), value: 6 }];
    expect(breakAtGaps(data, 'none')).toEqual([
      { time: 1, value: 1 },
      { time: 2, value: 2, color: 'none' },
      { time: 3 },
      { time: 4 },
      { time: 5, value: 5 },
      { time: 6, value: 6 },
    ]);
    // A gap with nothing after it needs no break.
    expect(breakAtGaps(data.slice(0, 4), 'none')).toEqual([{ time: 1, value: 1 }, { time: 2, value: 2 }, { time: 3 }, { time: 4 }]);
  });
});
