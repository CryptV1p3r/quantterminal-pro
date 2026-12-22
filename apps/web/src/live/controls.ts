/**
 * What the live controls of the top bar show. They describe the active chart: its venue,
 * symbol and timeframe fill the pickers, and the badge reports that venue's connection. A
 * picker that kept showing the last market chosen while the chart showed another once left a
 * streaming Binance chart under a yellow badge for Hyperliquid, which had nothing to stream.
 */

import { liveIntervals, supportsInterval, type LiveVenue, type LiveVenueStatus } from '@quantterminal/sdk/live';

import { canResample } from '../workspace/resample.ts';
import type { LiveSettings } from './markets.ts';

/** The interval to stream for a chart in `timeframe`: its own, or the coarsest the venue has that adds up to it (`15m` for `45m`). */
export function streamInterval(venue: LiveVenue, timeframe: string): string | null {
  if (supportsInterval(venue, timeframe)) return timeframe;
  return liveIntervals(venue).findLast((tf) => canResample(tf, timeframe)) ?? null;
}

/** The active chart's market when it is on a live venue: `BTCUSDT@binance` in `1m`. */
export interface LiveChart {
  venue: LiveVenue;
  symbol: string;
  /** The pane's timeframe, or the live timeframe when the pane has none of its own. */
  timeframe: string;
}

export interface LiveControls {
  venue: LiveVenue;
  symbol: string;
  timeframe: string;
  /** Live is on and the active chart is one of the series the feed streams. */
  streaming: boolean;
}

/**
 * The pickers follow the active chart when it is on a live venue, and fall back to the last
 * market picked otherwise. A chart timeframe that no stream of the venue adds up to shows the
 * saved one (and the chart is not streaming).
 */
export function controlsOf(settings: LiveSettings, chart: LiveChart | null): LiveControls {
  const venue = chart?.venue ?? settings.venue;
  const symbol = chart?.symbol ?? settings.symbol;
  const chartStreams = chart !== null && streamInterval(chart.venue, chart.timeframe) !== null;
  const timeframe = chartStreams ? chart.timeframe : supportsInterval(venue, settings.timeframe) ? settings.timeframe : '1m';
  return { venue, symbol, timeframe, streaming: settings.enabled && chartStreams };
}

export type Badge = 'off' | 'idle' | 'connecting' | 'live' | 'reconnecting' | 'offline';

/**
 * The badge for the active chart. `status` is that chart's venue, present while the venue has
 * streams: before the first connection (the hub first syncs the server clock) it is absent and
 * the badge reads Connecting. A chart that is not streaming is `idle`, whatever other panes or
 * venues are doing.
 */
export function badgeOf(enabled: boolean, online: boolean, streaming: boolean, status: LiveVenueStatus | undefined): Badge {
  if (!enabled) return 'off';
  if (!online) return 'offline';
  if (!streaming) return 'idle';
  switch (status?.state) {
    case 'offline':
      return 'offline';
    case 'live':
      return 'live';
    case 'reconnecting':
      return 'reconnecting';
    default:
      return 'connecting';
  }
}
