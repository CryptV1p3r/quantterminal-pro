import { describe, expect, it } from 'vitest';

import { groupedPriceFormat, priceFormatter } from './priceFormat.ts';

describe('grouped price formats', () => {
  it('groups thousands and keeps the series decimals', () => {
    expect(priceFormatter(2)(46524.16)).toBe('46,524.16');
    expect(priceFormatter(2)(1234567.5)).toBe('1,234,567.50');
    expect(priceFormatter(0)(97012)).toBe('97,012');
  });

  it('keeps sub-dollar digits and negative prices', () => {
    expect(priceFormatter(6)(0.000012)).toBe('0.000012');
    expect(priceFormatter(5)(0.41237)).toBe('0.41237');
    expect(priceFormatter(2)(-37.63)).toBe('-37.63');
  });

  it('writes nothing for non-finite values', () => {
    expect(priceFormatter(2)(Number.NaN)).toBe('');
  });

  it('builds a custom Lightweight Charts format', () => {
    const format = groupedPriceFormat(4);
    expect(format.type).toBe('custom');
    expect(format.minMove).toBeCloseTo(0.0001, 12);
    expect((format.formatter as (price: number) => string)(1.23456)).toBe('1.2346');
    expect(groupedPriceFormat(1, 0.5).minMove).toBe(0.5);
  });
});
