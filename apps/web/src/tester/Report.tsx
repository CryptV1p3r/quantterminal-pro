import type { StrategyBacktest } from '@quantterminal/quant-wasm/strategy';
import type { NormalizedBar } from '@quantterminal/sdk';
import { useMemo, useState, type ReactNode } from 'react';

import { cn } from '../ui/cn.ts';
import { formatCompact, formatNumber, formatPercent } from '../ui/format.ts';
import { Segments } from '../ui/Segments.tsx';
import { EquityChart } from './EquityChart.tsx';
import { PERIODS, YEARLY_DAYS, buyAndHold, byPeriod, coversYearly, drawdowns, returnBins, streaks, totals, type Period, type PeriodResult, type ReturnBin, type SideResult } from './report.ts';

const signed = (value: number): string => (value > 0 ? `+${formatNumber(value)}` : formatNumber(value));
const tone = (value: number | null) => (value === null || value === 0 ? undefined : value > 0 ? 'text-up' : 'text-down');

function Section({ title, actions, children }: { title: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2.5">
      <header className="flex min-h-7 flex-wrap items-center gap-2">
        <h3 className="mr-auto text-[14px] font-medium">{title}</h3>
        {actions}
      </header>
      {children}
    </section>
  );
}

function Tile({ label, value, detail, className, testId }: { label: string; value: string; detail: string; className?: string | undefined; testId?: string }) {
  return (
    <div className="flex flex-col gap-0.5 rounded-lg bg-panel-raised px-3 py-2">
      <span className="text-[13px] text-ink-muted">{label}</span>
      <span data-testid={testId} className={cn('tnum text-[18px] leading-tight font-medium', className)}>
        {value}
      </span>
      <span className="tnum text-[13px] text-ink-muted">{detail}</span>
    </div>
  );
}

function Figure({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-2">
      <dt className="text-ink-muted">{label}</dt>
      <dd className="tnum">{children}</dd>
    </div>
  );
}

const PERIOD_LABELS: Record<Period, string> = { month: 'Monthly', quarter: 'Quarterly', year: 'Yearly' };

/** Profit per period as bars around zero, beside buying and holding. The newest periods are in view first. */
function PeriodBars({ rows }: { rows: readonly PeriodResult[] }) {
  const [shown, setShown] = useState<string | null>(null);
  const values = rows.flatMap((r) => (r.hold === null ? [r.pnl] : [r.pnl, r.hold]));
  const high = values.reduce((a, b) => Math.max(a, b), 0);
  const low = values.reduce((a, b) => Math.min(a, b), 0);
  const span = high - low || 1;
  const zero = (high / span) * 100;
  const bar = (value: number, className: string) => (
    <span className={cn('absolute w-full rounded-[2px]', className)} style={value >= 0 ? { bottom: `${100 - zero}%`, height: `${Math.max((value / span) * 100, 0.6)}%` } : { top: `${zero}%`, height: `${Math.max((-value / span) * 100, 0.6)}%` }} />
  );
  const row = rows.find((r) => r.label === shown) ?? rows.at(-1);
  return (
    <div className="flex flex-col gap-2">
      <div className="flex justify-start overflow-x-auto pb-1 [direction:rtl]">
        <div className="flex h-36 min-w-full items-stretch gap-1 [direction:ltr]">
          {rows.map((r) => (
            <div key={r.label} data-testid="tester-period" data-label={r.label} className="flex min-w-11 flex-1 flex-col gap-1 rounded-md hover:bg-panel-raised" onPointerEnter={() => setShown(r.label)} onPointerLeave={() => setShown(null)}>
              <div className="relative mx-auto flex w-full max-w-14 flex-1 gap-0.5 px-1.5 pt-1">
                <span className="absolute inset-x-0 h-px bg-edge" style={{ top: `${zero}%` }} />
                <span className="relative flex-1">{bar(r.pnl, r.pnl >= 0 ? 'bg-up' : 'bg-down')}</span>
                {r.hold !== null && <span className="relative flex-1">{bar(r.hold, 'bg-ink-faint')}</span>}
              </div>
              <span className="truncate text-center text-[13px] text-ink-faint">{r.label.replace(/ 20(\d\d)$/, " '$1")}</span>
            </div>
          ))}
        </div>
      </div>
      {row !== undefined && (
        <p data-testid="tester-period-detail" className="tnum flex flex-wrap gap-x-4 gap-y-1 text-[13px] text-ink-muted">
          <span className="text-ink">{row.label}</span>
          <span>
            Strategy{' '}
            <b className={cn('font-medium', tone(row.pnl))}>
              {signed(row.pnl)} ({formatPercent(row.change, 2, true)})
            </b>
          </span>
          {row.hold !== null && (
            <span>
              Buy and hold <b className="font-medium text-ink">{signed(row.hold)}</b>
            </span>
          )}
          <span>{row.trades === 1 ? '1 trade closed' : `${row.trades} trades closed`}</span>
        </p>
      )}
    </div>
  );
}

