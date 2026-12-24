import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { indicatorCatalog, loadQuantCoreSync, type IndicatorSpec } from '@quantterminal/quant-wasm';
import type { NormalizedBar } from '@quantterminal/sdk';
import { beforeAll, describe, expect, it } from 'vitest';

import type { Drawing, DrawingKind } from '../drawings/model.ts';
import { computePaneIndicators, indicatorOutputs } from '../indicators/compute.ts';
import { newInstance, type ChartIndicator, type ParamValue } from '../indicators/instance.ts';
import { drawingClause, drawingOptions, indicatorClause, indicatorOptions } from './options.ts';
import { alertText, isComplete, readAlerts, type Clause, type PriceAlert } from './priceAlerts.ts';
import { valuesOf, type ValueSource } from './values.ts';

let catalog: readonly IndicatorSpec[] = [];
beforeAll(() => {
  loadQuantCoreSync(readFileSync(fileURLToPath(new URL('../../../../packages/quant-wasm/pkg/quant_core_bg.wasm', import.meta.url))));
  catalog = indicatorCatalog();
});

const HOUR = 3_600_000;
const bars: NormalizedBar[] = Array.from({ length: 700 }, (_, i) => {
  const at = (k: number) => 100 + 20 * Math.sin(k / 40) + 3 * Math.sin(k / 3);
  const [open, close] = [at(i - 1), at(i)];
  return { symbol: 'X', venue: 'v', asset_class: 'CRYPTO', timeframe: '1h', ts_open: i * HOUR, open, high: Math.max(open, close) + 1, low: Math.min(open, close) - 1, close, volume: 100 + (i % 7) * 10, quote_volume: 1, trades_count: 1 };
});
const source: ValueSource = {
  drawing: () => null,
  outputs: ({ id, params }, over) => {
    const outputs = indicatorOutputs(id, params, over);
    return typeof outputs === 'string' ? null : outputs;
  },
};
const onChart = (id: string, params: Record<string, ParamValue> = {}): ChartIndicator => {
  const [indicator] = computePaneIndicators(catalog, bars, [{ ...newInstance(id, id), params }]).indicators;
  if (indicator === undefined) throw new Error(`no indicator ${id}`);
  return indicator;
};
const alertOf = (clause: Partial<Clause>): PriceAlert => ({
  ...{ id: 'a', instrument: 'X@v', source: null, condition: 'crossing', against: null, price: 100, price2: null, percent: null, more: [], timeframe: '1h', atClose: true },
  ...{ message: '', once: true, sound: false, active: true, createdAt: 0, expiresAt: null, firedAt: null, firedPrice: null, fires: 0 },
  ...clause,
});

describe('the lines of indicators', () => {
  it('names them as the chart does, with the inputs they have', () => {
    const names = (id: string, params?: Record<string, ParamValue>) => indicatorOptions([onChart(id, params)]).map((o) => o.label);
    expect(names('rsi')).toEqual(['RSI 14']);
    expect(names('ema', { period: 50 })).toEqual(['EMA 50']);
    expect(names('bbands')).toEqual(['BB 20 2 upper', 'BB 20 2 middle', 'BB 20 2 lower']);
    expect(names('macd')[0]).toBe('MACD 12 26 9');
    expect(names('macd')[1]).toBe('MACD 12 26 9 signal');
  });

  it('offers the same indicator once, however often it is on the chart', () => {
    expect(indicatorOptions([onChart('ema'), { ...onChart('ema'), key: 'other' }, onChart('ema', { period: 21 })])).toHaveLength(2);
  });

  it('gives every line of the catalog a value at the newest bar that an alert reads as the chart shows it, and keeps it in storage', () => {
    let read = 0;
    for (const spec of catalog) {
      const indicator = onChart(spec.id);
      for (const option of indicatorOptions([indicator])) {
        const clause: Clause = { source: option.ref, condition: 'above', against: null, price: option.start ?? 0, price2: null, percent: null };
        const [kept] = readAlerts(JSON.stringify([alertOf(clause)]));
        expect(kept?.source, option.label).toEqual(option.ref);
        const values = valuesOf(kept ?? clause, bars, source);
        expect(values, option.label).not.toBeNull();
        const series = indicator.series.find((s) => s.name === option.ref.output);
        const last = bars.length - 1;
        expect(values?.a(last), option.label).toEqual(series?.values[last - (series?.offset ?? 0)]);
        read += 1;
      }
    }
    expect(read).toBeGreaterThan(180);
  });

  it('starts every indicator with a condition that can be saved', () => {
    for (const spec of catalog) {
      const clause = indicatorClause(onChart(spec.id));
      if (clause === null) continue;
      expect(isComplete({ ...clause, price: clause.price ?? 100, price2: null, percent: null }), spec.id).toBe(true);
    }
    expect(catalog.filter((spec) => indicatorClause(onChart(spec.id)) === null).map((s) => s.id).sort()).toEqual(['pivots_high_low', 'williams_fractals', 'zigzag']);
  });

  it('holds the price against a line on the price, an oscillator against its first level, and MACD against its signal', () => {
    expect(indicatorClause(onChart('ema'))).toMatchObject({ source: null, against: { id: 'ema' }, price: null });
    expect(indicatorClause(onChart('rsi'))).toMatchObject({ source: { id: 'rsi' }, against: null, price: 70 });
    expect(indicatorClause(onChart('macd'))).toMatchObject({ source: { output: 'macd' }, against: { output: 'signal' } });
    // A pattern is 100, −100 or 0 at a bar.
    expect(indicatorClause(onChart('cdl_engulfing'))).toMatchObject({ source: { id: 'cdl_engulfing' }, condition: 'crossing', price: 0 });
  });
});

describe('the lines of drawings', () => {
  const at = (bar: number, price: number) => ({ time: bar * HOUR, price });
  const drawing = (id: string, kind: DrawingKind, ...anchors: Drawing['anchors']): Drawing => ({ id, kind, anchors, paneId: 'p', instrument: 'X@v' });
  const line = drawing('one', 'trendline', at(600, 100), at(650, 105));
  const box = drawing('box', 'rectangle', at(600, 90), at(650, 95));

  it('tells drawings of one kind apart, and says where a line is at the newest bar', () => {
    const { lines, zones } = drawingOptions([line, { ...line, id: 'two' }, box, drawing('text', 'note', at(1, 1))], false, bars, (p) => p.toFixed(1));
    expect(lines.map((o) => o.label)).toEqual(['Trend line (109.9)', 'Trend line 2 (109.9)', 'Rectangle, top (95.0)', 'Rectangle, bottom (90.0)']);
    expect(zones.map((o) => o.label)).toEqual(['Rectangle']);
  });

  it('starts with the price crossing the likeliest line', () => {
    const clause = drawingClause(line, true);
    expect(clause).toMatchObject({ source: null, condition: 'crossing', against: { drawing: 'one', line: 'line', log: true } });
    expect(alertText(alertOf(clause ?? {}), String)).toBe('X crosses the trend line');
    expect(drawingClause(drawing('text', 'note', at(1, 1)), false)).toBeNull();
  });

  it('leaves out drawings of a chart room, which others can move and delete', () => {
    const shared = { ...line, id: 'shared', room: 'r1' };
    expect(drawingOptions([shared, line, { ...box, room: 'r1' }], false).lines.map((o) => o.ref.drawing)).toEqual(['one']);
    expect(drawingOptions([{ ...box, room: 'r1' }], false).zones).toEqual([]);
    expect(drawingClause(shared, false)).toBeNull();
  });
});
