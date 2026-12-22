import { memo, useContext, type CSSProperties } from 'react';

import { QuoteContext } from '../shell/quotes.ts';
import { cn } from '../ui/cn.ts';
import sheetUrl from './coins.webp';
import { pairIcon, SHEET_COLUMNS, SHEET_ROWS } from './pair.ts';

/** One icon of the sheet, filling its box. */
function iconStyle(index: number): CSSProperties {
  return {
    backgroundImage: `url(${sheetUrl})`,
    backgroundSize: `${SHEET_COLUMNS * 100}% ${SHEET_ROWS * 100}%`,
    backgroundPosition: `${((index % SHEET_COLUMNS) / (SHEET_COLUMNS - 1)) * 100}% ${(Math.floor(index / SHEET_COLUMNS) / (SHEET_ROWS - 1)) * 100}%`,
  };
}

interface PairMarkProps {
  /** `symbol@venue`. */
  instrument: string;
  /** Asset class, where the row knows it; otherwise that of the instrument's stored bars. */
  assetClass?: string | undefined;
  /** Pixels across. */
  size?: number;
  /** Leave the quote asset out, where the pair is obvious or the mark is small. */
  single?: boolean;
  className?: string;
}

/**
 * The mark of an instrument: its coin's icon with the quote asset's small icon over the corner, a
 * currency's flag, or two letters when there is no icon of it.
 */
export const PairMark = memo(function PairMark({ instrument, assetClass, size = 22, single = false, className }: PairMarkProps) {
  const stored = useContext(QuoteContext).summaryOf(instrument)?.assetClass;
  const icon = pairIcon(instrument, assetClass ?? stored);
  const quote = single ? null : icon.quote;
  const badge = Math.round(size * 0.52);
  return (
    <span aria-hidden="true" data-testid="pair-mark" data-icon={icon.base !== null} data-quote={quote !== null} className={cn('relative block shrink-0', className)} style={{ width: size, height: size }}>
      {icon.base === null ? (
        <span className="grid size-full place-items-center rounded-full bg-edge-strong font-semibold text-ink" style={{ fontSize: Math.max(8, Math.round(size * 0.4)) }}>
          {icon.letters}
        </span>
      ) : (
        <span
          className="block size-full rounded-full"
          style={
            // The badge cuts a ring out of the icon, whatever the row's background is.
            quote === null
              ? iconStyle(icon.base)
              : { ...iconStyle(icon.base), maskImage: `radial-gradient(circle at ${size - badge / 2 + 2}px ${size - badge / 2 + 2}px, transparent ${badge / 2 + 1}px, black ${badge / 2 + 1.5}px)` }
          }
        />
      )}
      {quote !== null && <span className="absolute -right-0.5 -bottom-0.5 rounded-full" style={{ ...iconStyle(quote), width: badge, height: badge }} />}
    </span>
  );
});
