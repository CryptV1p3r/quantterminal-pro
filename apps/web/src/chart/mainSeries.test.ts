import { describe, expect, it } from 'vitest';

import { candleColors, candlePaint } from './mainSeries.ts';
import { DEFAULT_CHART_SETTINGS } from './settings.ts';

const colors = { ...DEFAULT_CHART_SETTINGS, upColor: '#00aa00', downColor: '#aa0000' };
const CLEAR = 'rgba(0, 0, 0, 0)';

describe('the colours of a candle', () => {
  it('take border and wick from the body until they have colours of their own', () => {
    expect(candlePaint(colors, true)).toEqual({ color: '#00aa00', borderColor: '#00aa00', wickColor: '#00aa00' });
    // A border in the colour of its body would not be seen: it is a lighter shade.
    expect(candlePaint({ ...colors, borders: true }, false)).toEqual({ color: '#aa0000', borderColor: '#c65454', wickColor: '#aa0000' });
    const own = { ...colors, borders: true, borderUpColor: '#ffffff', borderDownColor: '#111111', wickUpColor: '#0000ff', wickDownColor: '#222222' };
    expect(candlePaint(own, true)).toEqual({ color: '#00aa00', borderColor: '#ffffff', wickColor: '#0000ff' });
    expect(candlePaint(own, false)).toEqual({ color: '#aa0000', borderColor: '#111111', wickColor: '#222222' });
  });

  it('leave a body out and keep its border readable', () => {
    expect(candlePaint({ ...colors, bodies: false, borders: true }, true)).toEqual({ color: CLEAR, borderColor: '#00aa00', wickColor: '#00aa00' });
  });

  it('become the options of the series, without wicks on bricks', () => {
    const own = { ...colors, borders: true, wickUpColor: '#0000ff' };
    expect(candleColors(own)).toMatchObject({ upColor: '#00aa00', downColor: '#aa0000', borderVisible: true, wickVisible: true, wickUpColor: '#0000ff', wickDownColor: '#aa0000' });
    expect(candleColors(own, 'renko').wickVisible).toBe(false);
    expect(candleColors({ ...own, wicks: false }).wickVisible).toBe(false);
  });
});
