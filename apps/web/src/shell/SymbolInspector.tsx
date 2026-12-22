import type { NormalizedBar } from '@quantterminal/sdk';
import { Star } from 'lucide-react';
import { useContext, useEffect, useState } from 'react';

import { PairMark } from '../coins/PairMark.tsx';
import { compactNumber } from '../chart/compactNumber.ts';
import { venueLabel } from '../live/markets.ts';
import { formatPct, formatUsd, marketTitle } from '../live/browse.ts';
import { cn } from '../ui/cn.ts';
import { DAY_MS, formatChange, formatChangePct, formatQuote, formatSpread, performance, PERFORMANCE_PERIODS, QuoteContext, spanRange, toneOf, useQuote } from './quotes.ts';
import { Technicals } from './Technicals.tsx';
import { useDescription } from './Watchlist.tsx';

const YEAR_MS = 365 * DAY_MS;

interface SymbolInspectorProps {
  instrument: string | null;
  /** Daily bars, for the 52-week range, when the lake has them. */
  daily: readonly NormalizedBar[] | null;
  /** The bars of the chart it is on, for the technical rating. */
  chart: readonly NormalizedBar[] | null;
  /** Best bid and ask of the instrument's live book, when it streams one. */
  best: (() => { bid: number | null; ask: number | null }) | null;
  streaming: boolean;
  starred: boolean;
  onStar: (() => void) | null;
}

/**
 * The selected symbol: last price and 24 h change, best bid and ask, the day's range and the
 * 52-week range as bars with the price marked, performance over 1W to 1Y, the technical rating on the chart's timeframe, and key figures (24 h volume; funding, open
 * interest and leverage for perps; what the lake holds).
 */
