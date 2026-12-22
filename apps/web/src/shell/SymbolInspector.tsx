import type { NormalizedBar } from '@quantterminal/sdk';
import { Star } from 'lucide-react';
import { useContext, useEffect, useState } from 'react';

import { PairMark } from '../coins/PairMark.tsx';
import { compactNumber } from '../chart/compactNumber.ts';
import { venueLabel } from '../live/markets.ts';
import { formatPct, formatUsd, marketTitle } from '../live/browse.ts';
import { cn } from '../ui/cn.ts';
import type { BestQuote } from '../live/useLiveFeed.ts';
import { PriceText } from './PriceText.tsx';
import { DAY_MS, formatChange, formatChangePct, formatQuote, performance, PERFORMANCE_PERIODS, QuoteContext, spanRange, toneOf, useQuote } from './quotes.ts';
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
  best: (() => BestQuote) | null;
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
  const [book, setBook] = useState<BestQuote | null>(null);
  useEffect(() => {
    if (best === null) {
      setBook(null);
      return undefined;
    }
    const read = () => setBook((prev) => {
      const next = best();
      return prev !== null && prev.bid === next.bid && prev.ask === next.ask && prev.bidSize === next.bidSize && prev.askSize === next.askSize ? prev : next;
    });
    read();
    const timer = window.setInterval(read, 250);
    return () => window.clearInterval(timer);
  }, [best]);

  if (instrument === null) {
    return (
      <section data-testid="symbol-inspector" className="px-4 py-4 text-[14px] text-ink-muted">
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
  const alias = market === null ? null : marketTitle(market);
  const perf = yearSource === null ? null : performance(yearSource, price);
  const hasPerf = perf !== null && PERFORMANCE_PERIODS.some((p) => perf[p] !== null);

  return (
    <section data-testid="symbol-inspector" data-instrument={instrument} className="h-full overflow-y-auto px-4 pt-3 pb-5">
      <div className="flex items-center gap-2.5">
        <PairMark instrument={instrument} size={30} />
        <span className="min-w-0 flex-1 truncate text-[17px] font-semibold text-ink">{symbol}</span>
        {onStar !== null && (
          <button
            type="button"
            data-testid="live-favorite"
            aria-pressed={starred}
            aria-label={starred ? 'Remove from watchlist' : 'Add to watchlist'}
            title={starred ? 'Remove from watchlist' : 'Add to watchlist'}
            className="grid size-8 place-items-center rounded-lg text-ink-muted hover:bg-panel-hover hover:text-ink"
            onClick={onStar}
          >
            <Star className={cn('size-[19px]', starred && 'fill-warn text-warn')} strokeWidth={1.5} />
          </button>
        )}
      </div>
      <p className="mt-2.5 truncate text-[14px] text-ink-muted" title={alias?.note}>
        {description}
        {!description.includes(venueLabel(venue)) && `, ${venueLabel(venue)}`}
      </p>

      <div className="mt-4 flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
        <PriceText testId="inspector-price" price={price} of={instrument} className="text-[34px] leading-none font-semibold tracking-tight text-ink" />
        <span className={cn('tnum text-[17px] font-medium whitespace-nowrap', toneOf(quote.change))} title="Change over 24 hours">
          {formatChange(quote.change, quote.price)} <span className="ml-1">{formatChangePct(quote.changePct)}</span>
        </span>
      </div>
      <div className={cn('mt-2 flex items-center gap-2 text-[14px]', streaming ? 'text-up' : 'text-ink-muted')}>
        <span className={cn('size-2 rounded-full', streaming ? 'bg-up' : 'bg-ink-faint')} />
        {streaming ? 'Live' : summary === null ? 'No saved bars' : `Last bar ${new Date(summary.lastMs).toISOString().slice(0, 16).replace('T', ' ')} UTC`}
      </div>

      {book !== null && (
        <div data-testid="inspector-book" className="tnum mt-3 flex flex-wrap gap-2 text-[14px]">
          <span className="rounded-full bg-mark/20 px-2.5 py-0.5 text-mark" title="Best bid × size">
            {formatQuote(book.bid)}
            {book.bidSize !== null && `×${compactNumber(book.bidSize)}`}
          </span>
          <span className="rounded-full bg-down/20 px-2.5 py-0.5 text-down" title="Best ask × size">
            {formatQuote(book.ask)}
            {book.askSize !== null && `×${compactNumber(book.askSize)}`}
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
        <div data-testid="inspector-performance" className="mt-5">
          <div className="mb-2 text-[15px] font-medium text-ink">Performance</div>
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
                  <span className="text-[13px] font-medium">{v === null ? '—' : formatChangePct(v * 100)}</span>
                  <span className="text-[11px] text-ink-faint">{period}</span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {chart?.[0] !== undefined && <Technicals bars={chart} timeframe={chart[0].timeframe} />}

      <dl className="tnum mt-4 text-[14px]">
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
      <dt className="whitespace-nowrap text-ink-muted">{label}</dt>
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
    <div data-testid={testId} className="mt-4">
      <div className="mb-1.5 flex justify-between text-[13px] text-ink-muted">
        <span>{label}</span>
      </div>
      <div className="relative h-1 rounded-full bg-edge-strong">
        <div className="absolute inset-y-0 left-0 rounded-full bg-ink-faint" style={{ width: `${at * 100}%` }} />
        <span className="absolute top-1/2 h-2.5 w-[3px] -translate-x-1/2 -translate-y-1/2 rounded-sm bg-ink shadow-[0_0_0_2px_var(--color-panel)]" style={{ left: `${at * 100}%` }} />
      </div>
      <div className="tnum mt-1 flex justify-between text-[12.5px] text-ink-muted">
        <span>{formatQuote(low)}</span>
        <span>{formatQuote(high)}</span>
      </div>
    </div>
  );
}

const plural = (n: number, word: string) => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;
