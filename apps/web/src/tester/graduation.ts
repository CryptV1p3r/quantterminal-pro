import type { NormalizedBar } from '@quantterminal/sdk';

/**
 * The body of `POST /v1/strategies/graduations` for a strategy on the bars of a chart. The OMS takes
 * bars only from its administrator, because bars in a request can be made up. A user names the
 * series and the stretch of time, and the OMS reads its own lake.
 */
export function graduationRequest(spec: object, bars: readonly NormalizedBar[], administrator: boolean): object | null {
  const first = bars[0];
  const last = bars[bars.length - 1];
  if (first === undefined || last === undefined) return null;
  const { symbol, venue, timeframe } = first;
  if (!administrator) return { spec, lake: { symbol, venue, timeframe, start_ms: first.ts_open, end_ms: last.ts_open + 1 } };
  const column = (name: 'ts_open' | 'open' | 'high' | 'low' | 'close' | 'volume') => bars.map((b) => b[name]);
  return {
    spec,
    bars: { ts_open: column('ts_open'), open: column('open'), high: column('high'), low: column('low'), close: column('close'), volume: column('volume') },
    symbol,
    venue,
    timeframe,
  };
}
