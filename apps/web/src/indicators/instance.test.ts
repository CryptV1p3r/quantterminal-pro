import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { computeIndicator, indicatorCatalog, loadQuantCoreSync, volumeProfile, type IndicatorSpec } from '@quantterminal/quant-wasm';
import type { NormalizedBar } from '@quantterminal/sdk';
import { beforeAll, describe, expect, it } from 'vitest';

import { computePaneIndicators } from './compute.ts';
import { valueFormatter } from './format.ts';
import { changedParams, instanceTitle, lookOf, newInstance, optionLabel, readInstance, readParam, type IndicatorInstance } from './instance.ts';
import { DASHES, PLOT_KINDS, defaultLook, drawsOnPrice } from './looks.ts';
import { latestRatings, ratingWord } from './ratings.ts';
import { toBarArrays, zigzagLine } from './series.ts';
import { VISIBLE_PROFILE, splitProfile } from './visibleProfile.ts';

let catalog: IndicatorSpec[] = [];
beforeAll(() => {
  const wasm = fileURLToPath(new URL('../../../../packages/quant-wasm/pkg/quant_core_bg.wasm', import.meta.url));
  loadQuantCoreSync(readFileSync(wasm));
  catalog = [...indicatorCatalog(), VISIBLE_PROFILE];
});
const spec = (id: string): IndicatorSpec => {
  const found = catalog.find((s) => s.id === id);
  if (found === undefined) throw new Error(`no indicator ${id}`);
  return found;
};

/** Hourly bars on a slow wave, so every indicator has something to say. */
const bars: NormalizedBar[] = Array.from({ length: 600 }, (_, i) => {
  const at = (k: number) => 100 + 20 * Math.sin(k / 40) + 3 * Math.sin(k / 3);
  const [open, close] = [at(i - 1), at(i)];
  return { symbol: 'X', venue: 'v', asset_class: 'CRYPTO', timeframe: '1h', ts_open: i * 3_600_000, open, high: Math.max(open, close) + 1, low: Math.min(open, close) - 1, close, volume: 100 + (i % 7) * 10, quote_volume: 1, trades_count: 1 };
});

