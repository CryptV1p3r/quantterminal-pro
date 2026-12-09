/** Shared E2E fixtures: a deterministic NormalizedBar series. */
export function bars(count: number, startMs = Date.UTC(2026, 0, 2, 14, 30)) {
  let price = 100;
  return Array.from({ length: count }, (_, i) => {
    const open = price;
    const close = open + Math.sin(i / 5) * 0.8;
    price = close;
    return {
      symbol: 'ESZ6',
      venue: 'cme',
      asset_class: 'FUTURES',
      timeframe: '1m',
      ts_open: startMs + i * 60_000,
      open,
      high: Math.max(open, close) + 0.25,
      low: Math.min(open, close) - 0.25,
      close,
      volume: 100 + i,
      quote_volume: (100 + i) * close,
      trades_count: 10 + i,
    };
  });
}
