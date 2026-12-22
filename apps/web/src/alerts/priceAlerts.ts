/**
 * Price alerts that need no server: a level on an instrument, watched by this page while it is
 * open. (Smart alerts, which the OMS watches, keep working with the page closed.) Kept in local
 * storage; what fired is kept with the alert.
 */

import type { NormalizedBar } from '@quantterminal/sdk';

export const CONDITIONS = ['crossing', 'crossing_up', 'crossing_down', 'above', 'below', 'entering', 'leaving', 'rising', 'falling', 'moving'] as const;
export type Condition = (typeof CONDITIONS)[number];

/** Conditions about a price channel, which has two edges. */
export const isChannel = (condition: Condition): boolean => condition === 'entering' || condition === 'leaving';
/** Conditions about a move of so many percent from a price. */
export const isMove = (condition: Condition): boolean => condition === 'rising' || condition === 'falling' || condition === 'moving';

export const CONDITION_LABELS: Record<Condition, string> = {
  crossing: 'Crosses the price',
  crossing_up: 'Crosses up',
  crossing_down: 'Crosses down',
  above: 'Is above',
  below: 'Is below',
  entering: 'Enters a channel',
  leaving: 'Leaves a channel',
  rising: 'Rises by a percentage',
  falling: 'Falls by a percentage',
  moving: 'Moves by a percentage',
};

export interface PriceAlert {
  id: string;
  /** `symbol@venue`. */
  instrument: string;
  condition: Condition;
  /** The level; one edge of a channel; the price a move is measured from. */
  price: number;
  /** The other edge of a channel. */
  price2: number | null;
  /** How far a move goes, in percent of `price`. */
  percent: number | null;
  /** What the notice says; empty for the alert's own words. */
  message: string;
  /** Fire once and stop, or again on every crossing. */
  once: boolean;
  /** Play a sound with the notice. */
  sound: boolean;
  active: boolean;
  createdAt: number;
  /** When the alert stops by itself. */
  expiresAt: number | null;
  firedAt: number | null;
  /** The market's price when it last fired. */
  firedPrice: number | null;
  fires: number;
}

/** What an alert watches for. */
export type Watch = Pick<PriceAlert, 'condition' | 'price' | 'price2' | 'percent'>;

/** Whether the numbers a condition needs are there and make sense. A move is measured from a price above zero. */
export function isComplete({ condition, price, price2, percent }: Watch): boolean {
  if (!Number.isFinite(price)) return false;
  if (isChannel(condition)) return price2 !== null && Number.isFinite(price2) && price2 !== price;
  // A price cannot fall by more than all of itself.
  if (isMove(condition)) return price > 0 && percent !== null && percent > 0 && (condition === 'rising' ? percent <= 100_000 : percent < 100);
  return true;
}

/** The prices an alert waits for, with the id its line on the chart goes by. */
export function levelsOf({ id, condition, price, price2, percent }: Watch & Pick<PriceAlert, 'id'>): { id: string; price: number }[] {
  if (isChannel(condition)) return [{ id, price }, ...(price2 === null ? [] : [{ id: `${id}${OTHER}`, price: price2 }])];
  if (!isMove(condition)) return [{ id, price }];
  const share = (percent ?? 0) / 100;
  return [...(condition === 'falling' ? [] : [{ id, price: price * (1 + share) }]), ...(condition === 'rising' ? [] : [{ id: `${id}${OTHER}`, price: price * (1 - share) }])];
}

/** Ends the line id of a channel's other edge and of the lower end of a move. */
const OTHER = '/2';
/** The alert a line on the chart belongs to. */
export const alertIdOf = (line: string): string => (line.endsWith(OTHER) ? line.slice(0, -OTHER.length) : line);

/** What dragging the line `line` of `alert` to `price` changes, or `null` where the line cannot go. */
export function dragged(alert: PriceAlert, line: string, price: number): Partial<PriceAlert> | null {
  const other = line.endsWith(OTHER);
  if (!isMove(alert.condition)) return other ? { price2: price } : { price };
  const share = (price / alert.price - 1) * (other ? -1 : 1);
  const percent = Math.round(share * 10_000) / 100;
  return percent > 0 ? { percent } : null;
}

/** The last thing an alert saw of its market. */
export interface Seen {
  /** The series it was read from. */
  series: string;
  ts: number;
  price: number;
  high: number;
  low: number;
}

/** What the newest bar says now. */
export const seenOf = (bar: NormalizedBar, series: string): Seen => ({ series, ts: bar.ts_open, price: bar.close, high: bar.high, low: bar.low });

/** The lowest and highest price between two looks at a market, including highs and lows the bar made in between. */
function between(before: Seen, now: Seen): [number, number] {
  // A bar of another interval reaches back before the last look: only the price counts then.
  if (before.series !== now.series) return [Math.min(before.price, now.price), Math.max(before.price, now.price)];
  const newBar = now.ts !== before.ts;
  const high = newBar || now.high > before.high ? now.high : now.price;
  const low = newBar || now.low < before.low ? now.low : now.price;
  return [Math.min(before.price, now.price, low), Math.max(before.price, now.price, high)];
}