describe('how indicators look', () => {
  it('gives every catalog entry a short name and a drawable plot per visible output', () => {
    const shorts = new Map<string, string>();
    for (const entry of catalog) {
      const look = defaultLook(entry);
      expect(look.short.length, entry.id).toBeGreaterThan(0);
      expect(look.short.length, entry.id).toBeLessThanOrEqual(16);
      if (entry.category !== 'pattern') {
        expect(shorts.get(look.short), `${entry.id} has a short name of its own`).toBeUndefined();
        shorts.set(look.short, entry.id);
      }
      for (const [output, plot] of Object.entries(look.plots)) {
        expect(entry.outputs, entry.id).toContain(output);
        expect(plot.color, entry.id).toMatch(/^#[0-9a-f]{6}$/i);
        expect(PLOT_KINDS).toContain(plot.kind);
        expect(DASHES).toContain(plot.dash);
      }
      for (const fill of look.fills) for (const edge of [fill.a, fill.b]) expect(entry.outputs, entry.id).toContain(edge);
    }
  });

  it('hands out another colour to a second copy, and lets the user change it', () => {
    const ema = spec('ema');
    const [first, second] = [lookOf(ema, { styles: {}, tint: 0 }), lookOf(ema, { styles: {}, tint: 1 })];
    expect(first.plots.value?.color).not.toBe(second.plots.value?.color);
    expect(lookOf(ema, { styles: { value: { color: '#123456', width: 3 } }, tint: 0 }).plots.value).toMatchObject({ color: '#123456', width: 3, dash: 'solid' });
    // Colours that follow the value give way to one the user picked.
    const macd = spec('macd');
    expect(lookOf(macd, { styles: {}, tint: 0 }).plots.histogram?.tone).toBe('momentum');
    expect(lookOf(macd, { styles: { histogram: { color: '#123456' } }, tint: 0 }).plots.histogram?.tone).toBeUndefined();
  });

  it('writes titles the way traders read them', () => {
    const title = (id: string, params: IndicatorInstance['params'] = {}) => {
      const { short, inputs } = instanceTitle(spec(id), { ...newInstance(id, 'k'), params });
      return `${short} ${inputs}`.trim();
    };
    expect(title('ema', { period: 50 })).toBe('EMA 50');
    expect(title('ema', { source: 'hl2' })).toMatch(/hl2$/);
    expect(title('pivot_points')).toBe('Pivots Traditional Auto');
    expect(title('volume_profile_visible')).toBe('VPVR 24 70 30 Right');
    expect(['sma', 'dm', 'hl2', 'fibonacci'].map(optionLabel)).toEqual(['SMA', 'DM', 'hl2', 'Fibonacci']);
  });
});

describe('indicator settings', () => {
  it('stores only the inputs that differ from the defaults, inside their bounds', () => {
    const ema = spec('ema');
    const period = ema.params.find((p) => p.name === 'period');
    if (period === undefined || period.type === 'choice') throw new Error('the period of an EMA is a number');
    expect(changedParams(ema, { period: period.default, source: 'close' })).toEqual({});
    expect(changedParams(ema, { period: '34.4', source: 'nonsense' })).toEqual({ period: 34 });
    expect(readParam(period, 0)).toBe(period.min);
    expect(readParam(period, '')).toBeNull();
    expect(readParam(period, 'ten')).toBeNull();
  });

  it('reads saved indicators as untrusted data', () => {
    const saved: IndicatorInstance = { key: 'i4', id: 'ema', params: { period: 50, source: 'hl2' }, styles: { value: { color: '#aabbcc', width: 2, dash: 'dashed' } }, hidden: true, tint: 3 };
    expect(readInstance(JSON.parse(JSON.stringify(saved)))).toEqual(saved);
    expect(readInstance({ key: 'i1', id: 'ema', params: { period: Number.POSITIVE_INFINITY, x: {} }, styles: { value: { color: 'url(x)', width: 40, onclick: 'x' }, other: 7 }, tint: -1 })).toEqual({ key: 'i1', id: 'ema', params: {}, styles: { value: {} }, hidden: false, tint: 0 });
    for (const bad of [null, 'ema', {}, { key: '', id: 'ema' }, { key: 'i1', id: '../ema' }]) expect(readInstance(bad)).toBeNull();
  });

  it('gives scripts longer texts, switches and alerts, and nothing else those', () => {
    const saved: IndicatorInstance = { ...newInstance('script_a1', 'i1'), params: { on: true, note: 'n'.repeat(500), length: 9 }, alerts: { Up: 'close', Down: 'now' } };
    expect(readInstance(JSON.parse(JSON.stringify(saved)))).toEqual(saved);
    expect(readInstance({ ...saved, alerts: { Up: 'soon', Down: 3 } })).toEqual({ ...newInstance('script_a1', 'i1'), params: saved.params });
    expect(readInstance({ ...saved, id: 'ema' })).toEqual({ ...newInstance('ema', 'i1'), params: { length: 9 } });
  });
});

describe('computing the indicators of a pane', () => {
  it('computes the whole catalog, reuses results, and reports what it cannot compute', () => {
    const all = catalog.map((s, i) => newInstance(s.id, `i${String(i)}`));
    const result = computePaneIndicators(catalog, bars, all);
    expect(result.errors).toEqual([]);
    expect(result.indicators).toHaveLength(catalog.length);
    expect(computePaneIndicators(catalog, bars, all)).toBe(result);
    // A colour changes the look, not the numbers.
    const [plain, red] = [newInstance('rsi', 'a'), { ...newInstance('rsi', 'a'), styles: { value: { color: '#ff0000' } } }];
    expect(computePaneIndicators(catalog, bars, [red]).indicators[0]?.series).toBe(computePaneIndicators(catalog, bars, [plain]).indicators[0]?.series);
    const wrong = computePaneIndicators(catalog, bars, [newInstance('gone', 'x'), { ...newInstance('macd', 'y'), params: { fast: 30, slow: 10 } }, plain]);
    expect(wrong.indicators.map((x) => x.key)).toEqual(['a']);
    expect(wrong.errors).toHaveLength(2);
  });

  it('formats values by where they are drawn and how large they are', () => {
    const read = (id: string, value: number) => {
      const indicator = computePaneIndicators(catalog, bars, [newInstance(id, 'f')]).indicators[0];
      if (indicator === undefined) throw new Error(id);
      return valueFormatter(indicator, 1)(value);
    };
    expect(drawsOnPrice(spec('ema'))).toBe(true);
    expect(read('ema', 1234.56)).toBe('1,234.6');
    expect(read('rsi', 61.234)).toBe('61.23');
  });

  it('joins the turning points of a zig zag on their own bars', () => {
    const raw = computeIndicator('zigzag', {}, toBarArrays(bars));
    const values = zigzagLine(raw)[0]?.values ?? new Float64Array();
    expect(values).toHaveLength(bars.length);
    const turns = [...values].flatMap((v, i) => (Number.isNaN(v) ? [] : [[i, v] as const]));
    expect(turns.length).toBeGreaterThan(3);
    for (const [i, v] of turns) expect([bars[i]?.high, bars[i]?.low]).toContain(v);
    // Highs and lows take turns.
    turns.slice(1).forEach(([, v], k) => {
      const before = turns[k]?.[1] ?? 0;
      const after = turns[k + 2]?.[1];
      if (after !== undefined) expect(v > before).toBe(v > after);
    });
  });
});

describe('technical ratings', () => {
  it('names the published bands', () => {
    expect([-1, -0.5, -0.3, -0.1, 0, 0.1, 0.11, 0.5, 0.51].map(ratingWord)).toEqual(['Strong sell', 'Sell', 'Sell', 'Neutral', 'Neutral', 'Neutral', 'Buy', 'Buy', 'Strong buy']);
  });

  it('rates the newest bar, and says nothing before there are votes', () => {
    const rising = bars.map((b, i) => ({ ...b, open: 100 + i, close: 101 + i, high: 102 + i, low: 99 + i }));
    const ratings = latestRatings(rising);
    expect(ratings?.averages).toBeGreaterThan(0.5);
    expect(ratings?.overall).toBeCloseTo(((ratings?.averages ?? 0) + (ratings?.oscillators ?? 0)) / 2);
    expect(latestRatings([])).toBeNull();
    expect(latestRatings(bars.slice(0, 3))).toBeNull();
  });
});

describe('volume profile of the visible range', () => {
  it('splits every row into rising and falling bars without losing volume', () => {
    const profile = splitProfile(bars, 24, 70);
    if (profile === null) throw new Error('there is volume to profile');
    const sum = (list: readonly number[]) => list.reduce((a, b) => a + b, 0);
    expect(sum(profile.row_volumes)).toBeCloseTo(sum(bars.map((b) => b.volume)), 6);
    expect(sum(profile.up_volumes)).toBeCloseTo(sum(bars.filter((b) => b.close >= b.open).map((b) => b.volume)), 6);
    profile.up_volumes.forEach((up, i) => expect(up).toBeLessThanOrEqual((profile.row_volumes[i] ?? 0) + 1e-9));
    expect(profile.row_volumes[profile.poc_row]).toBe(Math.max(...profile.row_volumes));
    // The same rows as the core's own profile of those bars.
    expect(volumeProfile(bars.map((b) => b.high), bars.map((b) => b.low), bars.map((b) => b.volume), 24, 0.7).row_volumes).toEqual(profile.row_volumes);
  });

  it('has nothing to draw without bars, height or volume', () => {
    expect(splitProfile([], 24, 70)).toBeNull();
    expect(splitProfile(bars.map((b) => ({ ...b, volume: 0 })), 24, 70)).toBeNull();
    expect(splitProfile(bars.slice(0, 1).map((b) => ({ ...b, open: 5, high: 5, low: 5, close: 5 })), 24, 70)).toBeNull();
  });
});
