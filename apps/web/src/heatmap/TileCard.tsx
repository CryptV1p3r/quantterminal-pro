import { cn } from '../ui/cn.ts';
import { formatUsd } from '../live/browse.ts';
import { formatQuote, toneOf } from '../shell/quotes.ts';
import { TileMark } from './TileMark.tsx';
import type { Tile } from './model.ts';
import { formatFigure } from './paint.ts';

const WINDOWS = [
  ['1h', '1h'],
  ['24h', '24h'],
  ['7d', '7d'],
  ['30d', '30d'],
  ['1y', '1y'],
] as const;

const day = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

interface TileCardProps {
  tile: Tile;
  /** Opens its chart; absent for a card that only follows the pointer. */
  onOpen?: (() => void) | undefined;
}

/** What is known of one market: price, change over every window, size and volume, and the way to its chart. */
export function TileCard({ tile, onOpen }: TileCardProps) {
  const facts: [string, string][] = [];
  if (tile.weight !== null) facts.push(['Share of the index', `${(tile.weight * 100).toFixed(2)}%`]);
  if (tile.cap !== null) facts.push(['Market cap', formatUsd(tile.cap)]);
  if (tile.volume !== null) facts.push(['Volume 24h', formatUsd(tile.volume)]);
  if (tile.interest !== null) facts.push(['Open interest', formatUsd(tile.interest)]);
  if (tile.funding !== null) facts.push(['Funding a year', formatFigure(tile.funding)]);
  const windows = WINDOWS.filter(([w]) => tile.change[w] !== undefined && tile.change[w] !== null);
  const day24 = tile.change['24h'] ?? null;
  return (
    <div className="flex w-[268px] flex-col gap-3 p-3.5">
      <div className="flex items-center gap-2.5">
        <TileMark tile={tile} size={34} />
        <div className="min-w-0 flex-1 leading-tight">
          <div className="truncate text-[15px] font-semibold text-ink">{tile.label}</div>
          <div className="truncate text-[12px] text-ink-muted">{tile.name}</div>
        </div>
      </div>
      <div className="tnum flex items-baseline gap-2">
        <span className="text-[22px] leading-none font-semibold text-ink">{formatQuote(tile.price)}</span>
        <span className={cn('text-[14px] font-medium', toneOf(day24))}>{day24 === null ? '' : formatFigure(day24)}</span>
      </div>
      {windows.length > 1 && (
        <div className="tnum grid auto-cols-fr grid-flow-col gap-1 text-center text-[11.5px]">
          {windows.map(([w, label]) => (
            <div key={w} className="leading-snug">
              <div className="text-ink-faint">{label}</div>
              <div className={toneOf(tile.change[w] ?? null)}>{formatFigure(tile.change[w] ?? null)}</div>
            </div>
          ))}
        </div>
      )}
      {facts.length > 0 && (
        <dl className="tnum flex flex-col gap-1 text-[12.5px]">
          {facts.map(([label, value]) => (
            <div key={label} className="flex justify-between gap-3">
              <dt className="text-ink-muted">{label}</dt>
              <dd className="text-ink">{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {tile.closedAt !== null && <p className="text-[12px] text-ink-faint">Closing prices of {day.format(tile.closedAt)}</p>}
      {onOpen !== undefined &&
        (tile.instrument === null ? (
          <p className="text-[12px] leading-snug text-ink-muted">No free source has bars of {tile.label}. Import a file to chart it.</p>
        ) : (
          <button type="button" data-testid="heatmap-open-chart" className="h-9 rounded-lg bg-ink text-[13px] font-semibold text-canvas hover:bg-accent-strong" onClick={onOpen}>
            Open chart
          </button>
        ))}
    </div>
  );
}
