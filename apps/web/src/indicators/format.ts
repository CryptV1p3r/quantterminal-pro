/** How an indicator's values read in the legend, on its scale and in the data window. */

import type { PriceFormatCustom } from 'lightweight-charts';

import { compactNumber } from '../chart/compactNumber.ts';
import { priceFormatter } from '../chart/priceFormat.ts';
import type { ChartIndicator } from './instance.ts';
import { drawsOnPrice } from './looks.ts';

/** Values worth reading for the magnitude of an indicator: enough to skip a quiet stretch. */
const SAMPLE = 240;

/**
 * The formatter of an indicator's values. On the price pane they read like prices; in their own
 * pane they carry about four significant digits of the largest recent value (an RSI two decimals,
 * a MACD of a micro-priced coin eight), and volumes are shortened (`1.24M`).
 */
export function valueFormatter(indicator: Pick<ChartIndicator, 'spec' | 'series' | 'script'>, priceDecimals: number): (value: number) => string {
  const { script } = indicator;
  // A script says how its values are to be read.
  if (script?.format === 'volume') return compactNumber;
  if (script?.format === 'percent') {
    const percent = priceFormatter(script.precision ?? 2);
    return (value) => `${percent(value)}%`;
  }
  if (script?.precision != null) return priceFormatter(script.precision);
  if (script?.format === 'price') return priceFormatter(priceDecimals);
  if (drawsOnPrice(indicator.spec)) return priceFormatter(priceDecimals);
  let largest = 0;
  for (const series of indicator.series) for (const value of series.values.subarray(-SAMPLE)) if (Number.isFinite(value)) largest = Math.max(largest, Math.abs(value));
  if (largest >= 100_000) return compactNumber;
  const decimals = largest === 0 ? 2 : Math.min(Math.max(2, 3 - Math.floor(Math.log10(largest))), 10);
  return priceFormatter(decimals);
}

/** {@link valueFormatter} for the scale of the indicator's pane. */
export function scaleFormat(formatter: (value: number) => string, priceDecimals: number): PriceFormatCustom {
  return { type: 'custom', minMove: 10 ** -Math.min(Math.max(priceDecimals, 2), 10), formatter };
}
