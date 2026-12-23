/**
 * Brackets of the OMS as a chart shows them: which chart they belong to, a line for the waiting
 * entry, the open position, the stop and every target, what each line is worth, where a line may
 * be dragged, and what happened between two looks at a bracket.
 */

import type { ChartMarker } from '../chart/ChartPane.tsx';
import type { ProfitText } from '../chart/settings.ts';
import { formatNumber, formatPercent } from '../ui/format.ts';
import { PALETTE } from '../ui/palette.ts';

export type Side = 'BUY' | 'SELL';

/** An order a bracket has at its venue. */
export interface VenueOrderRow {
  slot: string;
  role: string;
  status: string;
  qty: number;
  filled_qty: number;
  avg_fill_price: number | null;
  reason: string | null;
}

/** A bracket as `GET /v1/brackets` lists it and `/v1/stream` sends it. */
export interface BracketRow {
  order: {
    order_id: string;
    account_id: string;
    venue: string;
    symbol: string;
    side: Side;
    entry_type: string;
    entry_price: number;
    qty: number;
    take_profit_legs: { leg_id?: string | undefined; target_price: number; qty_fraction: number; status: string }[];
    stop_loss_leg: { stop_price: number; status: string };
  };
  state: string;
  terminal: boolean;
  position: number;
  entry_avg: number | null;
  realized_pnl: number;
  last_price: number | null;
  close_reason?: string | null;
  orders?: VenueOrderRow[];
  updated_at?: number;
}

const signOf = (side: Side) => (side === 'BUY' ? 1 : -1);

/** Quote currencies of the spot markets the live feed lists, the longer spelling of two first. */
const QUOTES = ['FDUSD', 'USDT', 'USDC', 'TUSD', 'USD1', 'BIDR', 'BUSD', 'USD', 'DAI', 'BTC', 'ETH', 'BNB', 'EUR', 'TRY', 'BRL', 'JPY', 'GBP', 'AUD', 'ARS', 'MXN', 'PLN', 'RON', 'UAH', 'ZAR', 'COP', 'CZK', 'IDR'] as const;

const partsOf = (instrument: string): [symbol: string, venue: string] => {
  const at = instrument.lastIndexOf('@');
  return at < 0 ? [instrument, ''] : [instrument.slice(0, at), instrument.slice(at + 1)];
};

/** The symbol the paper venue trades a chart's market under: `BTCUSDT@binance` is `BTC-USDT`, `BTC@hyperliquid` the perpetual `BTC-PERP`; others keep theirs. */
export function executionSymbol(instrument: string | null): string {
  if (instrument === null) return '';
  const [symbol, venue] = partsOf(instrument);
  if (venue === 'hyperliquid') return `${symbol}-PERP`;
  const quote = QUOTES.find((q) => symbol.endsWith(q) && symbol.length > q.length);
  return quote === undefined || symbol.includes('-') ? symbol : `${symbol.slice(0, -quote.length)}-${quote}`;
}

/** What two spellings of one market have in common. A perpetual and a spot pair are two markets. */
function marketOf(symbol: string, venue: string): string {
  if (symbol.endsWith('-PERP')) return `perp ${symbol.slice(0, -5)}`;
  // The Hyperliquid venue of the OMS names its perpetuals `BTC-USD`.
  if (venue.includes('hyperliquid')) return `perp ${symbol.replace(/-USD$/, '')}`;
  return symbol.replace(/:[A-Z]+$/, '').replace(/[-/]/g, '').toUpperCase();
}

/** Whether a chart of `instrument` (`symbol@venue`) shows the market an order trades on. */
export function tradesOn(order: Pick<BracketRow['order'], 'symbol' | 'venue'>, instrument: string | null): boolean {
  return instrument !== null && marketOf(...partsOf(instrument)) === marketOf(order.symbol, order.venue);
}

/** Take-profit and stop one percent and half a percent from `price`, on the side's correct sides. */
export function defaultExits(side: Side, price: number): { target: number; stop: number } {
  const sign = side === 'BUY' ? 1 : -1;
  const round = (v: number) => Number(v.toPrecision(6));
  return { target: round(price * (1 + sign * 0.01)), stop: round(price * (1 - sign * 0.005)) };
}

export type EntryType = 'MARKET' | 'LIMIT' | 'STOP_LIMIT';

/** What an order at `price` has to be so that it waits: a buy below the market is a limit, above it a stop. */
export function entryTypeAt(side: Side, price: number, last: number | null): Exclude<EntryType, 'MARKET'> {
  return last !== null && signOf(side) * (price - last) > 0 ? 'STOP_LIMIT' : 'LIMIT';
}

