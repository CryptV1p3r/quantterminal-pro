/**
 * Exact decimal conversions between human prices and sizes and dYdX's integer units.
 *
 * dYdX orders carry `quantums` (size × 10^-atomicResolution, a multiple of stepBaseQuantums) and
 * `subticks` (price × 10^(atomicResolution - quantumConversionExponent + 6), a multiple of
 * subticksPerTick). The SDK floors silently; here a value that is not on the grid is an error,
 * and the arithmetic is done on the decimal digits with BigInt, not on binary floats.
 */
import { createHash } from 'node:crypto';

import type { MarketInfo } from './indexer.ts';

/** `value` as `digits × 10^exponent`, from its shortest decimal representation. */
export function decimalParts(value: number): { digits: bigint; exponent: number } {
  if (!Number.isFinite(value)) throw new RangeError(`${value} is not a finite number`);
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/.exec(String(value));
  if (match === null) throw new RangeError(`cannot read ${value} as a decimal`);
  const [, sign = '', whole = '0', fraction = '', exp = '0'] = match;
  const digits = BigInt(`${sign}${whole}${fraction}`);
  return { digits, exponent: Number(exp) - fraction.length };
}

/** `value × 10^exponent` if that is an integer, otherwise `null`. */
export function toScaled(value: number, exponent: number): bigint | null {
  const { digits, exponent: e } = decimalParts(value);
  const total = e + exponent;
  if (total >= 0) return digits * 10n ** BigInt(total);
  const divisor = 10n ** BigInt(-total);
  return digits % divisor === 0n ? digits / divisor : null;
}

/** `units × 10^-exponent` as a number. */
export function fromScaled(units: bigint, exponent: number): number {
  if (exponent <= 0) return Number(units * 10n ** BigInt(-exponent));
  const negative = units < 0n;
  const text = (negative ? -units : units).toString().padStart(exponent + 1, '0');
  const point = text.length - exponent;
  return Number(`${negative ? '-' : ''}${text.slice(0, point)}.${text.slice(point)}`);
}

/** Decimal places of a grid step such as 0.0001 or 1e-7. */
export function stepDecimals(step: number): number {
  const { exponent } = decimalParts(step);
  return Math.max(0, -exponent);
}

/** `value` on the grid of `step`, rounded as asked; the result has no binary noise. */
export function roundToStep(value: number, step: number, mode: 'nearest' | 'up' | 'down'): number {
  const ratio = value / step;
  const nearest = Math.round(ratio);
  // Within float noise of a grid point counts as on it.
  const k =
    Math.abs(ratio - nearest) <= 1e-9 * Math.max(1, Math.abs(ratio))
      ? nearest
      : mode === 'up'
        ? Math.ceil(ratio)
        : mode === 'down'
          ? Math.floor(ratio)
          : nearest;
  return Number((k * step).toFixed(stepDecimals(step)));
}

export function isOnStep(value: number, step: number): boolean {
  const ratio = value / step;
  return Math.abs(ratio - Math.round(ratio)) <= 1e-9 * Math.max(1, Math.abs(ratio));
}

/** The dYdX client id (uint32) of an OMS client id: the first four bytes of its SHA-256. */
export function clientIdOf(omsClientId: string): number {
  return createHash('sha256').update(omsClientId, 'utf8').digest().readUInt32BE(0);
}

export function quantumExponent(market: MarketInfo): number {
  return -market.atomicResolution;
}

export function subtickExponent(market: MarketInfo): number {
  return market.atomicResolution - market.quantumConversionExponent + 6;
}

/** Size in quantums; throws `RangeError` if it is not a positive multiple of the step. */
export function quantumsOf(size: number, market: MarketInfo): bigint {
  const quantums = toScaled(size, quantumExponent(market));
  const step = BigInt(market.stepBaseQuantums);
  if (quantums === null || quantums <= 0n || quantums % step !== 0n) {
    throw new RangeError(
      `size ${size} is not a positive multiple of the ${market.ticker} step ${market.stepSize}`,
    );
  }
  return quantums;
}

/** Price in subticks; throws `RangeError` if it is not a positive multiple of the tick. */
export function subticksOf(price: number, market: MarketInfo): bigint {
  const subticks = toScaled(price, subtickExponent(market));
  const tick = BigInt(market.subticksPerTick);
  if (subticks === null || subticks <= 0n || subticks % tick !== 0n) {
    throw new RangeError(
      `price ${price} is not a positive multiple of the ${market.ticker} tick ${market.tickSize}`,
    );
  }
  return subticks;
}

export function sizeOf(quantums: bigint, market: MarketInfo): number {
  return fromScaled(quantums, quantumExponent(market));
}

export function priceOf(subticks: bigint, market: MarketInfo): number {
  return fromScaled(subticks, subtickExponent(market));
}
