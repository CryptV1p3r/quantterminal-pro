/** Price grouping of a book: the steps on offer, the one that suits it, and the user's choice per market. */

import { bookSteps, naturalStep, type LiveBookView } from '@quantterminal/sdk/live';
import { useEffect, useState } from 'react';

import type { LiveTapeSource } from '../live/useLiveFeed.ts';

const KEY = 'qt.book.steps';
const POLL_MS = 400;
/** Levels a side that say how far a book reaches. */
const REACH_LEVELS = 5_000;
const MOST_STEPS = 12;

function chosen(): Record<string, number> {
  try {
    const raw = JSON.parse(window.localStorage.getItem(KEY) ?? '{}') as Record<string, unknown>;
    return Object.fromEntries(Object.entries(raw).filter((e): e is [string, number] => typeof e[1] === 'number' && e[1] > 0));
  } catch {
    return {};
  }
}

function choose(market: string, step: number | null): void {
  const all = chosen();
  if (step === null) delete all[market];
  else all[market] = step;
  try {
    window.localStorage.setItem(KEY, JSON.stringify(all));
  } catch {
    // Storage unavailable: the choice lasts for this page.
  }
}

/** Steps for a book as deep as it is now, and the one that fills most rows. */
export function stepsFor(book: LiveBookView): { steps: number[]; natural: number | null } {
  const tick = book.tick;
  if (tick === null) return { steps: [], natural: null };
  const { bids, asks } = book.levels(REACH_LEVELS);
  const span = (side: readonly { price: number }[]) => Math.abs((side[side.length - 1]?.price ?? 0) - (side[0]?.price ?? 0));
  const steps = bookSteps(tick, Math.max(span(bids), span(asks))).slice(0, MOST_STEPS);
  return { steps, natural: naturalStep(book, steps) };
}

export interface BookSteps {
  steps: readonly number[];
  /** The step in use (`null` until the book arrives). */
  step: number | null;
  /** The step is the suggested one, not the user's. */
  automatic: boolean;
  setStep: (step: number | null) => void;
}

/**
 * The steps of a live market's book. They are worked out once the book is in and again only when the
 * market turns out to quote finer prices, so the rows never regroup by themselves mid-read.
 */
export function useBookSteps(source: LiveTapeSource | null): BookSteps {
  const market = source?.market ?? null;
  const [found, setFound] = useState<{ market: string; tick: number; steps: number[]; natural: number | null } | null>(null);
  const [own, setOwn] = useState<Record<string, number>>(chosen);
  useEffect(() => {
    if (source === null) return undefined;
    let last: number | null = null;
    const look = () => {
      const book = source.depth();
      if (book === null || !book.synced || book.tick === null || book.tick === last) return;
      last = book.tick;
      setFound({ market: source.market, tick: book.tick, ...stepsFor(book) });
    };
    look();
    const timer = window.setInterval(look, POLL_MS);
    return () => window.clearInterval(timer);
  }, [source]);
  const current = found !== null && found.market === market ? found : null;
  const mine = market === null ? undefined : own[market];
  const kept = current !== null && mine !== undefined && current.steps.includes(mine) ? mine : null;
  return {
    steps: current?.steps ?? [],
    step: kept ?? current?.natural ?? null,
    automatic: kept === null,
    setStep: (step) => {
      if (market === null) return;
      choose(market, step);
      setOwn(chosen());
    },
  };
}
