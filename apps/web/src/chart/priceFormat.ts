/**
 * Price formats with thousands separators (`46,524.16`, `-37.63`, `0.000012`) for the price
 * axis, the last-price pill, price lines and the crosshair label, matching the legend, the
 * watchlist and symbol search. The decimals come from the series (`priceDecimals`) or the tick
 * size, so a sub-dollar coin keeps its digits and an index keeps two.
 */

import type { PriceFormatCustom } from 'lightweight-charts';

const formats = new Map<number, Intl.NumberFormat>();

/** `en-US` grouping with exactly `decimals` fraction digits. */
export function priceFormatter(decimals: number): (price: number) => string {
  const d = Math.min(Math.max(Math.round(decimals), 0), 12);
  let format = formats.get(d);
  if (format === undefined) {
    format = new Intl.NumberFormat('en-US', { minimumFractionDigits: d, maximumFractionDigits: d, useGrouping: true });
    formats.set(d, format);
  }
  const f = format;
  return (price) => (Number.isFinite(price) ? f.format(price) : '');
}

/** A Lightweight Charts price format: `decimals` digits, moving in steps of `minMove`. */
export function groupedPriceFormat(decimals: number, minMove = 10 ** -decimals): PriceFormatCustom {
  return { type: 'custom', minMove, formatter: priceFormatter(decimals) };
}
