/**
 * Bar buckets of the live feed. Venue timeframes use the project grammar (`1s`, `15m`, `4h`,
 * `1d`, `1w`, `1M`), which is also Binance's and Hyperliquid's interval naming.
 *
 * Buckets are found by stepping from an official bar open the venue reported (REST history or a
 * kline), never from an assumed epoch alignment, so venue conventions for `3d` or `1w` buckets
 * cannot drift. Months step by calendar month in UTC.
 */

import { timeframeDurationMs } from '../validation.ts';
import type { LiveVenue } from './types.ts';

/** Binance spot kline intervals (`/api/v3/klines`, `<symbol>@kline_<interval>`). */
export const BINANCE_INTERVALS = ['1s', '1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '6h', '8h', '12h', '1d', '3d', '1w', '1M'] as const;

/** Hyperliquid candle intervals (`candle` subscription, `candleSnapshot`). */
export const HYPERLIQUID_INTERVALS = ['1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '8h', '12h', '1d', '3d', '1w', '1M'] as const;

export function liveIntervals(venue: LiveVenue): readonly string[] {
  return venue === 'binance' ? BINANCE_INTERVALS : HYPERLIQUID_INTERVALS;
}

export function supportsInterval(venue: LiveVenue, timeframe: string): boolean {
  return liveIntervals(venue).includes(timeframe);
}

function monthCount(timeframe: string): number | null {
  return timeframe.endsWith('M') ? Number(timeframe.slice(0, -1)) : null;
}

function addMonths(openMs: number, months: number): number {
  const d = new Date(openMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds());
}

/** Fixed bucket length in ms, or `null` for calendar months. Throws on an unknown timeframe. */
export function bucketMs(timeframe: string): number | null {
  if (monthCount(timeframe) !== null) return null;
  const ms = timeframeDurationMs(timeframe);
  if (ms === undefined) throw new RangeError(`unsupported timeframe ${JSON.stringify(timeframe)}`);
  return ms;
}

/** Open of the bucket after the one opening at `openMs`. */
export function nextBucketOpen(timeframe: string, openMs: number): number {
  const months = monthCount(timeframe);
  if (months !== null) return addMonths(openMs, months);
  return openMs + (bucketMs(timeframe) as number);
}

/** Open of the bucket before the one opening at `openMs`. */
export function previousBucketOpen(timeframe: string, openMs: number): number {
  const months = monthCount(timeframe);
  if (months !== null) return addMonths(openMs, -months);
  return openMs - (bucketMs(timeframe) as number);
}

/**
 * Open of the bucket containing `tsMs`, stepping from `anchorOpenMs`, an official bar open of
 * the same series.
 */
export function bucketOpenFrom(timeframe: string, anchorOpenMs: number, tsMs: number): number {
  const ms = bucketMs(timeframe);
  if (ms !== null) return anchorOpenMs + Math.floor((tsMs - anchorOpenMs) / ms) * ms;
  let open = anchorOpenMs;
  while (tsMs < open) open = previousBucketOpen(timeframe, open);
  for (let next = nextBucketOpen(timeframe, open); next <= tsMs; next = nextBucketOpen(timeframe, open)) open = next;
  return open;
}

/** Number of whole buckets from `fromOpenMs` up to (excluding) the bucket of `toMs`. */
export function bucketsBetween(timeframe: string, fromOpenMs: number, toMs: number): number {
  const ms = bucketMs(timeframe);
  if (ms !== null) return Math.max(0, Math.floor((toMs - fromOpenMs) / ms));
  let n = 0;
  for (let open = nextBucketOpen(timeframe, fromOpenMs); open <= toMs; open = nextBucketOpen(timeframe, open)) n += 1;
  return n;
}
