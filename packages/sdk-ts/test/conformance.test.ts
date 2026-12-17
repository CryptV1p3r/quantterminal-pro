import { describe, expect, it } from 'vitest';

import {
  DecodeError,
  PRIMITIVE_NAMES,
  decode,
  decodeNormalizedTick,
  isValidTimeframe,
  parsePrimitiveName,
  rMultipleAt,
  takeProfitQuantities,
  timeframeDurationMs,
  toWire,
  validate,
  validateNormalizedBar,
  type BracketOrder,
  type Issue,
  type VerifiedSignal,
} from '../src/index.ts';
import { loadSuite } from './fixtures.ts';

const sortIssues = (issues: Issue[]): string[] => issues.map((i) => `${i.code}@${i.field}`).sort();

describe.each(PRIMITIVE_NAMES)('%s conformance', (kind) => {
  const suite = loadSuite(kind);

  it('has cases in every list', () => {
    expect(suite.valid.length).toBeGreaterThan(0);
    expect(suite.invalid.length).toBeGreaterThan(0);
    expect(suite.malformed.length).toBeGreaterThan(0);
  });

  it.each(suite.valid.map((c) => [c.name, c.value] as const))('valid: %s', (_name, raw) => {
    const value = decode(kind, raw);
    expect(validate(kind, value)).toEqual([]);
    expect(decode(kind, toWire(value))).toEqual(value);
  });

  it.each(suite.invalid.map((c) => [c.name, c] as const))('invalid: %s', (_name, c) => {
    const value = decode(kind, c.value);
    expect(sortIssues(validate(kind, value))).toEqual(sortIssues(c.issues));
  });

  it.each(suite.malformed.map((c) => [c.name, c.value] as const))('malformed: %s', (_name, raw) => {
    expect(() => decode(kind, raw)).toThrow(DecodeError);
  });
});

describe('wire format details', () => {
  it('serializes ts_ns as a decimal string and omits absent optionals', () => {
    const tick = decodeNormalizedTick({
      symbol: 'BTC-USDT',
      venue: 'binance',
      ts_ns: '9223372036854775807',
      price: 1,
      size: 1,
      aggressor_side: 'BUY',
      trade_id: '1',
    });
    expect(tick.ts_ns).toBe(9223372036854775807n);
    const wire = toWire(tick);
    expect(wire.ts_ns).toBe('9223372036854775807');
    expect('level2_delta' in wire).toBe(false);
  });

  it.each([' 5', '+5', '5 ', '1e3', ''])('rejects non-canonical nanosecond string %j', (bad) => {
    expect(() =>
      decodeNormalizedTick({ symbol: 'X', venue: 'v', ts_ns: bad, price: 1, size: 1, aggressor_side: 'BUY', trade_id: '1' }),
    ).toThrow(DecodeError);
  });

  it('reports the path of a decode error', () => {
    const suite = loadSuite('BracketOrder');
    const raw = structuredClone(suite.valid[0]?.value) as { take_profit_legs: Array<Record<string, unknown>> };
    const leg = raw.take_profit_legs[1];
    if (leg === undefined) throw new Error('fixture has two legs');
    leg.status = 'OPEN';
    expect(() => decode('BracketOrder', raw)).toThrow(/take_profit_legs\[1\]\.status/);
  });
});

describe('rules shared with Rust and Python', () => {
  it('suppresses dependent rules when a value is not finite', () => {
    const issues = validateNormalizedBar({
      symbol: 'BTC-USDT',
      venue: 'binance',
      asset_class: 'CRYPTO',
      timeframe: '1m',
      ts_open: 0,
      open: Number.NaN,
      high: 1,
      low: 2,
      close: 1.5,
      volume: Number.POSITIVE_INFINITY,
      quote_volume: 0,
      trades_count: 0,
    });
    expect(issues).toEqual([
      { code: 'NOT_FINITE', field: 'open' },
      { code: 'NOT_FINITE', field: 'volume' },
    ]);
  });

  it('parses the timeframe grammar', () => {
    for (const ok of ['1s', '1m', '5m', '15m', '1h', '4h', '1d', '1w', '1M', '120m']) expect(isValidTimeframe(ok)).toBe(true);
    for (const bad of ['', 'm', '0m', '01m', '1min', '1y', '1 m', '-1m', '1.5h', '99999999999m']) expect(isValidTimeframe(bad)).toBe(false);
    expect(timeframeDurationMs('4h')).toBe(14_400_000);
    expect(timeframeDurationMs('1M')).toBeUndefined();
  });

  it('computes leg quantities and R multiples', () => {
    const order = decode('BracketOrder', loadSuite('BracketOrder').valid[0]?.value) as BracketOrder;
    expect(takeProfitQuantities(order)).toEqual([0.25, 0.25]);
    const signal = decode('VerifiedSignal', loadSuite('VerifiedSignal').valid[1]?.value) as VerifiedSignal;
    expect(rMultipleAt(signal, 3700)).toBe(2);
    expect(rMultipleAt(signal, 4000)).toBe(-1);
  });

  it('resolves primitive names', () => {
    expect(parsePrimitiveName('normalized_bars')).toBe('NormalizedBar');
    expect(parsePrimitiveName('VerifiedSignal')).toBe('VerifiedSignal');
    expect(() => parsePrimitiveName('Candle')).toThrow(/unknown primitive/);
  });
});
