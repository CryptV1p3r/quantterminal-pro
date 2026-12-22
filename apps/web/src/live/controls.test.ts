import type { LiveVenueStatus } from '@quantterminal/sdk/live';
import { describe, expect, it } from 'vitest';

import { badgeOf, controlsOf, streamInterval, type LiveChart } from './controls.ts';
import { DEFAULT_SETTINGS, type LiveSettings } from './markets.ts';

function status(state: LiveVenueStatus['state'], venue: LiveVenueStatus['venue'] = 'binance'): LiveVenueStatus {
  return {
    venue,
    state,
    latencyMs: 42,
    latencyKind: venue === 'binance' ? 'event-age' : 'rtt',
    connections: 1,
    streams: 3,
    reconnects: 0,
    rotations: 0,
    parseErrors: 0,
    lastError: null,
    nextAttemptMs: null,
  };
}

const ON: LiveSettings = { ...DEFAULT_SETTINGS, enabled: true };

describe('controlsOf', () => {
  it('follows the active chart, not the last market picked', () => {
    // The case seen on a real network: the picker was left on Hyperliquid while the chart showed Binance.
    const settings: LiveSettings = { ...ON, venue: 'hyperliquid', symbol: 'BTC', timeframe: '1m' };
    const chart: LiveChart = { venue: 'binance', symbol: 'BTCUSDT', timeframe: '1h' };
    expect(controlsOf(settings, chart)).toEqual({ venue: 'binance', symbol: 'BTCUSDT', timeframe: '1h', streaming: true });
  });

  it('shows the saved market when the active chart is not on a live venue', () => {
    const settings: LiveSettings = { ...ON, venue: 'hyperliquid', symbol: 'ETH', timeframe: '5m' };
    expect(controlsOf(settings, null)).toEqual({ venue: 'hyperliquid', symbol: 'ETH', timeframe: '5m', streaming: false });
  });

  it('streams an interval the venue lacks from the coarsest one that adds up to it', () => {
    expect(streamInterval('binance', '15m')).toBe('15m');
    expect(streamInterval('binance', '7m')).toBe('1m');
    expect(streamInterval('binance', '45m')).toBe('15m');
    expect(streamInterval('hyperliquid', '6h')).toBe('2h');
    const chart: LiveChart = { venue: 'binance', symbol: 'BTCUSDT', timeframe: '45m' };
    expect(controlsOf(ON, chart)).toEqual({ venue: 'binance', symbol: 'BTCUSDT', timeframe: '45m', streaming: true });
  });

  it('does not stream a chart timeframe finer than anything the venue has', () => {
    expect(streamInterval('hyperliquid', '30s')).toBeNull();
    const chart: LiveChart = { venue: 'hyperliquid', symbol: 'BTC', timeframe: '30s' };
    expect(controlsOf({ ...ON, timeframe: '5m' }, chart)).toEqual({ venue: 'hyperliquid', symbol: 'BTC', timeframe: '5m', streaming: false });
    // A saved timeframe the chart's venue lacks falls back to 1m.
    expect(controlsOf({ ...ON, timeframe: '30s' }, chart).timeframe).toBe('1m');
  });

  it('streams nothing while Live is off, but still shows the chart market', () => {
    const chart: LiveChart = { venue: 'hyperliquid', symbol: 'kPEPE', timeframe: '15m' };
    expect(controlsOf(DEFAULT_SETTINGS, chart)).toEqual({ venue: 'hyperliquid', symbol: 'kPEPE', timeframe: '15m', streaming: false });
  });
});

describe('badgeOf', () => {
  it('is off while Live is off, whatever the feed reports', () => {
    expect(badgeOf(false, true, true, status('live'))).toBe('off');
    expect(badgeOf(false, false, false, undefined)).toBe('off');
  });

  it('is offline without a network', () => {
    expect(badgeOf(true, false, true, status('live'))).toBe('offline');
    expect(badgeOf(true, false, false, undefined)).toBe('offline');
    expect(badgeOf(true, true, true, status('offline'))).toBe('offline');
  });

  it('is idle when the active chart is not streaming, even while another venue is live', () => {
    expect(badgeOf(true, true, false, undefined)).toBe('idle');
    expect(badgeOf(true, true, false, status('live'))).toBe('idle');
  });

  it("reports the active chart's venue connection", () => {
    expect(badgeOf(true, true, true, status('live'))).toBe('live');
    expect(badgeOf(true, true, true, status('reconnecting'))).toBe('reconnecting');
    expect(badgeOf(true, true, true, status('connecting'))).toBe('connecting');
    // No streams yet: the hub is syncing the server clock before it connects.
    expect(badgeOf(true, true, true, undefined)).toBe('connecting');
    expect(badgeOf(true, true, true, status('idle'))).toBe('connecting');
  });
});
