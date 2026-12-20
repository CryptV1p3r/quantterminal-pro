import { Plus, X } from 'lucide-react';
import { useEffect, useRef } from 'react';

import type { LiveTap } from '../live/store.ts';
import { cn } from '../ui/cn.ts';
import { Tip } from '../ui/primitives.tsx';
import { BrandMark } from './icons.tsx';
import { formatChangePct, formatQuote, toneOf, useQuote } from './quotes.ts';

interface TabStripProps {
  tabs: readonly string[];
  /** The active chart's instrument: its tab is selected. */
  active: string | null;
  onSelect: (instrument: string) => void;
  onClose: (instrument: string) => void;
  onNew: () => void;
  /** The active chart's streaming series, whose price ticks in its tab. */
  live: { tap: LiveTap; key: string } | null;
  /** Shown at the right end (offline, alerts). */
  notice?: React.ReactNode;
}

/**
 * Browser-style tabs of the symbols open in this workspace, each with its last price and 24 h
 * change. Picking a tab shows it in the active chart; `+` opens symbol search for a new one.
 */
export function TabStrip({ tabs, active, onSelect, onClose, onNew, live, notice }: TabStripProps) {
  return (
    <div data-testid="tab-strip" className="flex h-8 shrink-0 items-stretch border-b border-panel-edge bg-[#0b0b0c]">
      <div className="grid w-11 shrink-0 place-items-center text-accent" title="QuantTerminal Pro">
        <BrandMark className="size-[18px]" />
      </div>
      <div role="tablist" aria-label="Open symbols" className="flex min-w-0 items-stretch overflow-x-auto [scrollbar-width:none]">
        {tabs.map((instrument) => (
          <SymbolTab
            key={instrument}
            instrument={instrument}
            selected={instrument === active}
            live={instrument === active ? live : null}
            onSelect={() => onSelect(instrument)}
            onClose={() => onClose(instrument)}
          />
        ))}
      </div>
      <Tip label="New tab">
        <button type="button" data-testid="new-tab" aria-label="New tab" className="mx-1 my-1 grid w-7 place-items-center rounded text-ink-muted hover:bg-panel-hover hover:text-ink" onClick={onNew}>
          <Plus className="size-4" strokeWidth={1.75} />
        </button>
      </Tip>
      <div className="flex-1" />
      {notice}
    </div>
  );
}

function SymbolTab({
  instrument,
  selected,
  live,
  onSelect,
  onClose,
}: {
  instrument: string;
  selected: boolean;
  live: { tap: LiveTap; key: string } | null;
  onSelect: () => void;
  onClose: () => void;
}) {
  const quote = useQuote(instrument);
  const [symbol] = instrument.split('@');
  return (
    <div
      role="tab"
      tabIndex={0}
      data-testid="symbol-tab"
      data-instrument={instrument}
      aria-selected={selected}
      title={instrument}
      className={cn(
        'group relative flex max-w-[280px] min-w-[150px] shrink-0 cursor-pointer items-center gap-3 border-r border-panel-edge pr-3 pl-3.5 text-[12px] outline-none select-none',
        selected ? 'bg-canvas text-ink' : 'text-ink-muted hover:bg-panel-raised hover:text-ink',
      )}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') onSelect();
      }}
    >
      {selected && <span aria-hidden="true" className="absolute inset-x-0 top-0 h-[2px] bg-accent" />}
      <span className="max-w-[120px] truncate font-semibold">{symbol}</span>
      <span className="tnum ml-auto flex items-baseline gap-1.5 group-hover:invisible">
        {live !== null ? <LivePrice tap={live.tap} liveKey={live.key} /> : <span>{formatQuote(quote.price)}</span>}
        <span className={toneOf(quote.changePct)}>{formatChangePct(quote.changePct)}</span>
      </span>
      <button
        type="button"
        data-testid="symbol-tab-close"
        aria-label={`Close ${symbol}`}
        className="invisible absolute right-1.5 grid size-5 place-items-center rounded text-ink-muted group-hover:visible hover:bg-panel-hover hover:text-ink"
        onClick={(e) => {
          e.stopPropagation();
          onClose();
        }}
      >
        <X className="size-3.5" />
      </button>
    </div>
  );
}

/** The streaming price, written on every frame with a trade and flashed green or red. */
function LivePrice({ tap, liveKey }: { tap: LiveTap; liveKey: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (el === null) return undefined;
    let previous: number | null = tap.latest(liveKey)?.close ?? null;
    el.textContent = formatQuote(previous);
    let timer = 0;
    let frame = 0;
    const paint = () => {
      frame = 0;
      const close = tap.latest(liveKey)?.close ?? null;
      if (close === null) return;
      el.textContent = formatQuote(close);
      if (previous !== null && close !== previous) {
        const up = close > previous;
        el.dataset.flash = up ? 'up' : 'down';
        el.style.color = up ? 'var(--color-up)' : 'var(--color-down)';
        window.clearTimeout(timer);
        timer = window.setTimeout(() => {
          el.style.color = '';
        }, 350);
      }
      previous = close;
    };
    const unsubscribe = tap.subscribe(liveKey, () => {
      if (frame === 0) frame = requestAnimationFrame(paint);
    });
    return () => {
      unsubscribe();
      cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [tap, liveKey]);
  return <span ref={ref} data-testid="live-price" className="transition-colors duration-300" />;
}
