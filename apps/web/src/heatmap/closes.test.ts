import type { FundHoldings } from '@quantterminal/sdk';
import { describe, expect, it } from 'vitest';

import { ClosesStore, closingChange, withSession, type Session } from './closes.ts';
import type { FeedCache } from './feeds.ts';

const DAY = 86_400_000;
const MONDAY = Date.UTC(2026, 11, 21);

/** A fund's file: `[ticker, price, shares]` rows. */
const fund = (asOf: number | null, rows: readonly (readonly [string, number | null, number])[]): FundHoldings =>
  ({ asOf, holdings: rows.map(([symbol, price, shares]) => ({ symbol, name: symbol, sector: '', weight: 1, value: price === null ? null : price * shares, price })) }) as unknown as FundHoldings;

const session = (daysAgo: number, closes: Session['closes']): Session => ({ date: MONDAY - daysAgo * DAY, closes });

describe('withSession', () => {
  it('keeps sessions newest first and adds the funds of one session to each other', () => {
    let history = withSession([], fund(MONDAY - 3 * DAY, [['AAPL', 100, 10]]));
    history = withSession(history, fund(MONDAY, [['AAPL', 102, 10], ['CASH', null, 1]]));
    history = withSession(history, fund(MONDAY, [['BRK B', 480, 2]]));
    expect(history).toEqual([
      { date: MONDAY, closes: { AAPL: [102, 10], BRKB: [480, 2] } },
      { date: MONDAY - 3 * DAY, closes: { AAPL: [100, 10] } },
    ]);
  });

  it('returns the same history for a file that says nothing new', () => {
    const history = withSession([], fund(MONDAY, [['AAPL', 100, 10]]));
    expect(withSession(history, fund(MONDAY, [['AAPL', 100, 10]]))).toBe(history);
    expect(withSession(history, fund(null, [['MSFT', 1, 1]]))).toBe(history);
    expect(withSession(history, fund(MONDAY + DAY, []))).toBe(history);
  });

  it('forgets sessions past a month of trading', () => {
    let history: readonly Session[] = [];
    for (let i = 0; i < 40; i += 1) history = withSession(history, fund(MONDAY + i * DAY, [['AAPL', 100 + i, 10]]));
    expect(history).toHaveLength(26);
    expect(history[0]?.date).toBe(MONDAY + 39 * DAY);
  });
});

describe('closingChange', () => {
  it('compares the last two closes, over a weekend too', () => {
    const at = closingChange([session(0, { AAPL: [102, 10] }), session(3, { AAPL: [100, 10] })], 'AAPL');
    expect(at).toMatchObject({ date: MONDAY, price: 102 });
    expect(at?.change['24h']).toBeCloseTo(0.02, 12);
    expect(at?.change).not.toHaveProperty('7d');
  });

  it('gives longer windows once the sessions reach back far enough', () => {
    const history = [session(0, { AAPL: [110, 10] }), session(1, { AAPL: [100, 10] }), session(8, { AAPL: [88, 10] }), session(31, { AAPL: [55, 20] })];
    const change = closingChange(history, 'AAPL')?.change;
    expect(change?.['24h']).toBeCloseTo(0.1, 12);
    expect(change?.['7d']).toBeCloseTo(0.25, 12);
    // Twice the price with half the shares is a reverse split.
    expect(change?.['30d']).toBeNull();
  });

  it('does not call a split a crash, nor a crash a split', () => {
    expect(closingChange([session(0, { X: [10, 100] }), session(1, { X: [100, 10] })], 'X')).toBeNull();
    expect(closingChange([session(0, { X: [50, 10] }), session(1, { X: [100, 10] })], 'X')?.change['24h']).toBe(-0.5);
  });

  it('says nothing of a day when the sessions between are missing', () => {
    expect(closingChange([session(0, { X: [11, 1] }), session(20, { X: [10, 1] })], 'X')).toBeNull();
    expect(closingChange([session(0, { X: [11, 1] })], 'X')).toBeNull();
    expect(closingChange([], 'X')).toBeNull();
    expect(closingChange([session(0, { X: [11, 1] }), session(1, {})], 'X')).toBeNull();
  });
});

describe('ClosesStore', () => {
  const memoryCache = (): FeedCache & { kept: Map<string, { at: number; value: unknown }> } => {
    const kept = new Map<string, { at: number; value: unknown }>();
    return { kept, get: async (key) => kept.get(key) ?? null, set: async (key, stored) => void kept.set(key, stored) };
  };

  it('continues with the sessions of the last visit', async () => {
    const cache = memoryCache();
    await new ClosesStore(cache).add([fund(MONDAY - 3 * DAY, [['AAPL', 100, 10]])]);
    const store = new ClosesStore(cache);
    let told = 0;
    store.subscribe(() => (told += 1));
    await store.add([fund(MONDAY, [['AAPL', 101, 10]])]);
    expect(store.sessions().map((s) => s.date)).toEqual([MONDAY, MONDAY - 3 * DAY]);
    await store.add([fund(MONDAY, [['AAPL', 101, 10]])]);
    expect(told).toBe(1);
  });

  it('works without a cache', async () => {
    const store = new ClosesStore({ get: () => Promise.reject(new Error('private window')), set: () => Promise.reject(new Error('private window')) });
    await store.add([fund(MONDAY, [['AAPL', 101, 10]])]);
    expect(store.sessions()).toHaveLength(1);
  });
});