/**
 * Whether `alert` fires going from `before` to `now`. Lines and channels need a look before to be crossed. `above`,
 * `below` and the moves do not: they say where the price is, so one that is there on the first look fires.
 */
export function fires(alert: Watch, before: Seen | null, now: Seen): boolean {
  const { condition, price } = alert;
  if (!isComplete(alert)) return false;
  // Staying above is not a new event: only the move into the state fires.
  if (condition === 'above') return now.price > price && (before === null || before.price <= price);
  if (condition === 'below') return now.price < price && (before === null || before.price >= price);
  const [low, high] = before === null ? [now.price, now.price] : between(before, now);
  if (isMove(condition)) {
    const share = (alert.percent ?? 0) / 100;
    const rose = high >= price * (1 + share);
    const fell = low <= price * (1 - share);
    return condition === 'rising' ? rose : condition === 'falling' ? fell : rose || fell;
  }
  if (before === null) return false;
  if (isChannel(condition)) {
    const [bottom, top] = [Math.min(price, alert.price2 ?? price), Math.max(price, alert.price2 ?? price)];
    const inside = before.price >= bottom && before.price <= top;
    return condition === 'entering' ? !inside && high >= bottom && low <= top : inside && (high > top || low < bottom);
  }
  const up = before.price < price && high >= price;
  const down = before.price > price && low <= price;
  return condition === 'crossing' ? up || down : condition === 'crossing_up' ? up : down;
}

/** `alert` after it fired at `time` with the market at `price`. A move that goes on is measured from there. */
export const fired = (alert: PriceAlert, time: number, price: number): PriceAlert => ({
  ...alert,
  firedAt: time,
  firedPrice: price,
  fires: alert.fires + 1,
  active: !alert.once,
  ...(!alert.once && isMove(alert.condition) && price > 0 ? { price } : {}),
});

export const isExpired = (alert: Pick<PriceAlert, 'expiresAt'>, now: number): boolean => alert.expiresAt !== null && alert.expiresAt <= now;

/** What changes when a stopped alert watches again: an end that has passed is taken away, and a move that fired starts from the price it fired at. */
export const resumed = (alert: PriceAlert, now: number): Partial<PriceAlert> => ({
  active: true,
  ...(isExpired(alert, now) ? { expiresAt: null } : {}),
  ...(isMove(alert.condition) && alert.firedPrice !== null && alert.firedPrice > 0 ? { price: alert.firedPrice } : {}),
});

const symbolOf = (instrument: string) => instrument.split('@')[0] ?? instrument;

const VERBS: Record<Condition, string> = {
  crossing: 'crosses',
  crossing_up: 'crosses up through',
  crossing_down: 'crosses down through',
  above: 'is above',
  below: 'is below',
  entering: 'enters',
  leaving: 'leaves',
  rising: 'rises',
  falling: 'falls',
  moving: 'moves',
};

/** `BTCUSDT crosses 87,000.00`, or the user's own words. */
export function alertText(alert: Watch & Pick<PriceAlert, 'instrument' | 'message'>, format: (price: number) => string): string {
  if (alert.message !== '') return alert.message;
  const start = `${symbolOf(alert.instrument)} ${VERBS[alert.condition]}`;
  if (isMove(alert.condition)) return `${start} ${alert.percent ?? 0}% from ${format(alert.price)}`;
  if (!isChannel(alert.condition) || alert.price2 === null) return `${start} ${format(alert.price)}`;
  return `${start} ${format(Math.min(alert.price, alert.price2))} to ${format(Math.max(alert.price, alert.price2))}`;
}

export const STORAGE_KEY = 'qt.price-alerts';
export const MAX_ALERTS = 200;

const number = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);

/** Stored alerts with every field checked; what cannot be read is left out. */
export function readAlerts(raw: string | null): PriceAlert[] {
  try {
    const list: unknown = JSON.parse(raw ?? '[]');
    if (!Array.isArray(list)) return [];
    return list.slice(0, MAX_ALERTS).flatMap((x: unknown): PriceAlert[] => {
      if (typeof x !== 'object' || x === null) return [];
      const v = x as Record<string, unknown>;
      if (typeof v.id !== 'string' || typeof v.instrument !== 'string' || !v.instrument.includes('@') || !CONDITIONS.includes(v.condition as Condition)) return [];
      if (typeof v.price !== 'number') return [];
      const watch: Watch = { condition: v.condition as Condition, price: v.price, price2: number(v.price2), percent: number(v.percent) };
      if (!isComplete(watch)) return [];
      return [
        {
          id: v.id,
          instrument: v.instrument,
          ...watch,
          message: typeof v.message === 'string' ? v.message.slice(0, 200) : '',
          once: v.once !== false,
          sound: v.sound === true,
          active: v.active === true,
          createdAt: number(v.createdAt) ?? 0,
          expiresAt: number(v.expiresAt),
          firedAt: number(v.firedAt),
          firedPrice: number(v.firedPrice),
          fires: typeof v.fires === 'number' && v.fires >= 0 ? v.fires : 0,
        },
      ];
    });
  } catch {
    return [];
  }
}