/** The worst price a stop entry takes once it is reached: a tenth of a percent past it. */
export const stopEntryLimit = (side: Side, trigger: number): number => Number((trigger + signOf(side) * Math.abs(trigger) * 0.001).toPrecision(8));

export type OrderPart = 'entry' | 'position' | 'target' | 'stop';

/** One line of a bracket on a chart. */
export interface OrderLine {
  /** `<bracket>:entry`, `:position`, `:stop` or `:target:<leg>`. */
  id: string;
  bracket: string;
  part: OrderPart;
  leg: string | null;
  /** The side of the bracket, not of the order the line stands for. */
  side: Side;
  entryType: string;
  venue: string;
  symbol: string;
  price: number;
  /** How much trades at the line. */
  qty: number;
  /** The price profit and loss are counted from. */
  from: number;
  name: string;
  movable: boolean;
  /** What closing the line does: take the entry back, or sell the position. */
  closes: 'cancel' | 'flatten' | null;
}

const ENTRY_NAMES: Record<string, string> = { LIMIT: 'limit', STOP_LIMIT: 'stop', MARKET: 'market' };
const DONE = new Set(['FILLED', 'CANCELLED']);

/** The lines of a bracket, entry first; none once it has ended. */
export function linesOf(b: BracketRow): OrderLine[] {
  if (b.terminal) return [];
  const { order } = b;
  const [bracket, side] = [order.order_id, order.side];
  const resting = b.orders?.filter((o) => o.role === 'ENTRY' && !['FILLED', 'CANCELLED', 'REJECTED'].includes(o.status)) ?? [];
  const filled = b.entry_avg !== null;
  // Without the venue's orders a bracket nothing has filled is one that waits.
  const waiting = b.orders === undefined ? !filled : resting.length > 0 || !filled;
  const from = b.entry_avg ?? order.entry_price;
  const common = { bracket, side, entryType: order.entry_type, venue: order.venue, symbol: order.symbol, from, leg: null };
  const lines: OrderLine[] = [];
  if (waiting) {
    const left = resting.reduce((sum, o) => sum + Math.max(0, o.qty - o.filled_qty), 0);
    lines.push({
      ...common,
      id: `${bracket}:entry`,
      part: 'entry',
      price: order.entry_price,
      qty: filled && left > 0 ? left : order.qty,
      name: `${side === 'BUY' ? 'Buy' : 'Sell'} ${ENTRY_NAMES[order.entry_type] ?? order.entry_type.toLowerCase()}`,
      movable: !filled && order.entry_type !== 'MARKET',
      closes: 'cancel',
    });
  }
  if (b.position !== 0) lines.push({ ...common, id: `${bracket}:position`, part: 'position', price: from, qty: Math.abs(b.position), name: side === 'BUY' ? 'Long' : 'Short', movable: false, closes: 'flatten' });
  const open = b.position !== 0 ? Math.abs(b.position) : order.qty;
  const legs = order.take_profit_legs;
  legs.forEach((leg, i) => {
    if (DONE.has(leg.status)) return;
    const id = leg.leg_id ?? String(i + 1);
    lines.push({ ...common, id: `${bracket}:target:${id}`, part: 'target', leg: id, price: leg.target_price, qty: order.qty * leg.qty_fraction, name: legs.length > 1 ? `Target ${i + 1}` : 'Target', movable: leg.leg_id !== undefined, closes: null });
  });
  if (!DONE.has(order.stop_loss_leg.status)) lines.push({ ...common, id: `${bracket}:stop`, part: 'stop', price: order.stop_loss_leg.stop_price, qty: open, name: 'Stop', movable: true, closes: null });
  return lines;
}

/** What the line makes or loses if it trades at `price`. An entry makes nothing yet. */
export const worthAt = (line: Pick<OrderLine, 'part' | 'side' | 'qty' | 'from'>, price: number): number | null => (line.part === 'entry' ? null : signOf(line.side) * (price - line.from) * line.qty);

/** `+12.50`, `−0.0042`: an amount with as many decimals as it needs to say something. */
export function amountText(value: number): string {
  const size = Math.abs(value);
  const digits = size === 0 || size >= 1 ? 2 : Math.min(8, 1 - Math.floor(Math.log10(size)));
  const text = formatNumber(size, Math.max(2, digits));
  return `${value > 0 ? '+' : value < 0 ? '−' : ''}${text}`;
}

/** What the line makes or loses at `price` against the price it is counted from, as a fraction of that price. */
export const shareAt = (line: Pick<OrderLine, 'part' | 'side' | 'from'>, price: number): number | null => (line.part === 'entry' || line.from === 0 ? null : (signOf(line.side) * (price - line.from)) / Math.abs(line.from));

