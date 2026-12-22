import { seasonals, type BucketStats, type Seasonals } from '@quantterminal/quant-wasm';
import type { NormalizedBar } from '@quantterminal/sdk';
import { CalendarRange } from 'lucide-react';
import { useMemo } from 'react';

import { EMPTY_ACTION, EmptyState, IMPORT_BARS_INPUT } from '../ui/EmptyState.tsx';
import { formatPercent } from '../ui/format.ts';
import { changeColor } from './colors.ts';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

interface SeasonalsPanelProps {
  /** `symbol@venue` of the active pane. */
  instrument: string | null;
  /** Its bars in a timeframe of one day or finer (`null` when it has none). */
  bars: readonly NormalizedBar[] | null;
  /** Its bars are being read from the lake. */
  loading: boolean;
  coreReady: boolean;
}

type Computed = { ok: true; value: Seasonals } | { ok: false; error: string };

/** Shortest span of bars, in days, that gives a month-by-month table worth reading. */
const MIN_DAYS = 60;

function StatsRow({ label, stats, pick, testId }: { label: string; stats: readonly BucketStats[]; pick: (s: BucketStats) => number | null; testId: string }) {
  const values = stats.map(pick);
  return (
    <tr className="border-t border-panel-edge">
      <th className="px-2 py-0.5 text-left font-normal text-ink-muted">{label}</th>
      {values.map((v, i) => (
        <td key={i} data-testid={testId} className="px-1 py-0.5 text-right tabular-nums">
          {label === 'Up %' ? formatPercent(v, 0) : formatPercent(v, 2, true)}
        </td>
      ))}
    </tr>
  );
}

/** Seasonals: a year × month return matrix with per-month and per-weekday statistics, from the Rust core. */
export function SeasonalsPanel({ instrument, bars, loading, coreReady }: SeasonalsPanelProps) {
  const computed = useMemo((): Computed | null => {
    if (!coreReady || bars === null || bars.length < 2) return null;
    try {
      return { ok: true, value: seasonals(bars.map((b) => b.ts_open), bars.map((b) => b.close)) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }, [bars, coreReady]);

  if (bars === null && loading) return <div data-testid="seasonals-panel" className="p-3 text-xs text-ink-muted">Loading bars…</div>;
  const days = bars === null || bars.length < 2 ? 0 : ((bars.at(-1)?.ts_open ?? 0) - (bars[0]?.ts_open ?? 0)) / 86_400_000;
  if (instrument === null || bars === null || days < MIN_DAYS) {
    const span = days < 1 ? 'less than a day' : days < 2 ? '1 day' : `${Math.floor(days)} days`;
    return (
      <div data-testid="seasonals-panel" className="h-full">
        <EmptyState
          icon={CalendarRange}
          title={instrument === null ? 'No chart to read seasonals from' : 'Not enough history for seasonals'}
          testId="seasonals-empty"
          action={
            <label htmlFor={IMPORT_BARS_INPUT} className={EMPTY_ACTION}>
              Import bars
            </label>
          }
        >
          {instrument === null
            ? 'Open or import bars, daily or finer, to compare months and weekdays.'
            : bars === null
              ? `${instrument} has no bars of one day or finer.`
              : `${instrument} covers ${span}; seasonals need at least two months of bars.`}
        </EmptyState>
      </div>
    );
  }
  if (computed === null) return <div data-testid="seasonals-panel" className="p-3 text-xs text-ink-muted">Computing seasonals…</div>;
  if (!computed.ok) {
    return (
      <div data-testid="seasonals-panel" className="p-3 text-xs text-down">
        {computed.error}
      </div>
    );
  }
  const s = computed.value;
  const years = [...s.years].reverse();
  const range = 0.08;
  return (
    <div data-testid="seasonals-panel" className="flex flex-wrap gap-6 p-3 text-xs">
      <div>
        <div className="mb-1 text-ink-muted">
          {instrument} · monthly returns (month-end close over the previous month-end close, UTC) · {s.days} days
        </div>
        <table data-testid="seasonals-matrix" className="border-collapse">
          <thead>
            <tr className="text-ink-muted">
              <th className="px-2 text-left font-normal">Year</th>
              {MONTHS.map((m) => (
                <th key={m} className="w-14 px-1 text-right font-normal">
                  {m}
                </th>
              ))}
              <th className="w-16 px-1 text-right font-normal">Year</th>
            </tr>
          </thead>
          <tbody>
            {years.map((y) => (
              <tr key={y.year}>
                <th className="px-2 text-left font-normal text-ink-muted">{y.year}</th>
                {y.months.map((v, i) => (
                  <td
                    key={i}
                    data-testid="seasonals-cell"
                    data-year={y.year}
                    data-month={i + 1}
                    data-value={v ?? ''}
                    className="px-1 py-0.5 text-right tabular-nums"
                    style={{ background: v === null ? undefined : changeColor(v, range) }}
                  >
                    {v === null ? '' : formatPercent(v, 1, true)}
                  </td>
                ))}
                <td
                  data-testid="seasonals-year"
                  data-year={y.year}
                  data-value={y.total ?? ''}
                  className="px-1 py-0.5 text-right font-semibold tabular-nums"
                  style={{ background: y.total === null ? undefined : changeColor(y.total, range * 3) }}
                >
                  {y.total === null ? '' : formatPercent(y.total, 1, true)}
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <StatsRow label="Mean" stats={s.month_stats} pick={(b) => b.mean} testId="seasonals-mean" />
            <StatsRow label="Median" stats={s.month_stats} pick={(b) => b.median} testId="seasonals-median" />
            <StatsRow label="Up %" stats={s.month_stats} pick={(b) => b.positive_ratio} testId="seasonals-up" />
          </tfoot>
        </table>
      </div>
      <div>
        <div className="mb-1 text-ink-muted">Daily returns by weekday</div>
        <table data-testid="seasonals-weekdays" className="border-collapse">
          <thead>
            <tr className="text-ink-muted">
              <th className="px-2 text-left font-normal">Day</th>
              <th className="px-2 text-right font-normal">Days</th>
              <th className="px-2 text-right font-normal">Mean</th>
              <th className="px-2 text-right font-normal">Up %</th>
              <th className="px-2 text-right font-normal">Best</th>
              <th className="px-2 text-right font-normal">Worst</th>
            </tr>
          </thead>
          <tbody>
            {s.weekday_stats.map((b, i) => (
              <tr key={WEEKDAYS[i]} data-testid="seasonals-weekday" data-count={b.count}>
                <th className="px-2 text-left font-normal text-ink-muted">{WEEKDAYS[i]}</th>
                <td className="px-2 text-right tabular-nums">{b.count}</td>
                <td className="px-2 text-right tabular-nums" style={{ color: b.mean === null ? undefined : changeColor(b.mean, 0.002) }}>
                  {formatPercent(b.mean, 3, true)}
                </td>
                <td className="px-2 text-right tabular-nums">{formatPercent(b.positive_ratio, 0)}</td>
                <td className="px-2 text-right tabular-nums">{formatPercent(b.best, 2, true)}</td>
                <td className="px-2 text-right tabular-nums">{formatPercent(b.worst, 2, true)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
