import type { BookLevel } from '@quantterminal/sdk/live';

import { priceFormatter } from '../chart/priceFormat.ts';
import { formatSize, type LadderView } from './model.ts';

/** Column names over a ladder, on the same widths as its painter. */
export function DomColumns() {
  return (
    <div className="grid grid-cols-[15fr_22fr_26fr_22fr_15fr] text-[11.5px] text-ink-faint">
      <span className="pr-1.5 text-right">Sold</span>
      <span className="pr-1.5 text-right">Bids</span>
      <span className="text-center">Price</span>
      <span className="pl-1.5">Asks</span>
      <span className="pl-1.5">Bought</span>
    </div>
  );
}

/** Over how long traded volume adds up in the outer columns. */
export function TradedWindow({ value, onChange }: { value: number; onChange: (seconds: number) => void }) {
  return (
    <select aria-label="Traded volume window" title="Sold and bought over the last" className="field" value={value} onChange={(e) => onChange(Number(e.target.value))}>
      {[5, 10, 30, 60, 300].map((s) => (
        <option key={s} value={s}>
          {s < 60 ? `${s} s` : `${s / 60} min`}
        </option>
      ))}
    </select>
  );
}

export interface LadderFacts {
  bid: string;
  ask: string;
  spread: string;
  /** Size of the best ten levels a side, and how far it leans. */
  depth: string;
}

const NONE = '–';

export function ladderFacts(view: Pick<LadderView, 'bestBid' | 'bestAsk'>, bids: readonly BookLevel[], asks: readonly BookLevel[], decimals: number): LadderFacts {
  const price = priceFormatter(decimals);
  const ten = (side: readonly BookLevel[]) => side.slice(0, 10).reduce((sum, l) => sum + l.size, 0);
  const bid = ten(bids);
  const ask = ten(asks);
  return {
    bid: view.bestBid === null ? NONE : price(view.bestBid),
    ask: view.bestAsk === null ? NONE : price(view.bestAsk),
    spread: view.bestBid === null || view.bestAsk === null ? NONE : price(view.bestAsk - view.bestBid),
    depth: bid + ask === 0 ? NONE : `${formatSize(bid)} / ${formatSize(ask)} (${(((bid - ask) / (bid + ask)) * 100).toFixed(0)}%)`,
  };
}

/** The numbers under a ladder. With `refs`, a live ladder writes them itself. */
export function DomFacts({ facts, icebergs, absorptions, refs }: { facts: LadderFacts; icebergs: number; absorptions: number; refs?: (key: keyof LadderFacts, el: HTMLElement | null) => void }) {
  const fact = (label: string, key: keyof LadderFacts) => (
    <span className="whitespace-nowrap">
      {label} <span ref={(el) => refs?.(key, el)} className="text-ink">{refs === undefined ? facts[key] : null}</span>
    </span>
  );
  return (
    <div data-testid="dom-stats" className="tnum flex flex-wrap gap-x-3 gap-y-0.5 text-[11.5px] text-ink-muted">
      {fact('Bid', 'bid')}
      {fact('Ask', 'ask')}
      {fact('Spread', 'spread')}
      {fact('10 levels', 'depth')}
      <span className="text-mark">{icebergs} icebergs</span>
      <span className="text-warn">{absorptions} absorptions</span>
    </div>
  );
}
