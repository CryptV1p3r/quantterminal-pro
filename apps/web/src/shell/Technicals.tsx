import type { NormalizedBar } from '@quantterminal/sdk';
import { useMemo } from 'react';

import { latestRatings, ratingWord } from '../indicators/ratings.ts';
import { cn } from '../ui/cn.ts';
import { intervalLabel } from './intervalGroups.ts';

const toneOf = (value: number) => (value > 0.1 ? 'text-up' : value < -0.1 ? 'text-down' : 'text-ink-muted');

/** Sell on the left, buy on the right; the middle fifth is neutral. */
const BANDS = [
  { until: -0.5, className: 'bg-down' },
  { until: -0.1, className: 'bg-down/45' },
  { until: 0.1, className: 'bg-edge-strong' },
  { until: 0.5, className: 'bg-up/45' },
  { until: 1, className: 'bg-up' },
];

interface TechnicalsProps {
  bars: readonly NormalizedBar[];
  timeframe: string;
}

/** How 26 common indicators read the chart's newest bar: one rating, and its two halves. */
export function Technicals({ bars, timeframe }: TechnicalsProps) {
  const ratings = useMemo(() => latestRatings(bars), [bars]);
  if (ratings === null) return null;
  const word = ratingWord(ratings.overall);
  let from = -1;
  return (
    <div data-testid="inspector-technicals" data-rating={word} className="mt-3" title="26 common indicators vote buy, sell or neutral on the newest bar. A summary of indicators, not advice.">
      <div className="mb-1.5 flex items-baseline justify-between text-[12px] text-ink-faint">
        <span>Technicals on {intervalLabel(timeframe)}</span>
        <span className={cn('text-[13.5px] font-medium', toneOf(ratings.overall))}>{word}</span>
      </div>
      <div className="relative flex gap-0.5">
        {BANDS.map(({ until, className }) => {
          const share = (until - from) / 2;
          from = until;
          return <span key={until} className={cn('h-1 rounded-full', className)} style={{ flexGrow: share, flexBasis: 0 }} />;
        })}
        <span
          className="absolute top-1/2 h-2.5 w-[3px] -translate-x-1/2 -translate-y-1/2 rounded-sm bg-ink shadow-[0_0_0_2px_var(--color-panel)]"
          style={{ left: `${String(((ratings.overall + 1) / 2) * 100)}%` }}
        />
      </div>
      <div className="mt-2 grid grid-cols-2 gap-x-4 text-[13px]">
        <Half label="Averages" value={ratings.averages} />
        <Half label="Oscillators" value={ratings.oscillators} />
      </div>
    </div>
  );
}

function Half({ label, value }: { label: string; value: number }) {
  return (
    <div className="flex items-baseline justify-between gap-2">
      <span className="text-ink-faint">{label}</span>
      <span className={toneOf(value)}>{ratingWord(value)}</span>
    </div>
  );
}