/** What the tag of a line says it is worth at `price`; `null` for nothing. */
export function profitText(line: OrderLine, price: number, how: ProfitText): string | null {
  const [money, share] = [worthAt(line, price), shareAt(line, price)];
  if (how === 'none' || money === null) return null;
  const percent = share === null ? null : formatPercent(share, 2, true).replace('-', '−');
  if (how === 'money' || percent === null) return amountText(money);
  return how === 'percent' ? percent : `${amountText(money)} (${percent})`;
}

/** The lines a chart shows: waiting orders and open positions, each with the stop and targets that belong to them. */
export function shownLines(lines: readonly OrderLine[], show: { orders: boolean; positions: boolean }): readonly OrderLine[] {
  if (show.orders && show.positions) return lines;
  const open = new Set(lines.filter((l) => l.part === 'position').map((l) => l.bracket));
  return lines.filter((l) => (l.part !== 'entry' && open.has(l.bracket) ? show.positions : show.orders));
}

/** A quantity without the noise of floating point. */
export const qtyText = (qty: number): string => String(Number(qty.toPrecision(10)));

/** The lines of one bracket after `moved` was dragged to `price`: moving a waiting entry takes its stop and targets along. */
export function dragLines(lines: readonly OrderLine[], moved: OrderLine, price: number): OrderLine[] {
  const by = price - moved.price;
  return lines.map((line) => {
    if (line.bracket !== moved.bracket) return line;
    if (line.id === moved.id) return { ...line, price, ...(line.part === 'entry' ? { from: price } : {}) };
    return moved.part === 'entry' ? { ...line, price: line.price + by, from: line.from + by } : line;
  });
}

/** Why `line` cannot go to `price` with the market at `last`, in the words of the notice; `null` when it can. */
export function moveProblem(line: OrderLine, price: number, last: number | null, lines: readonly OrderLine[]): string | null {
  const sign = signOf(line.side);
  const buys = line.side === 'BUY';
  const [below, above] = buys ? ['below', 'above'] : ['above', 'below'];
  if (line.part === 'entry') {
    if (last === null) return null;
    if (line.entryType === 'LIMIT' && sign * (price - last) >= 0) return `A ${buys ? 'buy' : 'sell'} limit there would trade at once. Keep it ${below} the price.`;
    if (line.entryType === 'STOP_LIMIT' && sign * (price - last) <= 0) return `A ${buys ? 'buy' : 'sell'} stop there would trade at once. Keep it ${above} the price.`;
    return null;
  }
  const open = lines.some((l) => l.bracket === line.bracket && l.part === 'position');
  if (line.part === 'stop') {
    if (!open) return sign * (line.from - price) <= 0 ? `The stop has to stay ${below} the entry.` : null;
    return last !== null && sign * (last - price) <= 0 ? `A stop there would close the position at once. Keep it ${below} the price.` : null;
  }
  if (line.part === 'target') return sign * (price - line.from) <= 0 ? `The target has to stay ${above} the entry.` : null;
  return 'A position stays where it was opened.';
}

/** The request that moves `line` to `price`. */
export function moveRequest(line: OrderLine, price: number): { path: string; body: Record<string, unknown> } {
  const base = `/v1/brackets/${encodeURIComponent(line.bracket)}`;
  if (line.part === 'entry') return { path: `${base}/entry`, body: { entry_price: price, shift_exits: true } };
  if (line.part === 'stop') return { path: `${base}/stop`, body: { stop_price: price } };
  return { path: `${base}/targets/${encodeURIComponent(line.leg ?? '')}`, body: { target_price: price } };
}

const priceText = (price: number): string => price.toLocaleString('en-US', { maximumFractionDigits: 8, minimumFractionDigits: Math.abs(price) >= 100 ? 2 : 0 });

const REASONS: Record<string, string> = { 'stopped out': 'at its stop', 'take-profits filled': 'at its target', flattened: 'at the market' };

/** What became of an order just sent from the ticket. */
export function placedText(row: BracketRow): string {
  const { symbol, side, qty, entry_price: price, entry_type: type } = row.order;
  const buy = side === 'BUY';
  if (row.state === 'REJECTED') return `Refused: ${(row.close_reason ?? 'no reason given').replace(/^entry rejected: /, '')}`;
  if (row.entry_avg !== null) return `${buy ? 'Bought' : 'Sold'} ${qtyText(Math.abs(row.position))} ${symbol} at ${priceText(row.entry_avg)}`;
  if (type === 'MARKET') return `${buy ? 'Buying' : 'Selling'} ${qtyText(qty)} ${symbol} at the market`;
  return `Waiting to ${buy ? 'buy' : 'sell'} ${qtyText(qty)} ${symbol} at ${priceText(price)}`;
}

