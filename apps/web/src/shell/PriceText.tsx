import { useRef } from 'react';

import { cn } from '../ui/cn.ts';
import { formatQuote } from './quotes.ts';

/** Where `next` starts to differ from `previous`: `57.592` after `57.575` → 3 (`57.` stayed). Prices of another length differ from the start. */
export function changedAt(previous: string, next: string): number {
  if (previous.length !== next.length) return 0;
  let i = 0;
  while (i < next.length && previous[i] === next[i]) i += 1;
  return i;
}

interface PriceTextProps {
  price: number | null;
  /** What the price belongs to: digits are compared within one instrument only. */
  of: string;
  className?: string;
  testId?: string;
}

/** A price whose digits that moved with the last trade are green or red. */
export function PriceText({ price, of, className, testId }: PriceTextProps) {
  const text = formatQuote(price);
  const last = useRef({ of, price, text, from: text.length, up: true });
  if (last.current.of !== of) last.current = { of, price, text, from: text.length, up: true };
  else if (last.current.text !== text) {
    // A first price has nothing before it to have moved from.
    const [before, now] = [last.current.price, price];
    last.current = {
      of,
      price,
      text,
      from: before === null || now === null ? text.length : changedAt(last.current.text, text),
      up: before === null || now === null || now >= before,
    };
  }
  const { from, up } = last.current;
  return (
    <span data-testid={testId} className={cn('tnum', className)}>
      {text.slice(0, from)}
      {from < text.length && <span className={up ? 'text-up' : 'text-down'}>{text.slice(from)}</span>}
    </span>
  );
}
