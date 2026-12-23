import { describe, expect, it } from 'vitest';

import { LIGHT } from '../ui/palette.ts';
import { DEFAULT_CHART_SETTINGS, DEFAULT_LOOK, inksOf, lookOf, readChartSettings, TRADING_KEYS, withLook } from './settings.ts';

const own = {
  ...DEFAULT_CHART_SETTINGS,
  borderUpColor: '#ffffff',
  wickDownColor: '#123456',
  colorBy: 'previous',
  backgroundTo: '#001122',
  gridDash: 'dotted',
  gridOpacity: 0.4,
  crosshairWidth: 3,
  scaleSize: 15,
  dateFormat: 'yyyy-MM-dd',
  hours12: true,
  weekday: false,
  dayBreaks: true,
  bidAsk: true,
  positionProfit: 'both',
  orders: false,
} as const;

describe('chart settings', () => {
  it('come back from storage as they were', () => {
    expect(readChartSettings(JSON.parse(JSON.stringify(own)))).toEqual(own);
    expect(readChartSettings({ ...own, borderUpColor: null }).borderUpColor).toBeNull();
  });

  it('fall back to the default where a stored value makes no sense', () => {
    const broken = readChartSettings({ borderUpColor: 'red', backgroundTo: 7, colorBy: 'close', gridDash: 'wavy', gridOpacity: 3, crosshairWidth: 9, scaleSize: 400, dateFormat: 'MMMM', hours12: 'yes', positionProfit: 'pips', extra: 1 });
    expect(broken).toEqual(DEFAULT_CHART_SETTINGS);
    expect(readChartSettings(null)).toEqual(DEFAULT_CHART_SETTINGS);
  });

  it('turn the lines and texts nobody has changed dark on a light background', () => {
    const { gridColor, crosshairColor, scaleColor, dayBreakColor } = DEFAULT_CHART_SETTINGS;
    expect(inksOf(DEFAULT_CHART_SETTINGS)).toEqual({ gridColor, crosshairColor, scaleColor, dayBreakColor });
    expect(inksOf({ ...DEFAULT_CHART_SETTINGS, background: '#fff8ee' })).toEqual({ gridColor: LIGHT.raised, crosshairColor: LIGHT.faint, scaleColor: LIGHT.muted, dayBreakColor: LIGHT.faint });
    expect(inksOf({ ...DEFAULT_CHART_SETTINGS, background: '#ffffff', gridColor: '#ff0000' }).gridColor).toBe('#ff0000');
  });

  it('keep orders and alerts out of a look', () => {
    const look = lookOf(own);
    for (const key of TRADING_KEYS) expect(key in look).toBe(false);
    expect(Object.keys(look)).toHaveLength(Object.keys(own).length - TRADING_KEYS.length);
    // Another look leaves the hidden orders hidden.
    expect(withLook(own, DEFAULT_LOOK)).toEqual({ ...DEFAULT_CHART_SETTINGS, positionProfit: 'both', orders: false });
    expect(withLook(DEFAULT_CHART_SETTINGS, look)).toEqual({ ...own, positionProfit: 'money', orders: true });
  });
});