/** What happened to a bracket between two looks, for a notice; `null` when there is nothing to tell. */
export function newsOf(before: BracketRow | undefined, after: BracketRow): string | null {
  const { symbol, side, take_profit_legs: legs } = after.order;
  if (before === undefined || before.terminal) return null;
  const said = `${side === 'BUY' ? 'Long' : 'Short'} ${symbol}`;
  if (after.terminal) {
    if (after.state === 'REJECTED') return `${symbol} order refused: ${(after.close_reason ?? 'no reason given').replace(/^entry rejected: /, '')}`;
    if (after.entry_avg === null) return `${symbol} order cancelled`;
    const reason = REASONS[after.close_reason ?? ''];
    return `${said} closed${reason === undefined ? '' : ` ${reason}`}, ${amountText(after.realized_pnl)}`;
  }
  const hit = legs.findIndex((leg, i) => leg.status === 'FILLED' && before.order.take_profit_legs[i]?.status !== 'FILLED');
  if (hit >= 0) return `${said} reached target ${hit + 1} at ${priceText(legs[hit]?.target_price ?? 0)}, ${amountText(after.realized_pnl)} so far`;
  if (before.entry_avg === null && after.entry_avg !== null) return `${side === 'BUY' ? 'Bought' : 'Sold'} ${qtyText(Math.abs(after.position))} ${symbol} at ${priceText(after.entry_avg)}`;
  return null;
}

/** `rows` with `row` in it: the newer of two, ended brackets left out, newest first. */
export function withBracket(rows: readonly BracketRow[], row: BracketRow): BracketRow[] {
  const at = rows.findIndex((r) => r.order.order_id === row.order.order_id);
  const known = rows[at];
  if (known !== undefined && (known.updated_at ?? 0) > (row.updated_at ?? 0)) return [...rows];
  if (row.terminal) return rows.filter((_, i) => i !== at);
  return known === undefined ? [row, ...rows] : rows.map((r, i) => (i === at ? row : r));
}

/** A fill as `GET /v1/accounts/{account}/fills` lists it. */
export interface FillRow {
  order_id: string;
  trade_id: string;
  role: string;
  venue: string;
  symbol: string;
  /** What was traded: a long's stop sells. */
  side: Side;
  qty: number;
  price: number;
  fee: number;
  ts: number;
}

const fillKey = (f: FillRow): string => `${f.venue} ${f.trade_id}`;

/** `known` with the fills of `sent` it does not have yet, newest first; the same list when there are none. */
export function withFills(known: readonly FillRow[], sent: readonly FillRow[]): readonly FillRow[] {
  const have = new Set(known.map(fillKey));
  const fresh = sent.filter((f) => !have.has(fillKey(f)));
  return fresh.length === 0 ? known : [...fresh, ...known].sort((a, b) => b.ts - a.ts);
}

/**
 * Arrows where the orders of a chart's market filled: up below the bar for what was bought, down
 * above it for what was sold. An order that filled in pieces within one bar's time gets one arrow
 * with the whole quantity at its average price.
 */
export function fillMarkers(fills: readonly FillRow[], instrument: string | null, stepMs: number, labels: boolean): ChartMarker[] {
  const open = new Map<string, { side: Side; time: number; qty: number; cost: number }>();
  const groups: { side: Side; time: number; qty: number; cost: number }[] = [];
  for (const fill of fills.filter((f) => tradesOn(f, instrument)).sort((a, b) => a.ts - b.ts)) {
    const key = `${fill.order_id} ${fill.role} ${fill.side}`;
    const known = open.get(key);
    if (known !== undefined && fill.ts - known.time < stepMs) {
      known.qty += fill.qty;
      known.cost += fill.qty * fill.price;
      continue;
    }
    const group = { side: fill.side, time: fill.ts, qty: fill.qty, cost: fill.qty * fill.price };
    open.set(key, group);
    groups.push(group);
  }
  return groups.map(({ side, time, qty, cost }) => ({
    time,
    position: side === 'BUY' ? 'belowBar' : 'aboveBar',
    shape: side === 'BUY' ? 'arrowUp' : 'arrowDown',
    color: side === 'BUY' ? PALETTE.up : PALETTE.down,
    ...(labels ? { text: `${qtyText(qty)} at ${priceText(Number((cost / qty).toPrecision(10)))}` } : {}),
  }));
}
