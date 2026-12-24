import { useEffect, useState, type MouseEvent } from 'react';

import type { Side } from '../trade/orders.ts';
import { readQty } from '../trade/quantity.ts';
import type { Orders } from '../trade/useOrders.ts';
import { cn } from '../ui/cn.ts';
import { formatQuote, formatSpread } from './quotes.ts';

interface QuickOrderProps {
  /** Best bid and ask of the chart's live book, when it streams one. */
  best: (() => { bid: number | null; ask: number | null }) | null;
  last: number | null;
  /** The chart shows the market as it is now: its prices are good enough to place a stop by. */
  live: boolean;
  /** The market as the OMS names it. */
  symbol: string;
  orders: Pick<Orders, 'connected' | 'simulated' | 'venue' | 'qtyOf' | 'setQty' | 'place' | 'placing'>;
  /** Opens the ticket instead: signed out, or on a real account, where orders are confirmed. */
  onTicket: (side: Side, price: number | null) => void;
}

/**
 * Sell and buy buttons under the legend, with the spread between them. While the OMS is connected
 * they are lit, hold the quantity, and on a simulated venue one press sends a market order at
 * the bid or ask (the last price without a book). Otherwise they open the ticket on that side.
 */
export function QuickOrder({ best, last, live, symbol, orders, onTicket }: QuickOrderProps) {
  const [book, setBook] = useState<{ bid: number | null; ask: number | null }>({ bid: null, ask: null });
  useEffect(() => {
    if (best === null) {
      setBook({ bid: null, ask: null });
      return undefined;
    }
    const read = () =>
      setBook((prev) => {
        const next = best();
        return prev.bid === next.bid && prev.ask === next.ask ? prev : next;
      });
    read();
    const timer = window.setInterval(read, 250);
    return () => window.clearInterval(timer);
  }, [best]);
  const bid = book.bid ?? last;
  const ask = book.ask ?? last;
  const spread = book.bid !== null && book.ask !== null ? book.ask - book.bid : null;

  const lit = orders.connected;
  const instant = lit && orders.simulated;
  const qty = orders.qtyOf(symbol, last);
  const valid = readQty(qty) !== null;
  const press = (side: Side, price: number | null) => (event: MouseEvent<HTMLButtonElement>) => {
    // A press with the mouse leaves no focus behind: the space bar must never repeat an order.
    if (event.detail > 0) event.currentTarget.blur();
    if (instant) orders.place(symbol, side, qty, live ? price : null);
    else onTicket(side, price);
  };
  const button = (side: Side, price: number | null) => {
    const buys = side === 'BUY';
    const says = instant
      ? `${buys ? 'Buy' : 'Sell'} ${qty} ${symbol} at the market now, with a stop 0.5% and a target 1% away`
      : lit
        ? `${buys ? 'Buy' : 'Sell'} on ${orders.venue}: a real account, so the ticket opens first`
        : `Open the ticket to ${buys ? 'buy' : 'sell'}. Connect the OMS to trade from here.`;
    return (
      <button
        type="button"
        data-testid={buys ? 'quick-buy' : 'quick-sell'}
        title={says}
        disabled={instant && (orders.placing || !valid)}
        className={cn(
          'flex min-w-[76px] flex-col gap-1 px-2.5 py-1.5',
          buys ? 'items-end' : 'items-start',
          lit
            ? cn('font-semibold text-white transition-[filter] hover:brightness-115 active:brightness-90 disabled:brightness-75', buys ? 'bg-buy' : 'bg-down')
            : cn('bg-panel-raised/90 hover:bg-panel-hover', buys ? 'text-up' : 'text-down'),
        )}
        onClick={press(side, price)}
      >
        <span className={cn('text-[11.5px]', lit ? 'font-medium text-white/85' : 'text-ink-muted')}>{buys ? 'Buy' : 'Sell'}</span>
        <span>{formatQuote(price)}</span>
      </button>
    );
  };

  return (
    <div data-testid="quick-order" data-state={instant ? 'instant' : lit ? 'ticket' : 'off'} className="tnum flex items-stretch gap-px overflow-hidden rounded-lg text-[13px] leading-none">
      {button('SELL', bid)}
      {lit ? (
        <span className="flex flex-col items-center justify-center gap-1 bg-panel-raised px-1 py-1">
          {spread !== null && (
            <span title="Spread" className="text-[11px] text-ink-muted">
              {formatSpread(spread)}
            </span>
          )}
          <input
            data-testid="quick-qty"
            aria-label="Quantity"
            title="Quantity of one press"
            inputMode="decimal"
            autoComplete="off"
            aria-invalid={!valid}
            className={cn('h-5 min-w-12 rounded bg-canvas px-1.5 text-center text-[12px] outline-none focus:ring-1 focus:ring-ink-muted', valid ? 'text-ink' : 'text-down')}
            style={{ width: `${Math.min(12, Math.max(5, qty.length + 2))}ch` }}
            value={qty}
            onChange={(e) => orders.setQty(symbol, e.target.value)}
            onFocus={(e) => e.currentTarget.select()}
            onKeyDown={(e) => (e.key === 'Enter' || e.key === 'Escape') && e.currentTarget.blur()}
          />
        </span>
      ) : (
        spread !== null && <span className="grid min-w-9 place-items-center bg-panel-raised/90 px-2 text-[12px] text-ink-faint">{formatSpread(spread)}</span>
      )}
      {button('BUY', ask)}
    </div>
  );
}
