import type { Trade } from '@quantterminal/quant-wasm/strategy';
import type { NormalizedBar } from '@quantterminal/sdk';
import { ArrowDown, ArrowUp, Download } from 'lucide-react';
import { useMemo, useState } from 'react';

import { downloadFile } from '../data/download.ts';
import { cn } from '../ui/cn.ts';
import { formatNumber, formatPercent, formatTime } from '../ui/format.ts';
import { EXIT_WORDS, tradeRows, tradesCsv, type TradeRow } from './report.ts';

type ColumnId = 'number' | 'entry' | 'exit' | 'pnl' | 'return' | 'r' | 'best' | 'worst' | 'total';

interface Column {
  id: ColumnId;
  label: string;
  title?: string;
  value: (row: TradeRow) => number;
}

const COLUMNS: readonly Column[] = [
  { id: 'number', label: 'Trade', value: (r) => r.number },
  { id: 'entry', label: 'Entry', value: (r) => r.trade.entry_ts },
  { id: 'exit', label: 'Exit', value: (r) => r.trade.exit_ts },
  { id: 'pnl', label: 'Profit', value: (r) => r.trade.pnl },
  { id: 'return', label: 'Return', value: (r) => r.trade.return_on_equity },
  { id: 'r', label: 'R', value: (r) => r.trade.r_multiple ?? Number.NEGATIVE_INFINITY },
  { id: 'best', label: 'Run-up', title: 'The best the trade stood at while it was open', value: (r) => r.best },
  { id: 'worst', label: 'Drawdown', title: 'The worst the trade stood at while it was open', value: (r) => r.worst },
  { id: 'total', label: 'Total', title: 'Profit of this trade and all before it', value: (r) => r.total },
];

/** Rows put on the page at a time; a long run has thousands of trades. */
const PAGE = 200;

interface TradeListProps {
  trades: readonly Trade[];
  /** The bars the trades were made on. */
  bars: readonly NormalizedBar[];
  /** Start of the file name of the CSV. */
  name: string;
  /** Shows a trade on the chart. */
  onShow: (trade: Trade) => void;
}

/** Every trade of a run, newest first. A click on one shows it on the chart. */
export function TradeList({ trades, bars, name, onShow }: TradeListProps) {
  const [sort, setSort] = useState<{ by: ColumnId; down: boolean }>({ by: 'number', down: true });
  const [count, setCount] = useState(PAGE);
  const [shown, setShown] = useState<number | null>(null);
  const rows = useMemo(() => tradeRows(trades, bars), [trades, bars]);
  const sorted = useMemo(() => {
    const value = COLUMNS.find((c) => c.id === sort.by)?.value ?? ((r: TradeRow) => r.number);
    return [...rows].sort((a, b) => (sort.down ? value(b) - value(a) : value(a) - value(b)) || a.number - b.number);
  }, [rows, sort]);
  if (rows.length === 0) return <span className="text-ink-muted">The strategy made no trades on these bars.</span>;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2 text-ink-muted">
        <span className="mr-auto">Pick a trade to see it on the chart.</span>
        <button
          type="button"
          data-testid="tester-trades-csv"
          className="flex h-7 items-center gap-1.5 rounded-lg bg-panel-raised px-2.5 text-[13px] text-ink hover:bg-panel-hover"
          onClick={() => downloadFile(new TextEncoder().encode(tradesCsv(rows)), `${name}_trades.csv`, 'text/csv')}
        >
          <Download className="size-3.5" />
          CSV
        </button>
      </div>
      <div className="phone:-mx-3 phone:overflow-x-auto phone:px-3">
        <table className="w-full text-right phone:[&_:is(td,th)]:pr-4">
          <thead className="sticky top-0 bg-panel text-ink-muted phone:static">
            <tr>
              {COLUMNS.map((c, i) => (
                <th key={c.id} aria-sort={sort.by === c.id ? (sort.down ? 'descending' : 'ascending') : 'none'} className={cn('py-1 pr-2 font-normal', i === 0 && 'text-left')}>
                  <button
                    type="button"
                    data-testid={`tester-sort-${c.id}`}
                    title={c.title}
                    className="inline-flex items-center gap-1 hover:text-ink"
                    onClick={() => setSort((s) => (s.by === c.id ? { by: c.id, down: !s.down } : { by: c.id, down: true }))}
                  >
                    {c.label}
                    {sort.by === c.id && (sort.down ? <ArrowDown className="size-3" /> : <ArrowUp className="size-3" />)}
                  </button>
                </th>
              ))}
              <th className="py-1 font-normal">Closed by</th>
            </tr>
          </thead>
          <tbody>
            {sorted.slice(0, count).map(({ number, trade: t, best, worst, total }) => (
              <tr
                key={number}
                data-testid="tester-trade"
                data-number={number}
                className={cn('cursor-pointer hover:bg-panel-raised', shown === number && 'bg-panel-raised')}
                onClick={() => {
                  setShown(number);
                  onShow(t);
                }}
              >
                <td className="py-1 pr-2 text-left whitespace-nowrap">
                  <button type="button" className="tnum" aria-label={`Show trade ${number} on the chart`}>
                    {number} <span className={t.side === 'LONG' ? 'text-up' : 'text-down'}>{t.side === 'LONG' ? 'Long' : 'Short'}</span>
                  </button>
                </td>
                <td className="py-1 pr-2 whitespace-nowrap">
                  {formatNumber(t.entry_price)}
                  <span className="block text-[13px] text-ink-faint">{formatTime(t.entry_ts)}</span>
                </td>
                <td className="py-1 pr-2 whitespace-nowrap">
                  {formatNumber(t.exit_price)}
                  <span className="block text-[13px] text-ink-faint">{formatTime(t.exit_ts)}</span>
                </td>
                <td className={cn('py-1 pr-2', t.pnl >= 0 ? 'text-up' : 'text-down')}>{formatNumber(t.pnl)}</td>
                <td className={cn('py-1 pr-2', t.pnl >= 0 ? 'text-up' : 'text-down')}>{formatPercent(t.return_on_equity, 2, true)}</td>
                <td className="py-1 pr-2">{formatNumber(t.r_multiple)}</td>
                <td className="py-1 pr-2 text-ink-muted">{formatPercent(best, 2, true)}</td>
                <td className="py-1 pr-2 text-ink-muted">{formatPercent(worst)}</td>
                <td className="py-1 pr-2">{formatNumber(total)}</td>
                <td className="py-1 whitespace-nowrap text-ink-muted">{EXIT_WORDS[t.exit_reason]}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {sorted.length > count && (
        <button type="button" className="h-7 self-center rounded-lg bg-panel-raised px-3 text-[13px] hover:bg-panel-hover" onClick={() => setCount(count + PAGE)}>
          Show {Math.min(PAGE, sorted.length - count)} more of {formatNumber(sorted.length, 0)}
        </button>
      )}
    </div>
  );
}