const SIDE_ROWS: readonly { label: string; of: (s: SideResult) => ReactNode; className?: (s: SideResult) => string | undefined }[] = [
  { label: 'Net profit', of: (s) => signed(s.net), className: (s) => tone(s.net) },
  { label: 'Won', of: (s) => formatNumber(s.profit) },
  { label: 'Lost', of: (s) => formatNumber(s.loss) },
  { label: 'Trades', of: (s) => s.trades },
  { label: 'Win rate', of: (s) => formatPercent(s.trades === 0 ? null : s.wins / s.trades, 1) },
  { label: 'Average win', of: (s) => formatPercent(s.averageWin, 2, true) },
  { label: 'Average loss', of: (s) => formatPercent(s.averageLoss) },
  { label: 'Best trade', of: (s) => formatPercent(s.best, 2, true) },
  { label: 'Worst trade', of: (s) => formatPercent(s.worst) },
  { label: 'Bars in winners', of: (s) => formatNumber(s.winBars, 1) },
  { label: 'Bars in losers', of: (s) => formatNumber(s.lossBars, 1) },
  { label: 'Fees', of: (s) => formatNumber(s.fees) },
];

/** How many trades returned how much, losses on the left of zero. */
function ReturnChart({ bins }: { bins: readonly ReturnBin[] }) {
  const most = bins.reduce((a, b) => Math.max(a, b.count), 1);
  const [first, last] = [bins[0], bins.at(-1)];
  if (first === undefined || last === undefined) return null;
  const zero = (-first.from / (last.to - first.from || 1)) * 100;
  const digits = last.to - first.from < 0.1 ? 1 : 0;
  return (
    <div data-testid="tester-returns" className="flex flex-col gap-1">
      <div className="flex h-32 items-end gap-0.5">
        {bins.map((b) => (
          <div
            key={b.from}
            className={cn('min-w-0 flex-1 rounded-t-[2px]', b.from < 0 ? 'bg-down' : 'bg-up')}
            style={{ height: b.count === 0 ? 0 : `${Math.max((b.count / most) * 100, 2)}%` }}
            title={`${formatPercent(b.from, 2, true)} to ${formatPercent(b.to, 2, true)}: ${b.count === 1 ? '1 trade' : `${b.count} trades`}`}
          />
        ))}
      </div>
      <div className="tnum relative h-4 text-[13px] text-ink-faint">
        <span className="absolute left-0">{first.from < 0 ? formatPercent(first.from, digits) : '0%'}</span>
        {zero > 15 && zero < 85 && (
          <span className="absolute -translate-x-1/2" style={{ left: `${zero}%` }}>
            0%
          </span>
        )}
        <span className="absolute right-0">{last.to > 0 ? formatPercent(last.to, digits, true) : '0%'}</span>
      </div>
    </div>
  );
}

interface ReportProps {
  result: StrategyBacktest;
  /** The bars the backtest ran on. */
  bars: readonly NormalizedBar[];
  initial: number;
}

