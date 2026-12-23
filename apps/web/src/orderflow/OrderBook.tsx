import { useRef, useState } from 'react';

import type { LiveTapeSource } from '../live/useLiveFeed.ts';
import { cn } from '../ui/cn.ts';
import { BookStatus, StepMenu, type BookState } from './BookHeader.tsx';
import { cumulative, stepDecimals } from './model.ts';
import { BOOK_MID, BOOK_ROW, paintBook } from './paint.ts';
import { useBookSteps } from './steps.ts';
import { useBox, usePaint } from './usePaint.ts';

/** Trades looked back over for one at another price, which tells whether the last price is up or down. */
const TONE_TRADES = 2_000;

interface Props {
  source: LiveTapeSource;
  /** The venue's connection is up. */
  connected: boolean;
}

/**
 * The order book of the active live market: asks above, bids below, the running total behind each
 * row, and between them the last price and the spread. It is painted from the live book on every
 * frame it changed in, not on a timer.
 */
export function OrderBook({ source, connected }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const shareRef = useRef<HTMLDivElement>(null);
  const [rows, setRows] = useState(0);
  const [state, setState] = useState<BookState>('loading');
  const steps = useBookSteps(source);
  const seen = useRef('');
  useBox(boxRef, (_width, height) => setRows(Math.max(3, Math.floor((height - BOOK_MID) / 2 / BOOK_ROW))));

  usePaint(() => {
    const canvas = canvasRef.current;
    const book = source.depth();
    const next: BookState = !connected ? 'stale' : book?.synced === true ? 'live' : 'loading';
    if (next !== state) setState(next);
    if (canvas === null || book === null || rows === 0) return;
    const step = steps.step ?? book.tick;
    const key = `${source.market} ${book.changes} ${source.changes()} ${step} ${rows} ${canvas.clientWidth}x${canvas.clientHeight} ${window.devicePixelRatio}`;
    if (key === seen.current) return;
    seen.current = key;
    const { bids, asks } = step === null ? book.levels(rows) : book.grouped(step, rows);
    const { bid, ask } = book.top();
    let last: { price: number; tone: 'up' | 'down' | null } | null = null;
    let looked = 0;
    source.recentTrades(-Infinity, (_ts, price) => {
      if (last === null) last = { price, tone: null };
      else if (price !== last.price) {
        last.tone = last.price > price ? 'up' : 'down';
        return false;
      }
      return ++looked < TONE_TRADES;
    });
    if (last === null && bid !== null && ask !== null) last = { price: (bid.price + ask.price) / 2, tone: null };
    const picture = {
      bids: cumulative(bids),
      asks: cumulative(asks),
      decimals: stepDecimals(step ?? 0.01),
      last,
      lastDecimals: stepDecimals(book.tick ?? 0.01),
      spread: bid !== null && ask !== null ? ask.price - bid.price : null,
    };
    paintBook(canvas, picture, rows);
    const buy = picture.bids.at(-1)?.total ?? 0;
    const sell = picture.asks.at(-1)?.total ?? 0;
    const share = buy + sell > 0 ? buy / (buy + sell) : 0.5;
    shareRef.current?.style.setProperty('--bids', `${(share * 100).toFixed(1)}%`);
    shareRef.current?.setAttribute('data-bids', `${Math.round(share * 100)}`);
    shareRef.current?.setAttribute('data-asks', `${100 - Math.round(share * 100)}`);
    Object.assign(canvas.dataset, {
      bestBid: String(bid?.price ?? ''),
      bestAsk: String(ask?.price ?? ''),
      bids: String(bids.length),
      asks: String(asks.length),
      levels: String(book.depth.bids + book.depth.asks),
      resyncs: String(book.resyncs),
      paints: String(Number(canvas.dataset.paints ?? '0') + 1),
    });
  });

  const base = source.market.split('@')[0] ?? '';
  return (
    <section data-testid="order-book" data-market={source.market} aria-label={`Order book of ${base}`} className="flex h-full min-h-0 flex-col">
      <div className="flex h-9 shrink-0 items-center justify-between pr-1.5 pl-3">
        <BookStatus state={state} testId="order-book-state" />
        <StepMenu steps={steps} testId="order-book-step" />
      </div>
      <div className="relative h-5 shrink-0 text-[12.5px] text-ink-faint">
        <span className="absolute left-3">Price</span>
        <span className="absolute right-[34%]">Size</span>
        <span className="absolute right-3">Total</span>
      </div>
      <div ref={boxRef} className={cn('min-h-0 flex-1 transition-opacity', state === 'stale' && 'opacity-45')}>
        <canvas ref={canvasRef} data-testid="order-book-canvas" role="img" aria-label="Bids and asks by price" className="block h-full w-full" />
      </div>
      <div
        ref={shareRef}
        data-testid="order-book-share"
        className="tnum flex h-9 shrink-0 items-center gap-2 px-3 text-[12.5px] before:text-up before:content-[attr(data-bids)'%'] after:text-down after:content-[attr(data-asks)'%']"
      >
        <span className="flex h-1 flex-1 gap-0.5 overflow-hidden rounded-full" title="Share of the size on screen: bids and asks">
          <span className="h-full w-(--bids,50%) bg-up" />
          <span className="h-full flex-1 bg-down" />
        </span>
      </div>
    </section>
  );
}
