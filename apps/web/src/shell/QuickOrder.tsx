import { useEffect, useState } from 'react';

import { formatQuote, formatSpread } from './quotes.ts';

interface QuickOrderProps {
  /** Best bid and ask of the chart's live book, when it streams one. */
  best: (() => { bid: number | null; ask: number | null }) | null;
  last: number | null;
  onOrder: (side: 'BUY' | 'SELL', price: number | null) => void;
}

/**
 * Sell and buy pills under the legend, with the spread between them: they open the paper
 * OMS ticket on that side at the bid or ask (the last price without a book). Nothing is sent
 * from here.
 */
export function QuickOrder({ best, last, onOrder }: QuickOrderProps) {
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
  return (
    <div data-testid="quick-order" className="tnum flex items-stretch gap-px overflow-hidden rounded-lg text-[12px] leading-none">
      <button
        type="button"
        data-testid="quick-sell"
        className="flex flex-col items-start gap-1 bg-panel-raised/90 px-2.5 py-1.5 text-down hover:bg-panel-hover"
        onClick={() => onOrder('SELL', bid)}
      >
        <span className="text-[10.5px] text-ink-muted">Sell</span>
        <span>{formatQuote(bid)}</span>
      </button>
      {spread !== null && <span className="grid min-w-9 place-items-center bg-panel-raised/90 px-2 text-[11px] text-ink-faint">{formatSpread(spread)}</span>}
      <button
        type="button"
        data-testid="quick-buy"
        className="flex flex-col items-end gap-1 bg-panel-raised/90 px-2.5 py-1.5 text-up hover:bg-panel-hover"
        onClick={() => onOrder('BUY', ask)}
      >
        <span className="text-[10.5px] text-ink-muted">Buy</span>
        <span>{formatQuote(ask)}</span>
      </button>
    </div>
  );
}