export function SymbolInspector({ instrument, daily, chart, best, streaming, starred, onStar }: SymbolInspectorProps) {
  const quote = useQuote(instrument);
  const source = useContext(QuoteContext);
  const description = useDescription(instrument ?? '');
  const [book, setBook] = useState<{ bid: number | null; ask: number | null } | null>(null);
  useEffect(() => {
    if (best === null) {
      setBook(null);
      return undefined;
    }
    const read = () => setBook((prev) => {
      const next = best();
      return prev !== null && prev.bid === next.bid && prev.ask === next.ask ? prev : next;
    });
    read();
    const timer = window.setInterval(read, 250);
    return () => window.clearInterval(timer);
  }, [best]);

  if (instrument === null) {
    return (
      <section data-testid="symbol-inspector" className="shrink-0 border-t border-panel-edge px-3.5 py-4 text-[12px] text-ink-muted">
        Pick a symbol to see its quote.
      </section>
    );
  }
  const [symbol = '', venue = ''] = instrument.split('@');
  const bars = source.barsOf(instrument);
  const market = source.marketOf(instrument);
  const summary = source.summaryOf(instrument);
  const day = summary?.day ?? null;
  const yearSource = daily ?? bars;
  const year = yearSource === null ? null : spanRange(yearSource, YEAR_MS);
  const fullYear = year !== null && year.coveredMs >= YEAR_MS - 7 * DAY_MS;
  const price = quote.price;
  const spread = book !== null && book.bid !== null && book.ask !== null ? book.ask - book.bid : null;
  const alias = market === null ? null : marketTitle(market);
  const perf = yearSource === null ? null : performance(yearSource, price);
  const hasPerf = perf !== null && PERFORMANCE_PERIODS.some((p) => perf[p] !== null);

  return (
    <section data-testid="symbol-inspector" data-instrument={instrument} className="shrink-0 border-t border-panel-edge px-3.5 pt-3.5 pb-3.5">
      <div className="flex items-center gap-2.5">
        <PairMark instrument={instrument} size={30} />
        <div className="min-w-0 flex-1 leading-tight">
          <div className="flex items-baseline gap-1.5">
            <span className="truncate text-[15px] font-semibold text-ink">{symbol}</span>
            {!description.includes(venueLabel(venue)) && <span className="text-[11px] text-ink-faint">{venueLabel(venue)}</span>}
          </div>
          <div className="truncate text-[11.5px] text-ink-muted" title={alias?.note}>
            {description}
          </div>
        </div>
        {onStar !== null && (
          <button
            type="button"
            data-testid="live-favorite"
            aria-pressed={starred}
            aria-label={starred ? 'Remove from watchlist' : 'Add to watchlist'}
            title={starred ? 'Remove from watchlist' : 'Add to watchlist'}
            className="grid size-7 place-items-center rounded text-ink-muted hover:bg-panel-hover hover:text-ink"
            onClick={onStar}
          >
            <Star className={cn('size-4', starred && 'fill-warn text-warn')} strokeWidth={1.75} />
          </button>
        )}
      </div>

      <div className="mt-3 flex items-baseline gap-2">
        <span data-testid="inspector-price" className="tnum text-[28px] leading-none font-medium tracking-tight text-ink">
          {formatQuote(price)}
        </span>
        <span className={cn('tnum text-[13px] font-medium', toneOf(quote.change))}>
          {formatChange(quote.change, quote.price)} {formatChangePct(quote.changePct)}
        </span>
      </div>
      <div className="mt-1 flex items-center gap-1.5 text-[11px] text-ink-faint">
        <span className={cn('size-1.5 rounded-full', streaming ? 'bg-up' : 'bg-ink-faint')} />
        {streaming ? 'Streaming' : summary === null ? 'No bars loaded' : `Last bar ${new Date(summary.lastMs).toISOString().slice(0, 16).replace('T', ' ')} UTC`}
        <span className="ml-auto">24 h change</span>
      </div>

      {book !== null && (
        <div data-testid="inspector-book" className="tnum mt-3 grid grid-cols-[1fr_auto_1fr] items-center gap-1.5 text-[12px]">
          <span className="text-up">
            <span className="text-[11px] text-ink-faint">Bid </span>
            {formatQuote(book.bid)}
          </span>
          <span className="text-[11px] text-ink-faint">{spread === null ? '' : formatSpread(spread)}</span>
          <span className="text-right text-down">
            <span className="text-[11px] text-ink-faint">Ask </span>
            {formatQuote(book.ask)}
          </span>
        </div>
      )}

      {day !== null && <RangeBar testId="day-range" label="Day's range" low={day.low} high={day.high} value={price} />}
      {year !== null && (
        <RangeBar
          testId="year-range"
          label={fullYear ? '52-week range' : `Range of loaded bars (${plural(Math.max(1, Math.round(year.coveredMs / DAY_MS)), 'day')})`}
          low={year.low}
          high={year.high}
          value={price}
        />
      )}

      {hasPerf && (
        <div data-testid="inspector-performance" className="mt-3">
          <div className="mb-1.5 text-[11px] text-ink-faint">Performance</div>
          <div className="tnum grid grid-cols-3 gap-1">
            {PERFORMANCE_PERIODS.map((period) => {
              const v = perf[period];
              return (
                <div
                  key={period}
                  data-testid="inspector-performance-cell"
                  data-period={period}
                  data-value={v ?? ''}
                  className={cn(
                    'flex flex-col items-center rounded-md bg-panel-raised py-1.5 leading-tight',
                    v === null ? 'text-ink-faint' : v > 0 ? 'text-up' : v < 0 ? 'text-down' : 'text-ink-muted',
                  )}
                >
                  <span className="text-[12px] font-medium">{v === null ? '—' : formatChangePct(v * 100)}</span>
                  <span className="text-[10px] text-ink-faint">{period}</span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {chart?.[0] !== undefined && <Technicals bars={chart} timeframe={chart[0].timeframe} />}

      <dl className="tnum mt-3 grid grid-cols-2 gap-x-4 text-[12px]">
        <Stat label="Volume 24h" value={market?.volumeUsd != null ? formatUsd(market.volumeUsd) : day !== null && day.traded > 0 ? compactNumber(day.traded) : '—'} />
        {market?.funding != null && <Stat label="Funding / h" value={formatPct(market.funding * 100, 4)} />}
        {market?.openInterestUsd != null && <Stat label="Open interest" value={formatUsd(market.openInterestUsd)} />}
        {market?.maxLeverage != null && <Stat label="Max leverage" value={`${market.maxLeverage}×`} />}
        <Stat label="Bars" value={summary === null ? '—' : summary.bars.toLocaleString('en-US')} />
        <Stat label="Interval" value={summary?.timeframe ?? '—'} />
      </dl>
    </section>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-2 py-1">
      <dt className="whitespace-nowrap text-ink-faint">{label}</dt>
      <dd className="truncate text-ink" title={value}>
        {value}
      </dd>
    </div>
  );
}

/** Low and high with a marker where `value` sits between them. */
function RangeBar({ testId, label, low, high, value }: { testId: string; label: string; low: number; high: number; value: number | null }) {
  const at = value === null || high === low ? 0.5 : Math.min(1, Math.max(0, (value - low) / (high - low)));
  return (
    <div data-testid={testId} className="mt-3">
      <div className="mb-1 flex justify-between text-[11px] text-ink-faint">
        <span>{label}</span>
      </div>
      <div className="relative h-1 rounded-full bg-edge-strong">
        <div className="absolute inset-y-0 left-0 rounded-full bg-ink-faint" style={{ width: `${at * 100}%` }} />
        <span className="absolute top-1/2 h-2.5 w-[3px] -translate-x-1/2 -translate-y-1/2 rounded-sm bg-ink shadow-[0_0_0_2px_var(--color-panel)]" style={{ left: `${at * 100}%` }} />
      </div>
      <div className="tnum mt-1 flex justify-between text-[11.5px] text-ink-muted">
        <span>{formatQuote(low)}</span>
        <span>{formatQuote(high)}</span>
      </div>
    </div>
  );
}

const plural = (n: number, word: string) => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;
