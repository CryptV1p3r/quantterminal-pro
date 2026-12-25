/** What the app says about a signed track record and about the paper record of a strategy. */

import type { PaperRecord, TrackRecordPayload } from './api.ts';
import { fmt, pct, when } from './shared.tsx';

/** The performance of a record, or its balances where the source reports nothing else: there a deposit looks like a profit. */
export function recordText(r: TrackRecordPayload, all = false): string {
  const m = r.metrics;
  if (!r.flows_adjusted || m === null) {
    const digits = r.currency === 'BTC' ? 6 : 2;
    return `balance ${fmt(r.first_equity, digits)} → ${fmt(r.last_equity, digits)} ${r.currency}, no return: this source does not tell deposits from profit`;
  }
  if (!all) return `return ${pct(m.total_return)} · Sharpe ${fmt(m.sharpe)} · max DD ${pct(m.max_drawdown)}`;
  return `return ${pct(m.total_return)} · CAGR ${pct(m.cagr)} · Sharpe ${fmt(m.sharpe)} · Sortino ${fmt(m.sortino)} · max DD ${pct(m.max_drawdown)} · net ${fmt(r.net_pnl)} ${r.currency} (deposits and withdrawals excluded)`;
}

export function recordPeriod(r: TrackRecordPayload): string {
  const from = r.first_ts ?? r.metrics?.start_ts;
  const to = r.last_ts ?? r.metrics?.end_ts;
  return `${from === undefined ? '—' : when(from)} → ${to === undefined ? '—' : when(to)} (${r.points ?? r.metrics?.points ?? 0} points, ${r.window})`;
}

const counted = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function paperText(p: PaperRecord): string {
  const parts = [
    `${counted(p.trades, 'trade', 'trades')} signalled by the strategy over ${fmt(p.days, 1)} days, net ${fmt(p.net_pnl)}`,
    `return ${pct(p.total_return)} on the amounts traded`,
    `max DD ${pct(p.max_drawdown)}`,
  ];
  if (p.track_record !== null) parts.push(`Sharpe ${fmt(p.track_record.sharpe)}`);
  if (p.open > 0) parts.push(`${p.open} still open`);
  if (p.left_out > 0) parts.push(`${counted(p.left_out, 'other order', 'other orders')} left out`);
  return parts.join(' · ');
}
