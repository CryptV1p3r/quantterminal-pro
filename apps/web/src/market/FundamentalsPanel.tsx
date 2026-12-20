import type { FundamentalRow, MarketStore } from '@quantterminal/sdk';
import { FileSpreadsheet } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';

import { cn } from '../ui/cn.ts';
import { EMPTY_ACTION, EmptyState } from '../ui/EmptyState.tsx';
import { formatCompact, formatNumber, formatPercent } from '../ui/format.ts';
import { statement, valuation, type Period, type StatementRow } from './fundamentals.ts';
import { MarketImport } from './MarketImport.tsx';

interface FundamentalsPanelProps {
  store: MarketStore | null;
  /** Ticker of the active pane (its symbol), preselected when it has fundamentals. */
  activeSymbol: string | null;
  /** Latest close of a ticker in the loaded bars, for valuation. */
  priceOf: (symbol: string) => number | null;
  version: number;
  onWritten: () => void;
}

const button = 'rounded border px-2 py-0.5';

function cell(row: StatementRow, v: number | null): string {
  if (row.kind === 'ratio') return formatPercent(v, 1);
  if (row.unit === 'USD/shares') return formatNumber(v, 2);
  return formatCompact(v);
}

/** Company fundamentals from SEC filings: statements by fiscal year or quarter, ratios and valuation. */
export function FundamentalsPanel({ store, activeSymbol, priceOf, version, onWritten }: FundamentalsPanelProps) {
  const [symbols, setSymbols] = useState<string[]>([]);
  const [chosen, setChosen] = useState<string | null>(null);
  const [rows, setRows] = useState<FundamentalRow[]>([]);
  const [period, setPeriod] = useState<Period>('FY');
  const [local, setLocal] = useState(0);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (store === null) return;
    let live = true;
    store
      .fundamentalSymbols()
      .then((s) => live && setSymbols(s))
      .catch((e: unknown) => live && setError(String(e)));
    return () => {
      live = false;
    };
  }, [store, version, local]);

  const symbol = chosen !== null && symbols.includes(chosen) ? chosen : activeSymbol !== null && symbols.includes(activeSymbol) ? activeSymbol : (symbols[0] ?? null);

  useEffect(() => {
    if (store === null || symbol === null) return;
    let live = true;
    store
      .fundamentals(symbol)
      .then((r) => live && setRows(r))
      .catch((e: unknown) => live && setError(String(e)));
    return () => {
      live = false;
    };
  }, [store, symbol, version, local]);

  const table = useMemo(() => statement(rows, period), [rows, period]);
  const price = symbol === null ? null : priceOf(symbol);
  const value = useMemo(() => valuation(rows, price), [rows, price]);

  return (
    <div data-testid="fundamentals-panel" className="flex h-full flex-col gap-2 overflow-y-auto p-3 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <select
          data-testid="fundamentals-symbol"
          className="rounded border border-panel-edge bg-panel px-2 py-0.5"
          value={symbol ?? ''}
          disabled={symbols.length === 0}
          onChange={(e) => setChosen(e.target.value)}
        >
          {symbols.length === 0 && <option value="">No companies</option>}
          {symbols.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
        <span className="flex" role="group" aria-label="Period">
          {(['FY', 'Q'] as const).map((p) => (
            <button
              key={p}
              type="button"
              data-testid={`fundamentals-period-${p}`}
              aria-pressed={period === p}
              className={`${button} ${period === p ? 'border-accent text-accent' : 'border-panel-edge text-ink-muted'}`}
              onClick={() => setPeriod(p)}
            >
              {p === 'FY' ? 'Annual' : 'Quarterly'}
            </button>
          ))}
        </span>
        {symbol !== null && (
          <span data-testid="fundamentals-valuation" className="flex flex-wrap gap-3 text-ink-muted">
            <span>
              Price <b className="text-ink">{formatNumber(price, 2)}</b>
            </span>
            <span>
              Market cap <b data-testid="fundamentals-market-cap" className="text-ink">{formatCompact(value.marketCap)}</b>
            </span>
            <span>
              EPS {value.epsBasis ?? ''} <b className="text-ink">{formatNumber(value.eps, 2)}</b>
            </span>
            <span>
              P/E <b data-testid="fundamentals-pe" className="text-ink">{formatNumber(value.priceToEarnings, 1)}</b>
            </span>
            <span>
              P/S <b className="text-ink">{formatNumber(value.priceToSales, 1)}</b>
            </span>
          </span>
        )}
        <span className="ml-auto">
          <MarketImport
            store={store}
            label="Import fundamentals"
            testId="fundamentals-import"
            onImported={() => {
              onWritten();
              setLocal((n) => n + 1);
            }}
          />
        </span>
      </div>
      {error !== null && <span className="text-down">{error}</span>}
      {symbol === null ? (
        <EmptyState
          icon={FileSpreadsheet}
          title="No company fundamentals loaded"
          testId="fundamentals-empty"
          cli="uv run quantterminal market LAKE fundamentals AAPL MSFT --export fundamentals.parquet"
          action={
            <label htmlFor="fundamentals-import" aria-disabled={store === null} className={cn(EMPTY_ACTION, store === null && 'pointer-events-none opacity-45')}>
              Import fundamentals
            </label>
          }
        >
          Import SEC filings data (Parquet or CSV) for statements, margins and valuation at the chart price.
        </EmptyState>
      ) : table.periods.length === 0 ? (
        <EmptyState icon={FileSpreadsheet} title={`No ${period === 'FY' ? 'annual' : 'quarterly'} figures for ${symbol}`} testId="fundamentals-empty">
          Switch to {period === 'FY' ? 'quarterly' : 'annual'} periods or import more filings.
        </EmptyState>
      ) : (
        <table data-testid="fundamentals-table" className="self-start border-collapse">
          <thead>
            <tr className="text-ink-muted">
              <th className="px-2 text-left font-normal">{symbol}</th>
              {table.periods.map((p) => (
                <th key={p.end} data-testid="fundamentals-period" className="px-2 text-right font-normal">
                  {period === 'FY' ? `FY${p.fiscalYear}` : p.end}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {table.rows.map((row) => (
              <tr key={row.metric} data-testid="fundamentals-row" data-metric={row.metric} className={row.kind === 'ratio' ? 'text-ink-muted' : ''}>
                <th className="px-2 py-0.5 text-left font-normal">{row.label}</th>
                {row.values.map((v, i) => (
                  <td key={i} data-value={v ?? ''} className="px-2 py-0.5 text-right tabular-nums">
                    {cell(row, v)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
