import type {
  StrategyBacktest,
  StrategySample,
  StrategySpec,
  ValidationConfigInput,
  ValidationReport,
} from '@quantterminal/quant-wasm/strategy';
import type { NormalizedBar } from '@quantterminal/sdk';
import { useEffect, useMemo, useRef, useState } from 'react';

import type { ChartMarker } from '../chart/ChartPane.tsx';
import { toBarArrays } from '../indicators/series.ts';
import { LineChart } from '../ui/charts.tsx';
import { formatNumber, formatPercent, formatTime } from '../ui/format.ts';
import { TesterClient } from './client.ts';
import { specToSource } from './codegen.ts';
import { Diagnostics } from './Diagnostics.tsx';
import type { Compiled, StrategyLanguage } from './protocol.ts';

/** The series the tester runs on. */
export interface TesterTarget {
  paneId: string;
  key: string;
  bars: readonly NormalizedBar[];
}

interface StrategyTesterProps {
  target: TesterTarget | null;
  /** Trade markers for the pane the last run used (`null` clears them). */
  onTrades: (paneId: string | null, markers: ChartMarker[]) => void;
}

const LANGUAGES: { id: StrategyLanguage; label: string }[] = [
  { id: 'json', label: 'JSON' },
  { id: 'typescript', label: 'TypeScript' },
  { id: 'python', label: 'Python' },
];

const DAY_MS = 86_400_000;
const input = 'w-20 rounded border border-panel-edge bg-panel px-2 py-0.5';
const button = 'rounded border border-panel-edge px-2 py-0.5 hover:bg-panel-edge disabled:opacity-40';

/** Bars per year of a series, as the OMS derives it (calendar time, so 24/7 and session markets both work). */
export function periodsPerYear(bars: readonly NormalizedBar[]): number {
  const first = bars[0];
  const last = bars[bars.length - 1];
  if (first === undefined || last === undefined || last.ts_open <= first.ts_open) return 252;
  return (bars.length - 1) / ((last.ts_open - first.ts_open) / (365.25 * DAY_MS));
}

function sourceFor(spec: StrategySpec, language: StrategyLanguage): string {
  return language === 'json' ? `${JSON.stringify(spec, null, 2)}\n` : specToSource(spec, language);
}

function tradeMarkers(result: StrategyBacktest | ValidationReport): ChartMarker[] {
  const markers: ChartMarker[] = [];
  for (const t of result.trades) {
    const long = t.side === 'LONG';
    markers.push({ time: t.entry_ts, position: long ? 'belowBar' : 'aboveBar', shape: long ? 'arrowUp' : 'arrowDown', color: long ? '#26a69a' : '#ef5350', text: long ? 'Long' : 'Short' });
    markers.push({ time: t.exit_ts, position: long ? 'aboveBar' : 'belowBar', shape: 'circle', color: t.pnl >= 0 ? '#81c784' : '#e57373', text: `${t.exit_reason.toLowerCase()} ${formatPercent(t.return_on_equity, 1, true)}` });
  }
  return markers;
}

/**
 * The Strategy Tester: a strategy as JSON, TypeScript or Python (all three compile to the same
 * specification and hash), backtested bar by bar or vectorized on the active chart's bars, the
 * six graduation checks with their figures, and submission to the OMS graduation lock.
 */
