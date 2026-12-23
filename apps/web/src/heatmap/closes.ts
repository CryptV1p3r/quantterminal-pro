/**
 * Closing prices from the index funds' holdings files, kept session by session on this device. Not
 * every member of an index has a live price; two sessions of closes say what the others did.
 */

import type { FundHoldings, QuoteWindow } from '@quantterminal/sdk';

import type { FeedCache } from './feeds.ts';
import { tickerOf } from './model.ts';

/** One session: per ticker its close and how many shares the fund held (to recognise a split). */
export interface Session {
  date: number;
  closes: Record<string, readonly [price: number, shares: number | null]>;
}

const DAY_MS = 86_400_000;
/** Enough for a change over 30 days. */
const MAX_SESSIONS = 26;
/** Windows closes can answer, with their length and how much older than that a close may be. */
const WINDOWS: readonly (readonly [QuoteWindow, number])[] = [
  ['7d', 7 * DAY_MS],
  ['30d', 30 * DAY_MS],
];
/** Days a window may start early: a weekend with a holiday next to it. */
const SLACK_MS = 4 * DAY_MS;

/** `history` with the closes of `fund`'s session, newest first. Funds of one session add to each other. */
export function withSession(history: readonly Session[], fund: FundHoldings): readonly Session[] {
  const date = fund.asOf;
  if (date === null) return history;
  const closes: Record<string, readonly [number, number | null]> = {};
  for (const h of fund.holdings) {
    if (h.price !== null && h.price > 0) closes[tickerOf(h.symbol)] = [h.price, h.value === null ? null : h.value / h.price];
  }
  const known = history.find((s) => s.date === date);
  const added = Object.keys(closes);
  if (added.length === 0 || (known !== undefined && added.every((t) => known.closes[t] !== undefined))) return history;
  return [...history.filter((s) => s.date !== date), { date, closes: { ...known?.closes, ...closes } }].sort((a, b) => b.date - a.date).slice(0, MAX_SESSIONS);
}

/** The change between two closes, or `null` over a split: the price falls to a fraction while the shares multiply. */
function change(now: Session['closes'][string], then: Session['closes'][string] | undefined): number | null {
  if (then === undefined) return null;
  const ratio = now[0] / then[0];
  if ((ratio < 0.7 || ratio > 1.4) && now[1] !== null && then[1] !== null && Math.abs((now[1] / then[1]) * ratio - 1) < 0.2) return null;
  return ratio - 1;
}

export interface ClosingChange {
  /** The session of `price`, epoch ms. */
  date: number;
  price: number;
  /** `24h` is the last session: its close against the close before it. */
  change: Partial<Record<QuoteWindow, number | null>>;
}

/** What `symbol` did by its closes, or `null` without two sessions of it. */
export function closingChange(history: readonly Session[], symbol: string): ClosingChange | null {
  const ticker = tickerOf(symbol);
  const [last, before] = history;
  const now = last?.closes[ticker];
  if (last === undefined || before === undefined || now === undefined) return null;
  // A gap of more than a long weekend is not one session's change.
  const day = last.date - before.date <= SLACK_MS + DAY_MS ? change(now, before.closes[ticker]) : null;
  const out: Partial<Record<QuoteWindow, number | null>> = { '24h': day };
  for (const [window, length] of WINDOWS) {
    const from = history.find((s) => s.date <= last.date - length && s.date >= last.date - length - SLACK_MS);
    if (from !== undefined) out[window] = change(now, from.closes[ticker]);
  }
  return Object.values(out).some((v) => v !== null) ? { date: last.date, price: now[0], change: out } : null;
}

const KEY = 'closes';

/** The sessions seen so far, on this device and in memory. */
export class ClosesStore {
  private history: readonly Session[] = [];
  private readonly listeners = new Set<() => void>();
  private restored: Promise<void> | null = null;

  constructor(private readonly cache: FeedCache) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  sessions = (): readonly Session[] => this.history;

  async add(funds: readonly FundHoldings[]): Promise<void> {
    this.restored ??= this.cache.get(KEY).then(
      (stored) => {
        if (stored !== null) this.history = stored.value as readonly Session[];
      },
      () => undefined,
    );
    await this.restored;
    const before = this.history;
    this.history = funds.reduce(withSession, before);
    if (this.history === before) return;
    for (const listener of this.listeners) listener();
    await this.cache.set(KEY, { at: Date.now(), value: this.history }).catch(() => undefined);
  }
}
