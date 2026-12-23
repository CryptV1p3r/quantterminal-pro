/**
 * Price alerts that need no server: the price or a line of an indicator against a level, a line of
 * a drawing or another indicator, watched by this page while it is open. (Smart alerts, which the
 * OMS watches, keep working with the page closed.) Kept in local storage; what fired is kept with
 * the alert.
 */

import { timeframeDurationMs, type NormalizedBar } from '@quantterminal/sdk';

import { readInstance, type ParamValue } from '../indicators/instance.ts';

export const CONDITIONS = ['crossing', 'crossing_up', 'crossing_down', 'above', 'below', 'entering', 'leaving', 'rising', 'falling', 'moving'] as const;
export type Condition = (typeof CONDITIONS)[number];

/** Conditions about a price channel, which has two edges. */
export const isChannel = (condition: Condition): boolean => condition === 'entering' || condition === 'leaving';
/** Conditions about a move of so many percent from a price. */
export const isMove = (condition: Condition): boolean => condition === 'rising' || condition === 'falling' || condition === 'moving';

/** Conditions about reaching something, as opposed to being somewhere. */
export const isEvent = (condition: Condition): boolean => condition.startsWith('crossing') || isChannel(condition);

export const CONDITION_LABELS: Record<Condition, string> = {
  crossing: 'Crosses',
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

/** One line of an indicator, with the inputs it had when the alert was made: changing the chart changes no alert. */
export interface IndicatorRef {
  kind: 'indicator';
  id: string;
  params: Record<string, ParamValue>;
  output: string;
  /** `RSI 14`, as the notice says it. */
  name: string;
}

/** A line of a drawing, or the two around its area. An alert follows them when the drawing is moved. */
export interface DrawingRef {
  kind: 'drawing';
  drawing: string;
  line: string;
  /** The other edge, for entering and leaving. */
  line2: string | null;
  /** The drawing is straight on a logarithmic scale. */
  log: boolean;
  /** `the trend line`, as the notice says it. */
  name: string;
}

/** One thing an alert watches for. */
export interface Clause {
  /** What is watched: a line of an indicator, or the price. */
  source: IndicatorRef | null;
  condition: Condition;
  /** A line in the place of `price` (and `price2`). */
  against: IndicatorRef | DrawingRef | null;
  /** The level; one edge of a channel; the price a move is measured from. */
  price: number;
  /** The other edge of a channel. */
  price2: number | null;
  /** How far a move goes, in percent of `price`. */
  percent: number | null;
}

/** Conditions an alert can have beside its first. */
export const MAX_MORE = 4;

export interface PriceAlert extends Clause {
  id: string;
  /** `symbol@venue`. */
  instrument: string;
  /** What has to hold at the same bar. */
  more: Clause[];
  /** The interval whose bars indicators and drawings are read on; `null` where the price alone is enough. */
  timeframe: string | null;
  /** Look only at bars that have closed. */
  atClose: boolean;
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

/** What a condition asks for in numbers. */
export type Watch = Pick<Clause, 'condition' | 'price' | 'price2' | 'percent'>;
type AsksFor = Watch & Partial<Pick<Clause, 'source' | 'against'>>;

/** The price against numbers and nothing else, looked at whenever it changes. The rest is worked out on bars. */
export const isPlain = (clause: Pick<Clause, 'source' | 'against'>): boolean => clause.source === null && clause.against?.kind !== 'indicator';
/** Whether an alert is looked at bar by bar instead of at every price. */
export const needsBars = (alert: Pick<PriceAlert, 'source' | 'against' | 'more' | 'atClose'>): boolean => alert.atClose || alert.more.length > 0 || !isPlain(alert);
/** The interval an alert reads bars of, `null` when it needs none. */
export const barsFor = (alert: Pick<PriceAlert, 'source' | 'against' | 'more' | 'atClose' | 'timeframe'>): string | null => (needsBars(alert) || alert.against !== null ? alert.timeframe : null);
export const clausesOf = (alert: PriceAlert): readonly Clause[] => [alert, ...alert.more];

/** Whether the numbers a condition needs are there and make sense. A move is measured from a price above zero. */
export function isComplete({ condition, price, price2, percent, source = null, against = null }: AsksFor): boolean {
  if (isMove(condition) && (source !== null || against !== null)) return false;
  if (against !== null) return isChannel(condition) ? against.kind === 'drawing' && against.line2 !== null : true;
  if (!Number.isFinite(price)) return false;
  if (isChannel(condition)) return price2 !== null && Number.isFinite(price2) && price2 !== price;
  // A price cannot fall by more than all of itself.
  if (isMove(condition)) return price > 0 && percent !== null && percent > 0 && (condition === 'rising' ? percent <= 100_000 : percent < 100);
  return true;
}

/** Ends the line id of a channel's other edge and of the lower end of a move. */
const OTHER = '/2';
/** Starts the line id of the conditions after the first, which are counted from 1. */
const MORE = '/c';
/** The alert a line on the chart belongs to. */
export const alertIdOf = (line: string): string => line.split('/')[0] ?? line;

function levelsIn(id: string, { source, against, condition, price, price2, percent }: Clause): { id: string; price: number }[] {
  // Levels of an indicator belong on its own scale, and lines are on the chart already.
  if (source !== null || against !== null) return [];
  if (isChannel(condition)) return [{ id, price }, ...(price2 === null ? [] : [{ id: `${id}${OTHER}`, price: price2 }])];
  if (!isMove(condition)) return [{ id, price }];
  const share = (percent ?? 0) / 100;
  return [...(condition === 'falling' ? [] : [{ id, price: price * (1 + share) }]), ...(condition === 'rising' ? [] : [{ id: `${id}${OTHER}`, price: price * (1 - share) }])];
}

/** The prices an alert waits for, with the id its line on the chart goes by. */
export const levelsOf = (alert: PriceAlert): { id: string; price: number }[] => clausesOf(alert).flatMap((clause, i) => levelsIn(i === 0 ? alert.id : `${alert.id}${MORE}${i}`, clause));

/** What dragging the line `line` of `alert` to `price` changes, or `null` where the line cannot go. */
export function dragged(alert: PriceAlert, line: string, price: number): Partial<PriceAlert> | null {
  const other = line.endsWith(OTHER);
  const nth = Number(/\/c(\d+)/.exec(line)?.[1] ?? 0);
  const clause = clausesOf(alert)[nth];
  if (clause === undefined) return null;
  const change = (): Partial<Clause> | null => {
    if (!isMove(clause.condition)) return other ? { price2: price } : { price };
    const share = (price / clause.price - 1) * (other ? -1 : 1);
    const percent = Math.round(share * 10_000) / 100;
    return percent > 0 ? { percent } : null;
  };
  const changed = change();
  return changed === null || nth === 0 ? changed : { more: alert.more.map((c, i) => (i === nth - 1 ? { ...c, ...changed } : c)) };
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

export type Levels = Pick<Watch, 'price' | 'price2'>;

/** `price` seen from levels that moved from `was` to `now`: on the same side of them and as far away, so that a line coming to the price is not the price crossing it twice. */
function carried(price: number, was: Levels, now: Levels): number {
  if (was.price2 === null || now.price2 === null) return price + (now.price - was.price);
  const [wasLow, wasHigh, low, high] = [Math.min(was.price, was.price2), Math.max(was.price, was.price2), Math.min(now.price, now.price2), Math.max(now.price, now.price2)];
  return price < wasLow ? price + (low - wasLow) : price > wasHigh ? price + (high - wasHigh) : Math.min(high, Math.max(low, price));
}

/**
 * Whether `alert` fires going from `before` to `now`. Lines and channels need a look before to be crossed. `above`,
 * `below` and the moves do not: they say where the price is, so one that is there on the first look fires.
 * `was` holds the levels at the look before, when they follow a drawing.
 */
export function fires(alert: Watch, earlier: Seen | null, now: Seen, was: Levels = alert): boolean {
  const { condition, price } = alert;
  if (!isComplete(alert)) return false;
  const before = earlier === null || (was.price === price && was.price2 === alert.price2) ? earlier : { ...earlier, price: carried(earlier.price, was, alert) };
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

/** What a clause asks, without its subject: `crosses 87,000.00`, `is above EMA 50`, `enters the rectangle`. */
function asks({ source, condition, against, price, price2, percent }: Clause, format: (price: number) => string): string {
  const verb = VERBS[condition];
  if (against !== null) return `${verb} ${against.name}`;
  if (isMove(condition)) return `${verb} ${percent ?? 0}% from ${format(price)}`;
  const text = source === null ? format : String;
  if (!isChannel(condition) || price2 === null) return `${verb} ${text(price)}`;
  return `${verb} ${text(Math.min(price, price2))} to ${text(Math.max(price, price2))}`;
}

/** `BTCUSDT crosses 87,000.00`, `BTCUSDT RSI 14 is below 30 and the price is above EMA 50`, or the user's own words. */
export function alertText(alert: Clause & Pick<PriceAlert, 'instrument' | 'message' | 'more'>, format: (price: number) => string): string {
  if (alert.message !== '') return alert.message;
  const first = `${symbolOf(alert.instrument)}${alert.source === null ? '' : ` ${alert.source.name}`} ${asks(alert, format)}`;
  return [first, ...alert.more.map((c) => `${c.source === null ? 'the price' : c.source.name} ${asks(c, format)}`)].join(' and ');
}

export const STORAGE_KEY = 'qt.price-alerts';
export const MAX_ALERTS = 200;

const number = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);

const text = (value: unknown, most = 64): string | null => (typeof value === 'string' && value !== '' ? value.slice(0, most) : null);

function readRef(value: unknown): IndicatorRef | DrawingRef | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  const name = text(v.name, 120);
  if (name === null) return null;
  if (v.kind === 'drawing') {
    const [drawing, line] = [text(v.drawing, 128), text(v.line)];
    return drawing === null || line === null ? null : { kind: 'drawing', drawing, line, line2: text(v.line2), log: v.log === true, name };
  }
  const output = text(v.output, 120);
  if (v.kind !== 'indicator' || output === null) return null;
  // The same rules as for an indicator on a chart.
  const instance = readInstance({ key: 'alert', id: v.id, params: v.params });
  return instance === null ? null : { kind: 'indicator', id: instance.id, params: instance.params, output, name };
}

function readClause(value: unknown): Clause | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  if (!CONDITIONS.includes(v.condition as Condition) || typeof v.price !== 'number') return null;
  const [source, against] = [readRef(v.source), readRef(v.against)];
  // A reference that cannot be read would turn the alert into another one.
  if ((v.source != null && source?.kind !== 'indicator') || (v.against != null && against === null)) return null;
  const clause: Clause = { source: source?.kind === 'indicator' ? source : null, condition: v.condition as Condition, against, price: v.price, price2: number(v.price2), percent: number(v.percent) };
  return isComplete(clause) ? clause : null;
}

/** Stored alerts with every field checked; what cannot be read is left out. */
export function readAlerts(raw: string | null): PriceAlert[] {
  try {
    const list: unknown = JSON.parse(raw ?? '[]');
    if (!Array.isArray(list)) return [];
    return list.slice(0, MAX_ALERTS).flatMap((x: unknown): PriceAlert[] => {
      if (typeof x !== 'object' || x === null) return [];
      const v = x as Record<string, unknown>;
      if (typeof v.id !== 'string' || typeof v.instrument !== 'string' || !v.instrument.includes('@')) return [];
      const clause = readClause(v);
      const others = Array.isArray(v.more) ? v.more.slice(0, MAX_MORE).map(readClause) : [];
      const more = others.filter((c) => c !== null);
      if (clause === null || more.length !== others.length) return [];
      const alert: PriceAlert = {
        id: v.id,
        instrument: v.instrument,
        ...clause,
        more,
        timeframe: typeof v.timeframe === 'string' && timeframeDurationMs(v.timeframe) !== undefined ? v.timeframe : null,
        atClose: v.atClose === true,
        message: typeof v.message === 'string' ? v.message.slice(0, 200) : '',
        once: v.once !== false,
        sound: v.sound === true,
        active: v.active === true,
        createdAt: number(v.createdAt) ?? 0,
        expiresAt: number(v.expiresAt),
        firedAt: number(v.firedAt),
        firedPrice: number(v.firedPrice),
        fires: typeof v.fires === 'number' && v.fires >= 0 ? v.fires : 0,
      };
      // Bars of no interval cannot be read.
      return (needsBars(alert) || alert.against !== null) && alert.timeframe === null ? [] : [alert];
    });
  } catch {
    return [];
  }
}