export function StrategyTester({ target, onTrades }: StrategyTesterProps) {
  const client = useMemo(() => new TesterClient(), []);
  useEffect(() => () => client.terminate(), [client]);

  const [samples, setSamples] = useState<StrategySample[]>([]);
  const [sampleId, setSampleId] = useState('ema_cross');
  const [language, setLanguage] = useState<StrategyLanguage>('json');
  const [sources, setSources] = useState<Record<StrategyLanguage, string>>({ json: '', typescript: '', python: '' });
  const [compiled, setCompiled] = useState<Compiled | null>(null);
  const [compileError, setCompileError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [mode, setMode] = useState<'bars' | 'vectorized'>('bars');
  const [feeBps, setFeeBps] = useState('5');
  const [spreadBps, setSpreadBps] = useState('2');
  const [slippageBps, setSlippageBps] = useState('1');
  const [maxTrials, setMaxTrials] = useState('100');
  const [backtest, setBacktest] = useState<StrategyBacktest | null>(null);
  const [report, setReport] = useState<ValidationReport | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  const [view, setView] = useState<'overview' | 'trades' | 'checks'>('overview');
  const [omsUrl, setOmsUrl] = useState('http://127.0.0.1:8710');
  const [omsToken, setOmsToken] = useState('');
  const [graduation, setGraduation] = useState<string | null>(null);
  const compileSeq = useRef(0);

  useEffect(() => {
    client.request('samples', {}).then(setSamples, (e: unknown) => setCompileError(String(e)));
  }, [client]);

  // Choosing a sample writes it in all three languages.
  useEffect(() => {
    const sample = samples.find((s) => s.id === sampleId);
    if (sample === undefined) return;
    setSources({ json: sourceFor(sample.spec, 'json'), typescript: sourceFor(sample.spec, 'typescript'), python: sourceFor(sample.spec, 'python') });
  }, [samples, sampleId]);

  // Compile the visible source as it changes (debounced).
  const source = sources[language];
  useEffect(() => {
    if (source === '') return undefined;
    const seq = ++compileSeq.current;
    const timer = setTimeout(
      () => {
        setBusy(language === 'python' ? 'Compiling Python…' : null);
        client.request('compile', { language, source }).then(
          (result) => {
            if (seq !== compileSeq.current) return;
            setCompiled(result);
            setCompileError(null);
            setBusy(null);
          },
          (error: unknown) => {
            if (seq !== compileSeq.current) return;
            setCompiled(null);
            setCompileError(error instanceof Error ? error.message : String(error));
            setBusy(null);
          },
        );
      },
      language === 'python' ? 500 : 250,
    );
    return () => clearTimeout(timer);
  }, [client, language, source]);

  const bars = target?.bars ?? [];
  const ppy = useMemo(() => periodsPerYear(bars), [bars]);
  const costs = { fee_rate: Number(feeBps) / 10_000, spread_bps: Number(spreadBps), slippage_bps: Number(slippageBps) };

  async function run(kind: 'backtest' | 'validate') {
    if (compiled === null || target === null || bars.length < 2) return;
    setRunError(null);
    setGraduation(null);
    setBusy(kind === 'backtest' ? 'Backtesting…' : 'Running the six checks…');
    try {
      const columns = toBarArrays(bars);
      const backtestConfig = { initial_equity: 100_000, periods_per_year: ppy, costs };
      if (kind === 'backtest') {
        const result = await client.request('backtest', { spec: compiled.spec, bars: columns, config: backtestConfig, mode });
        setBacktest(result);
        setView('overview');
        onTrades(target.paneId, tradeMarkers(result));
      } else {
        const config: ValidationConfigInput = { backtest: backtestConfig, max_trials: Number(maxTrials) };
        const result = await client.request('validate', { spec: compiled.spec, bars: columns, config });
        setReport(result);
        setView('checks');
        onTrades(target.paneId, tradeMarkers(result));
      }
    } catch (error) {
      setRunError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  }

  async function graduate() {
    if (compiled === null || target === null) return;
    const first = bars[0];
    if (first === undefined) return;
    setGraduation('Submitting to the OMS…');
    try {
      const response = await fetch(`${omsUrl.replace(/\/+$/, '')}/v1/strategies/graduations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(omsToken === '' ? {} : { Authorization: `Bearer ${omsToken}` }) },
        body: JSON.stringify({
          spec: compiled.spec,
          bars: {
            ts_open: bars.map((b) => b.ts_open),
            open: bars.map((b) => b.open),
            high: bars.map((b) => b.high),
            low: bars.map((b) => b.low),
            close: bars.map((b) => b.close),
            volume: bars.map((b) => b.volume),
          },
          symbol: first.symbol,
          venue: first.venue,
          timeframe: first.timeframe,
        }),
      });
      const body = (await response.json()) as { status?: string; failed?: string[]; expires_at?: string; detail?: unknown };
      if (!response.ok) throw new Error(`OMS answered ${response.status}: ${JSON.stringify(body.detail ?? body)}`);
      setGraduation(
        body.status === 'PASSED'
          ? `OMS recorded PASSED: live orders for this strategy are unlocked until ${body.expires_at ?? 'revoked'}.`
          : `OMS recorded ${body.status ?? 'FAILED'} (${(body.failed ?? []).join(', ')}): live orders stay locked.`,
      );
    } catch (error) {
      setGraduation(`Graduation failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const metrics = backtest?.metrics;
  return (
    <div data-testid="tester-panel" className="grid h-full grid-cols-[minmax(22rem,2fr)_3fr] gap-3 p-3 text-xs">
      <div className="flex min-h-0 flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <select data-testid="tester-sample" aria-label="Sample strategy" className="rounded border border-panel-edge bg-panel px-2 py-0.5" value={sampleId} onChange={(e) => setSampleId(e.target.value)}>
            {samples.map((s) => (
              <option key={s.id} value={s.id}>
                {s.spec.name}
              </option>
            ))}
          </select>
          <span className="flex" role="tablist" aria-label="Language">
            {LANGUAGES.map((l) => (
              <button
                key={l.id}
                type="button"
                role="tab"
                data-testid={`tester-lang-${l.id}`}
                aria-selected={language === l.id}
                className={`border border-panel-edge px-2 py-0.5 first:rounded-l last:rounded-r ${language === l.id ? 'bg-accent/15 text-accent' : 'text-ink-muted'}`}
                onClick={() => setLanguage(l.id)}
              >
                {l.label}
              </button>
            ))}
          </span>
          <span data-testid="tester-hash" className="truncate font-mono text-ink-muted" title={compiled?.info.strategy_hash}>
            {compiled === null ? '' : `hash ${compiled.info.strategy_hash.slice(0, 16)}… · ${compiled.info.grid_size} grid points`}
          </span>
        </div>
        <textarea
          data-testid="tester-editor"
          aria-label="Strategy source"
          spellCheck={false}
          className="min-h-40 flex-1 resize-none rounded border border-panel-edge bg-panel p-2 font-mono text-[11px] leading-snug outline-none focus:border-accent"
          value={source}
          onChange={(e) => setSources({ ...sources, [language]: e.target.value })}
          onKeyDown={(e) => e.stopPropagation()}
        />
        {compileError !== null && (
          <pre data-testid="tester-compile-error" className="whitespace-pre-wrap text-down">
            {compileError}
          </pre>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <select data-testid="tester-mode" aria-label="Backtest runner" className="w-28 rounded border border-panel-edge bg-panel px-2 py-0.5" value={mode} onChange={(e) => setMode(e.target.value as 'bars' | 'vectorized')}>
            <option value="bars">Event-driven</option>
            <option value="vectorized">Vectorized</option>
          </select>
          <label className="flex items-center gap-1">
            Fee bps <input className={input} value={feeBps} onChange={(e) => setFeeBps(e.target.value)} />
          </label>
          <label className="flex items-center gap-1">
            Spread bps <input className={input} value={spreadBps} onChange={(e) => setSpreadBps(e.target.value)} />
          </label>
          <label className="flex items-center gap-1">
            Slippage bps <input className={input} value={slippageBps} onChange={(e) => setSlippageBps(e.target.value)} />
          </label>
          <label className="flex items-center gap-1">
            Max trials <input data-testid="tester-trials" className={input} value={maxTrials} onChange={(e) => setMaxTrials(e.target.value)} />
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" data-testid="tester-run" className={button} disabled={compiled === null || busy !== null || bars.length < 2} onClick={() => run('backtest')}>
            Run backtest
          </button>
          <button type="button" data-testid="tester-validate" className={button} disabled={compiled === null || busy !== null || bars.length < 2} onClick={() => run('validate')}>
            Run 6 quant checks
          </button>
          <span className="text-ink-muted">
            {target === null ? 'No chart data' : `${target.key} · ${bars.length} bars · ${formatNumber(ppy, 0)} bars/year`}
          </span>
          {busy !== null && (
            <span data-testid="tester-busy" className="text-accent">
              {busy}
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2 border-t border-panel-edge pt-2">
          <span className="text-ink-muted">Graduate to live</span>
          <input data-testid="tester-oms-url" aria-label="OMS address" className="w-48 rounded border border-panel-edge bg-panel px-2 py-0.5" value={omsUrl} onChange={(e) => setOmsUrl(e.target.value)} />
          <input
            aria-label="OMS bearer token"
            type="password"
            autoComplete="off"
            placeholder="token (kept in memory only)"
            className="w-48 rounded border border-panel-edge bg-panel px-2 py-0.5"
            value={omsToken}
            onChange={(e) => setOmsToken(e.target.value)}
          />
          <button type="button" data-testid="tester-graduate" className={button} disabled={compiled === null || bars.length < 2} onClick={graduate}>
            Submit to OMS lock
          </button>
          {graduation !== null && <span data-testid="tester-graduation">{graduation}</span>}
        </div>
      </div>
      <div className="flex min-h-0 flex-col gap-2 overflow-auto">
        <div className="flex gap-1" role="tablist">
          {(['overview', 'trades', 'checks'] as const).map((v) => (
            <button
              key={v}
              type="button"
              role="tab"
              data-testid={`tester-view-${v}`}
              aria-selected={view === v}
              className={`rounded border px-2 py-0.5 ${view === v ? 'border-accent text-accent' : 'border-panel-edge text-ink-muted'}`}
              onClick={() => setView(v)}
            >
              {v === 'overview' ? 'Overview' : v === 'trades' ? 'Trades' : '6-check diagnostics'}
            </button>
          ))}
        </div>
        {runError !== null && (
          <span data-testid="tester-error" className="text-down">
            {runError}
          </span>
        )}
        {view === 'overview' &&
          (backtest === null || metrics === undefined ? (
            <span className="text-ink-muted">Run a backtest to see its equity curve and statistics.</span>
          ) : (
            <div data-testid="tester-overview" className="flex flex-col gap-2">
              <div className="grid grid-cols-4 gap-x-4 gap-y-1 tabular-nums">
                <span>
                  Return <b data-testid="tester-return">{formatPercent(metrics.total_return)}</b>
                </span>
                <span>CAGR {formatPercent(metrics.cagr)}</span>
                <span>
                  Sharpe <b data-testid="tester-sharpe">{formatNumber(metrics.sharpe)}</b>
                </span>
                <span>Sortino {formatNumber(metrics.sortino)}</span>
                <span>Max DD {formatPercent(metrics.max_drawdown)}</span>
                <span>Calmar {formatNumber(metrics.calmar)}</span>
                <span>
                  Trades <b data-testid="tester-trades">{metrics.trade_count}</b>
                </span>
                <span>Win rate {formatPercent(metrics.win_rate, 1)}</span>
                <span>Profit factor {formatNumber(metrics.profit_factor)}</span>
                <span>Avg R {formatNumber(metrics.avg_r_multiple)}</span>
                <span>Exposure {formatPercent(metrics.exposure, 1)}</span>
                <span>Fees {formatNumber(metrics.fees)}</span>
              </div>
              <LineChart testId="tester-backtest-equity" values={backtest.equity} baseline={backtest.equity[0] ?? 0} height={110} />
              <span className="text-ink-muted">
                {backtest.mode === 'bars' ? 'Event-driven' : 'Vectorized'} run · hash {backtest.strategy_hash.slice(0, 12)}…
              </span>
            </div>
          ))}
        {view === 'trades' && (
          <table className="w-full text-left tabular-nums">
            <thead className="text-ink-muted">
              <tr>
                <th>Side</th>
                <th>Entry</th>
                <th>Exit</th>
                <th>Entry price</th>
                <th>Exit price</th>
                <th>P&L</th>
                <th>R</th>
                <th>Reason</th>
              </tr>
            </thead>
            <tbody>
              {(backtest ?? report)?.trades.map((t) => (
                <tr key={`${t.entry_index}-${t.exit_index}`} data-testid="tester-trade">
                  <td className={t.side === 'LONG' ? 'text-up' : 'text-down'}>{t.side}</td>
                  <td>{formatTime(t.entry_ts)}</td>
                  <td>{formatTime(t.exit_ts)}</td>
                  <td>{formatNumber(t.entry_price)}</td>
                  <td>{formatNumber(t.exit_price)}</td>
                  <td className={t.pnl >= 0 ? 'text-up' : 'text-down'}>{formatNumber(t.pnl)}</td>
                  <td>{formatNumber(t.r_multiple)}</td>
                  <td>{t.exit_reason}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {view === 'checks' &&
          (report === null ? <span className="text-ink-muted">Run the six checks to see whether this strategy may trade live.</span> : <Diagnostics report={report} />)}
      </div>
    </div>
  );
}