/** The report of one backtest: the account over time, results by period and by side, and how trades turned out. */
export function Report({ result, bars, initial }: ReportProps) {
  const [unit, setUnit] = useState<'money' | 'percent'>('money');
  const [compare, setCompare] = useState(true);
  const [period, setPeriod] = useState<Period>('month');
  const { metrics, equity, trades } = result;
  const times = useMemo(() => bars.map((b) => b.ts_open), [bars]);
  const hold = useMemo(() => buyAndHold(bars, initial), [bars, initial]);
  const drawdown = useMemo(() => drawdowns(equity, initial), [equity, initial]);
  const periods = useMemo(() => byPeriod(bars, equity, hold, trades, initial, period), [bars, equity, hold, trades, initial, period]);
  const sides = useMemo(() => [totals(trades), totals(trades.filter((t) => t.side === 'LONG')), totals(trades.filter((t) => t.side === 'SHORT'))] as const, [trades]);
  const bins = useMemo(() => returnBins(trades), [trades]);
  const run = useMemo(() => streaks(trades), [trades]);
  const net = metrics.final_equity - initial;
  const held = hold?.at(-1);
  const yearly = coversYearly(bars);
  return (
    <div data-testid="tester-overview" className="flex flex-col gap-6 pb-2">
      <div className="flex flex-col gap-3">
        <div className="grid grid-cols-2 gap-2 @[560px]:grid-cols-4">
          <Tile label="Net profit" value={formatPercent(metrics.total_return, 2, true)} detail={`${signed(net)} on ${formatCompact(initial)}`} className={tone(net)} testId="tester-return" />
          <Tile label="Largest drawdown" value={formatPercent(metrics.max_drawdown)} detail={`Calmar ${formatNumber(yearly ? metrics.calmar : null)}`} />
          <Tile label="Win rate" value={formatPercent(metrics.win_rate, 1)} detail={`${sides[0].wins} of ${metrics.trade_count} trades`} />
          <Tile label="Profit factor" value={formatNumber(metrics.profit_factor)} detail="Won for every 1 lost" />
        </div>
        <dl className="grid grid-cols-2 gap-x-6 gap-y-1 px-0.5 @[560px]:grid-cols-4">
          <Figure label="Sharpe">
            <span data-testid="tester-sharpe">{formatNumber(metrics.sharpe)}</span>
          </Figure>
          <Figure label="Sortino">{formatNumber(metrics.sortino)}</Figure>
          <Figure label="Yearly growth">{formatPercent(yearly ? metrics.cagr : null)}</Figure>
          <Figure label="Volatility">{formatPercent(metrics.volatility)}</Figure>
          <Figure label="Trades">
            <span data-testid="tester-trades">{metrics.trade_count}</span>
          </Figure>
          <Figure label="Average R">{formatNumber(metrics.avg_r_multiple)}</Figure>
          <Figure label="Time in market">{formatPercent(metrics.exposure, 1)}</Figure>
          <Figure label="Buy and hold">{held === undefined ? '—' : formatPercent(held / initial - 1, 2, true)}</Figure>
        </dl>
        {!yearly && (
          <p data-testid="tester-short" className="px-0.5 text-[13px] text-ink-muted">
            Yearly growth and Calmar need at least {YEARLY_DAYS} days of bars.
          </p>
        )}
      </div>

      <Section
        title="Account"
        actions={
          <>
            {hold !== null && (
              <button
                type="button"
                data-testid="tester-hold"
                aria-pressed={compare}
                className={cn('h-7 rounded-lg px-2.5 text-[13px]', compare ? 'bg-edge-strong text-ink' : 'bg-panel-raised text-ink-muted hover:text-ink')}
                onClick={() => setCompare(!compare)}
              >
                Buy and hold
              </button>
            )}
            <Segments
              label="Show the account in"
              testId="tester-unit"
              value={unit}
              onChange={setUnit}
              options={[
                { id: 'money', label: 'Money' },
                { id: 'percent', label: 'Percent' },
              ]}
            />
          </>
        }
      >
        <EquityChart times={times} equity={equity} hold={compare ? hold : null} drawdown={drawdown} initial={initial} percent={unit === 'percent'} />
      </Section>

      <Section title="Profit by period" actions={<Segments label="Period" testId="tester-by" value={period} onChange={setPeriod} options={PERIODS.map((id) => ({ id, label: PERIOD_LABELS[id] }))} />}>
        <PeriodBars rows={periods} />
      </Section>

      <div className="grid gap-6 @[640px]:grid-cols-2">
        <Section title="Long and short">
          <table data-testid="tester-sides" className="w-full text-right">
            <thead className="text-ink-muted">
              <tr>
                <th className="text-left font-normal" />
                <th className="py-1 font-normal">All</th>
                <th className="py-1 font-normal">Long</th>
                <th className="py-1 font-normal">Short</th>
              </tr>
            </thead>
            <tbody>
              {SIDE_ROWS.map((row) => (
                <tr key={row.label}>
                  <th className="py-0.5 text-left font-normal text-ink-muted">{row.label}</th>
                  {sides.map((side, i) => (
                    <td key={i} className={cn('py-0.5 pl-3', side.trades === 0 ? 'text-ink-faint' : row.className?.(side))}>
                      {side.trades === 0 ? '—' : row.of(side)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </Section>
        <Section title="Trade returns">
          {bins.length === 0 ? <p className="text-ink-muted">No trades closed.</p> : <ReturnChart bins={bins} />}
          <dl className="grid grid-cols-2 gap-x-6 gap-y-1">
            <Figure label="Wins in a row">{run.wins}</Figure>
            <Figure label="Losses in a row">{run.losses}</Figure>
            <Figure label="Average win">{formatPercent(sides[0].averageWin, 2, true)}</Figure>
            <Figure label="Average loss">{formatPercent(sides[0].averageLoss)}</Figure>
          </dl>
        </Section>
      </div>
      <p className="text-ink-faint">
        {result.mode === 'bars' ? 'Event-driven' : 'Vectorized'} run, strategy {result.strategy_hash.slice(0, 12)}
      </p>
    </div>
  );
}
