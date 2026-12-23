import { CalendarSearch, Plus, Star, X } from 'lucide-react';
import { useState } from 'react';

import { RANGES, type RangeId } from '../shell/BottomBar.tsx';
import type { IntervalBook } from '../shell/intervals.ts';
import { intervalName } from '../shell/QuickDialogs.tsx';
import { cn } from '../ui/cn.ts';
import { intervalGroups, isListed } from './intervalGroups.ts';
import { chip, ChipRow, GroupLabel, Sheet } from './Sheet.tsx';
import { readFlag, writeFlag } from './storage.ts';
import { useLongPress } from './useLongPress.ts';

const TIP_KEY = 'qt.phone.interval-tip';

interface IntervalSheetProps {
  timeframe: string | null;
  available: (tf: string) => boolean;
  book: IntervalBook;
  onPick: (tf: string) => void;
  onRange: (id: RangeId) => void;
  onGoTo: () => void;
  onCustom: () => void;
  onClose: () => void;
}

/** How far back the chart looks, and how long each of its bars lasts. */
export function IntervalSheet({ timeframe, available, book, onPick, onRange, onGoTo, onCustom, onClose }: IntervalSheetProps) {
  const [tip, setTip] = useState(() => readFlag(TIP_KEY, true));
  const groups = intervalGroups(available);
  const own = book.custom.filter((tf) => !isListed(tf));
  const dismiss = () => {
    setTip(false);
    writeFlag(TIP_KEY, false);
  };
  const button = (tf: string, enabled = true) => (
    <IntervalChip
      key={tf}
      tf={tf}
      chosen={tf === timeframe}
      starred={book.favorites.includes(tf)}
      enabled={enabled}
      onPick={onPick}
      onStar={() => {
        book.star(tf, !book.favorites.includes(tf));
        if (tip) dismiss();
      }}
    />
  );
  return (
    <Sheet
      title="Interval and date range"
      hideTitle
      testId="interval-sheet"
      onClose={onClose}
      footer={
        <button type="button" data-testid="interval-custom" className="flex h-12 w-full items-center justify-center gap-2 rounded-2xl bg-ink text-[16px] font-medium text-canvas active:bg-ink/80" onClick={onCustom}>
          <Plus className="size-5" strokeWidth={1.8} />
          Add another interval
        </button>
      }
    >
      <h2 className="px-5 pt-1 pb-3 text-[20px] font-semibold">Date range</h2>
      <ChipRow label="Date range">
        {RANGES.map((r) => (
          <button key={r.id} type="button" data-testid={`range-${r.id}`} className={cn(chip(false), 'tnum')} onClick={() => onRange(r.id)}>
            {r.id === 'ALL' ? 'All' : r.id}
          </button>
        ))}
        <button type="button" data-testid="go-to-button" aria-label="Go to a date" className={chip(false)} onClick={onGoTo}>
          <CalendarSearch className="size-5" strokeWidth={1.6} />
        </button>
      </ChipRow>
      <hr className="mt-5 border-edge-strong/60" />
      <h2 className="px-5 pt-4 pb-1 text-[20px] font-semibold">Interval</h2>
      {tip && (
        <div className="mx-5 mt-2 flex items-center gap-3 rounded-2xl border border-edge-strong py-2 pr-1.5 pl-4 text-[14px] leading-snug text-ink-muted">
          <Star className="size-5 shrink-0 text-warn" strokeWidth={1.6} />
          <span className="flex-1">Hold an interval to put it with your favorites, or to take it out.</span>
          <button type="button" data-testid="interval-tip-close" aria-label="Close the tip" className="grid size-10 shrink-0 place-items-center rounded-full active:bg-panel-hover" onClick={dismiss}>
            <X className="size-[18px]" />
          </button>
        </div>
      )}
      {book.favorites.length > 0 && (
        <>
          <GroupLabel>Favorites</GroupLabel>
          <div data-testid="interval-favorites">
            <ChipRow label="Favorites">{book.favorites.map((tf) => button(tf, available(tf)))}</ChipRow>
          </div>
        </>
      )}
      {own.length > 0 && (
        <>
          <GroupLabel>Added by you</GroupLabel>
          <ChipRow label="Added by you">
            {own.map((tf) => (
              <span key={tf} className="relative shrink-0 pr-2">
                {button(tf, available(tf))}
                <button
                  type="button"
                  data-testid={`interval-remove-${tf}`}
                  aria-label={`Remove ${intervalName(tf)}`}
                  className="absolute -top-0.5 right-0 grid size-6 place-items-center rounded-full bg-edge-strong text-ink active:bg-ink-faint"
                  onClick={() => book.remove(tf)}
                >
                  <X className="size-3.5" strokeWidth={2} />
                </button>
              </span>
            ))}
          </ChipRow>
        </>
      )}
      {groups.map((g) => (
        <section key={g.label}>
          <GroupLabel>{g.label}</GroupLabel>
          <ChipRow label={g.label}>{g.intervals.map((i) => button(i.tf, i.available))}</ChipRow>
        </section>
      ))}
    </Sheet>
  );
}

function IntervalChip({ tf, chosen, starred, enabled, onPick, onStar }: { tf: string; chosen: boolean; starred: boolean; enabled: boolean; onPick: (tf: string) => void; onStar: () => void }) {
  const press = useLongPress(() => onPick(tf), onStar);
  return (
    <button
      type="button"
      data-testid={`interval-${tf}`}
      data-starred={starred}
      aria-pressed={chosen}
      aria-label={`${intervalName(tf)}${starred ? ', a favorite' : ''}`}
      disabled={!enabled}
      className={cn(chip(chosen), 'tnum relative')}
      {...press}
    >
      {tf}
      {starred && <span className={cn('absolute top-1.5 right-1.5 size-1.5 rounded-full', chosen ? 'bg-canvas' : 'bg-warn')} />}
    </button>
  );
}
