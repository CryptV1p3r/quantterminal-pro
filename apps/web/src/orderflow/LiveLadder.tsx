import type { Absorption, Iceberg } from '@quantterminal/quant-wasm';
import { Crosshair, History } from 'lucide-react';
import { useRef, useState, type WheelEvent } from 'react';

import type { LiveTapeSource } from '../live/useLiveFeed.ts';
import { cn } from '../ui/cn.ts';
import { BookStatus, StepMenu, type BookState } from './BookHeader.tsx';
import { DomColumns, DomFacts, ladderFacts, TradedWindow, type LadderFacts } from './LadderParts.tsx';
import { absorptionsAt, addTraded, followCentre, icebergsAt, ladderRows, stepDecimals } from './model.ts';
import { LADDER_ROW, paintLadder } from './paint.ts';
import { useBookSteps } from './steps.ts';
import { useBox, usePaint } from './usePaint.ts';

/** Traded volume ages out of its window even when nothing new arrives. */
const AGE_MS = 250;
const EMPTY: LadderFacts = { bid: '', ask: '', spread: '', depth: '' };

interface Props {
  source: LiveTapeSource;
  connected: boolean;
  icebergs: readonly Iceberg[];
  absorptions: readonly Absorption[];
  /** Goes back over the last minutes. */
  onRewind: () => void;
}

/**
 * The depth of market ladder now, painted straight from the live book on every frame it changed in.
 * Prices hold still while the best bid and ask stay in the middle half of the ladder; scrolling or
 * clicking a row pins it where it is until it is centred again.
 */
export function LiveLadder({ source, connected, icebergs, absorptions, onRewind }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const facts = useRef<Partial<Record<keyof LadderFacts, HTMLElement | null>>>({});
  const [rows, setRows] = useState(0);
  const [windowS, setWindowS] = useState(10);
  const [pinned, setPinned] = useState(false);
  const [state, setState] = useState<BookState>('loading');
  const steps = useBookSteps(source);
  /** Middle row, and the market and step it counts in. */
  const centre = useRef<{ of: string; row: number } | null>(null);
  const seen = useRef('');
  useBox(boxRef, (_width, height) => setRows(Math.max(9, Math.floor(height / LADDER_ROW) | 1)));

  usePaint((now) => {
    const canvas = canvasRef.current;
    const book = source.depth();
    const next: BookState = !connected ? 'stale' : book?.synced === true ? 'live' : 'loading';
    if (next !== state) setState(next);
    const step = steps.step ?? book?.tick ?? null;
    if (canvas === null || book === null || step === null || rows === 0) return;
    const { bid, ask } = book.top();
    const best = { bid: bid?.price ?? null, ask: ask?.price ?? null };
    if (best.bid === null && best.ask === null) return;
    const of = `${source.market} ${step}`;
    const mid = Math.round(((best.bid ?? best.ask ?? 0) + (best.ask ?? best.bid ?? 0)) / 2 / step);
    const held = centre.current?.of === of ? centre.current.row : null;
    const row = pinned && held !== null ? held : followCentre(held, mid, rows);
    centre.current = { of, row };
    const key = `${of} ${row} ${rows} ${windowS} ${book.changes} ${source.changes()} ${icebergs.length} ${absorptions.length} ${canvas.clientWidth}x${canvas.clientHeight} ${window.devicePixelRatio} ${Math.floor(now / AGE_MS)}`;
    if (key === seen.current) return;
    seen.current = key;
    const timeMs = book.updatedMs;
    const windowMs = windowS * 1_000;
    const sold = new Map<number, number>();
    const bought = new Map<number, number>();
    source.recentTrades(timeMs - windowMs, (_ts, price, size, side) => addTraded(sold, bought, step, price, size, side));
    // Enough price steps to reach the ladder's far end from the best price, wherever it is centred.
    const { bids, asks } = book.grouped(step, rows + Math.abs(mid - row));
    const view = ladderRows({ bids, asks, best, sold, bought, icebergs: icebergsAt(icebergs, timeMs), absorptions: absorptionsAt(absorptions, timeMs, windowMs), step, centre: row, rows, reach: book.reach() });
    paintLadder(canvas, view, stepDecimals(step));
    const near = book.levels(10);
    const text = ladderFacts(view, near.bids, near.asks, stepDecimals(book.tick ?? step));
    for (const k of Object.keys(text) as (keyof LadderFacts)[]) {
      const el = facts.current[k];
      if (el && el.textContent !== text[k]) el.textContent = text[k];
    }
    Object.assign(canvas.dataset, {
      bestBid: String(best.bid ?? ''),
      bestAsk: String(best.ask ?? ''),
      rows: String(view.rows.length),
      step: String(step),
      paints: String(Number(canvas.dataset.paints ?? '0') + 1),
    });
  });

  const move = (by: number) => {
    if (centre.current === null) return;
    centre.current = { ...centre.current, row: centre.current.row + by };
    setPinned(true);
  };
  return (
    <div className="flex h-full min-h-0 flex-col gap-1.5 text-[12px]">
      <div className="flex h-7 items-center gap-1">
        <BookStatus state={state} testId="dom-state" />
        <span className="flex-1" />
        <button type="button" data-testid="dom-rewind" title="Go back over the last 5 minutes" aria-label="Go back over the last 5 minutes" className="grid size-7 place-items-center rounded-md text-ink-muted hover:bg-panel-hover hover:text-ink" onClick={onRewind}>
          <History className="size-4" strokeWidth={1.6} />
        </button>
        <StepMenu steps={steps} testId="dom-step" />
        <TradedWindow value={windowS} onChange={setWindowS} />
        <button
          type="button"
          data-testid="dom-centre"
          aria-label="Centre on the price"
          title="Centre on the price"
          aria-pressed={!pinned}
          className="grid size-7 place-items-center rounded-md text-warn hover:bg-panel-hover aria-pressed:text-ink-muted"
          onClick={() => {
            centre.current = null;
            setPinned(false);
          }}
        >
          <Crosshair className="size-4" strokeWidth={1.6} />
        </button>
      </div>
      <DomColumns />
      <div ref={boxRef} className={cn('min-h-0 flex-1 transition-opacity', state === 'stale' && 'opacity-45')} onWheel={(event: WheelEvent) => move(event.deltaY < 0 ? 2 : -2)}>
        <canvas
          ref={canvasRef}
          data-testid="dom-ladder"
          role="img"
          aria-label="Resting size and traded volume by price"
          className="block h-full w-full cursor-pointer"
          onClick={(event) => move(Math.floor(rows / 2) - Math.floor((event.clientY - event.currentTarget.getBoundingClientRect().top) / LADDER_ROW))}
        />
      </div>
      <DomFacts
        facts={EMPTY}
        icebergs={icebergs.length}
        absorptions={absorptions.length}
        refs={(key, el) => {
          facts.current[key] = el;
        }}
      />
    </div>
  );
}
