import { describe, expect, it } from 'vitest';

import {
  clientIdOf,
  decimalParts,
  fromScaled,
  isOnStep,
  priceOf,
  quantumsOf,
  roundToStep,
  sizeOf,
  subticksOf,
  toScaled,
} from '../src/numeric.ts';
import { BTC, ETH } from './fake-dydx.ts';

describe('decimal conversions', () => {
  it('reads the shortest decimal form, including exponents', () => {
    expect(decimalParts(0.0003)).toEqual({ digits: 3n, exponent: -4 });
    expect(decimalParts(1e-7)).toEqual({ digits: 1n, exponent: -7 });
    expect(decimalParts(65_000)).toEqual({ digits: 65_000n, exponent: 0 });
    expect(decimalParts(-1.25)).toEqual({ digits: -125n, exponent: -2 });
  });

  it('scales exactly and refuses values off the grid', () => {
    // 0.1 + 0.2 is 0.30000000000000004 in binary; it is not 0.3 and must not be rounded to it.
    expect(toScaled(0.3, 1)).toBe(3n);
    expect(toScaled(0.1 + 0.2, 1)).toBeNull();
    expect(toScaled(0.0003, 10)).toBe(3_000_000n);
    expect(fromScaled(3_000_000n, 10)).toBe(0.0003);
    expect(fromScaled(65n, -3)).toBe(65_000);
  });

  it('rounds to a step without binary noise', () => {
    expect(roundToStep(0.1 + 0.2, 0.1, 'nearest')).toBe(0.3);
    expect(roundToStep(57_000.4, 1, 'up')).toBe(57_001);
    expect(roundToStep(57_000.6, 1, 'down')).toBe(57_000);
    expect(roundToStep(3_000.05, 0.1, 'down')).toBe(3_000);
    expect(isOnStep(0.0003, 0.0001)).toBe(true);
    expect(isOnStep(0.00015, 0.0001)).toBe(false);
  });
});

describe('dYdX units', () => {
  it('converts sizes to quantums and back', () => {
    expect(quantumsOf(0.01, BTC)).toBe(100_000_000n);
    expect(sizeOf(100_000_000n, BTC)).toBe(0.01);
    expect(quantumsOf(1.234, ETH)).toBe(1_234_000_000n);
    expect(() => quantumsOf(0.00015, BTC)).toThrow(RangeError);
    expect(() => quantumsOf(0, BTC)).toThrow(RangeError);
  });

  it('converts prices to subticks and back', () => {
    // BTC: subtick exponent -10 - (-9) + 6 = 5; one tick ($1) is 100000 subticks.
    expect(subticksOf(65_000, BTC)).toBe(6_500_000_000n);
    expect(priceOf(6_500_000_000n, BTC)).toBe(65_000);
    expect(subticksOf(3_000.1, ETH)).toBe(BigInt(30_001 * 100_000));
    expect(() => subticksOf(65_000.5, BTC)).toThrow(RangeError);
  });

  it('hashes client ids to stable uint32 values', () => {
    const id = clientIdOf('b1.entry.0');
    expect(id).toBe(clientIdOf('b1.entry.0'));
    expect(id).not.toBe(clientIdOf('b1.entry.1'));
    expect(Number.isInteger(id) && id >= 0 && id < 2 ** 32).toBe(true);
  });
});
