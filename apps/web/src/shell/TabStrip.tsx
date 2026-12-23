import { Plus, X } from 'lucide-react';
import { useEffect, useRef } from 'react';

import type { LiveTap } from '../live/store.ts';
import { PairMark } from '../coins/PairMark.tsx';
import { cn } from '../ui/cn.ts';
import { Tip } from '../ui/primitives.tsx';
import { BrandMark } from './icons.tsx';
import { pageOf, pageTitle, type PageId } from './pages.ts';
import { formatChangePct, formatQuote, toneOf, useQuote } from './quotes.ts';
import { MODULES } from './RightDock.tsx';

interface TabStripProps {
  /** Symbols (`BTCUSDT@binance`) and pages (`page:heatmap`), in order. */
  tabs: readonly string[];
  active: string | null;
  onSelect: (tab: string) => void;
  onClose: (tab: string) => void;
  onNew: () => void;
  /** The active chart's streaming series, whose price ticks in its tab. */
  live: { instrument: string; tap: LiveTap; key: string } | null;
  /** Shown at the right end (offline, alerts). */
  notice?: React.ReactNode;
  /** The OMS connection menu (sign-in, status and workstation-wide actions). */
  account: React.ReactNode;
}

/**
 * Browser-style tabs: symbols with their last price and 24 h change, and pages such as the
 * heatmap. The open one has the colour of the page under it; `+` opens the new tab page.
 */
export function TabStrip({ tabs, active, onSelect, onClose, onNew, live, notice, account }: TabStripProps) {
  return (
    <div data-testid="tab-strip" className="flex h-[42px] shrink-0 items-stretch bg-strip">
      <div className="grid w-[52px] shrink-0 place-items-center text-ink" title="QuantTerminal Pro">
        <BrandMark className="size-5" />
      </div>
      <div role="tablist" aria-label="Open tabs" className="flex min-w-0 items-stretch overflow-x-auto [scrollbar-width:none]">
        {tabs.map((tab, i) => {
          const page = pageOf(tab);
          const selected = tab === active;
          return (
            <Tab
              key={tab}
              id={tab}
              page={page}
              selected={selected}
              divided={i > 0 && !selected && tabs[i - 1] !== active}
              label={page === null ? (tab.split('@')[0] ?? tab) : pageTitle(page)}
              onSelect={() => onSelect(tab)}
              onClose={() => onClose(tab)}
            >
              {page === null ? <SymbolTab instrument={tab} live={live?.instrument === tab ? live : null} /> : <PageTab page={page} />}
            </Tab>
          );
        })}
      </div>
      <Tip label="New tab">
        <button
          type="button"
          data-testid="new-tab"
          aria-label="New tab"
          className="mx-1.5 grid size-8 shrink-0 place-items-center self-center rounded-md text-ink-muted hover:bg-white/10 hover:text-ink"
          onClick={onNew}
        >
          <Plus className="size-5" strokeWidth={1.6} />
        </button>
      </Tip>
      <div className="flex-1" />
      <div className="flex shrink-0 items-center gap-1.5 pr-2 pl-3">
        {notice}
        {account}
      </div>
    </div>
  );
}

interface TabProps {
  id: string;
  page: PageId | null;
  label: string;
  selected: boolean;
  /** A hairline on its left: between two tabs that are both closed. */
  divided: boolean;
  onSelect: () => void;
  onClose: () => void;
  children: React.ReactNode;
}

function Tab({ id, page, label, selected, divided, onSelect, onClose, children }: TabProps) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (selected) ref.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [selected]);
  return (
    <div
      ref={ref}
      role="tab"
      tabIndex={0}
      data-testid={page === null ? 'symbol-tab' : 'page-tab'}
      {...(page === null ? { 'data-instrument': id } : { 'data-page': page })}
      aria-selected={selected}
      title={page === null ? id : label}
      className={cn(
        'group relative flex max-w-[300px] min-w-[132px] shrink-0 cursor-pointer items-center gap-2 pr-9 pl-3 text-[14px] outline-none select-none focus-visible:shadow-[inset_0_0_0_1px_var(--color-ink-muted)]',
        selected ? 'rounded-t-[10px] bg-canvas text-ink' : 'text-ink hover:bg-white/6',
        divided && 'before:absolute before:left-0 before:h-4 before:w-px before:bg-white/15',
      )}
      onClick={onSelect}
      onAuxClick={(e) => {
        // A middle click closes a tab, as in a browser.
        if (e.button === 1) onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') onSelect();
        else if (e.key === 'Delete') onClose();
      }}
    >
      {children}
      <button
        type="button"
        data-testid={page === null ? 'symbol-tab-close' : 'page-tab-close'}
        aria-label={`Close ${label}`}
        className={cn(
          'absolute right-1.5 grid size-6 place-items-center rounded-md text-ink-muted group-hover:opacity-100 hover:bg-white/12 hover:text-ink focus-visible:opacity-100',
          !selected && 'opacity-0',
        )}
        onClick={(e) => {
          e.stopPropagation();
          onClose();
        }}
      >
        <X className="size-4" strokeWidth={1.75} />
      </button>
    </div>
  );
}

function PageTab({ page }: { page: PageId }) {
  const Icon = MODULES.find((m) => m.id === page)?.icon;
  return (
    <>
      {Icon !== undefined && (
        <span className="grid size-[22px] shrink-0 place-items-center rounded-full bg-ink text-canvas">
          <Icon className="size-3.5" strokeWidth={2} />
        </span>
      )}
      <span className="truncate font-medium">{pageTitle(page)}</span>
    </>
  );
}

function SymbolTab({ instrument, live }: { instrument: string; live: { tap: LiveTap; key: string } | null }) {
  const quote = useQuote(instrument);
  const change = quote.changePct;
  return (
    <>
      <PairMark instrument={instrument} size={22} single />
      <span className="max-w-[130px] truncate font-medium">{instrument.split('@')[0]}</span>
      <span className="tnum flex items-center gap-1.5 overflow-hidden">
        {change !== null && change !== 0 && (
          <svg viewBox="0 0 10 8" className={cn('w-2.5 shrink-0', toneOf(change), change > 0 && 'rotate-180')} fill="currentColor" aria-hidden="true">
            <path d="M0 0h10L5 8z" />
          </svg>
        )}
        {live !== null ? <LivePrice tap={live.tap} liveKey={live.key} /> : <span>{formatQuote(quote.price)}</span>}
        <span className={toneOf(change)}>{formatChangePct(change)}</span>
      </span>
    </>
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
