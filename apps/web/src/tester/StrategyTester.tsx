import type {
  StrategyBacktest,
  StrategySample,
  StrategySpec,
  ValidationConfigInput,
  ValidationReport,
} from '@quantterminal/quant-wasm/strategy';
import type { NormalizedBar } from '@quantterminal/sdk';
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';

import type { ChartMarker } from '../chart/ChartPane.tsx';
import { toBarArrays } from '../indicators/series.ts';
import { useOms } from '../oms/session.tsx';
import { cn } from '../ui/cn.ts';
import { ConnectOms, useOmsReady } from '../ui/ConnectOms.tsx';
import { formatNumber, formatPercent } from '../ui/format.ts';
import { onPhone } from '../ui/phone.ts';
import { TesterClient } from './client.ts';
import { specToSource } from './codegen.ts';
import { Diagnostics } from './Diagnostics.tsx';
import type { Compiled, StrategyLanguage } from './protocol.ts';
import { Report } from './Report.tsx';
import { EXIT_WORDS } from './report.ts';
import { SliderRow, tune, type Tuning } from './tuning.tsx';
import { TradeList } from './TradeList.tsx';
import { PALETTE } from '../ui/palette.ts';

/** Colours, line numbers and keyboard help for code are only fetched where they are used: on a phone, where a plain text field is hard to edit in. */
const CodeEditor = lazy(() => import('../mobile/CodeEditor.tsx').then((m) => ({ default: m.CodeEditor })));

/** The series the tester runs on. */
export interface TesterTarget {
  paneId: string;
  key: string;
  bars: readonly NormalizedBar[];
}

interface StrategyTesterProps {
  target: TesterTarget | null;
  /** Trade markers for the pane and the series the last run used (`null` clears them). */
  onTrades: (paneId: string | null, markers: ChartMarker[], key?: string) => void;
  /** Brings a span of time into view on a pane that still shows the series `key`. */
  onShow: (paneId: string, key: string, from: number, to: number) => void;
}

/** What a run was made on, kept with its result: the chart may show other bars by the time it is read. */
interface Ran {
  target: TesterTarget;
  initial: number;
}

const LANGUAGES: { id: StrategyLanguage; label: string }[] = [
  { id: 'json', label: 'JSON' },
  { id: 'typescript', label: 'TypeScript' },
  { id: 'python', label: 'Python' },
];

const DAY_MS = 86_400_000;
const input = 'w-20 rounded-md bg-panel-raised px-2 py-0.5';
/** A labelled figure: beside its name in a dock, over the whole width of its column on a phone. */
const COST = 'flex items-center gap-1 phone:flex-col phone:items-stretch phone:text-ink-muted [&>input]:phone:w-full';
const PRIMARY = 'rounded-md bg-ink px-2.5 py-0.5 font-medium text-canvas hover:bg-accent-strong disabled:opacity-40';
const button = 'rounded-md bg-panel-raised px-2 py-0.5 hover:bg-panel-hover disabled:opacity-40';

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
    markers.push({ time: t.entry_ts, position: long ? 'belowBar' : 'aboveBar', shape: long ? 'arrowUp' : 'arrowDown', color: long ? PALETTE.up : PALETTE.down, text: long ? 'Long' : 'Short' });
    markers.push({ time: t.exit_ts, position: long ? 'aboveBar' : 'belowBar', shape: 'circle', color: t.pnl >= 0 ? PALETTE.up : PALETTE.down, text: `${t.exit_reason === 'SIGNAL' ? '' : `${EXIT_WORDS[t.exit_reason]} `}${formatPercent(t.return_on_equity, 1, true)}` });
  }
  return markers;
}

/**
 * The Strategy Tester: a strategy as JSON, TypeScript or Python (all three compile to the same
 * specification and hash), backtested bar by bar or vectorized on the active chart's bars, the
 * six graduation checks with their figures, and submission to the OMS graduation lock.
 */
export function StrategyTester({ target, onTrades, onShow }: StrategyTesterProps) {
  const client = useMemo(() => new TesterClient(), []);
  useEffect(() => () => client.terminate(), [client]);

  const [samples, setSamples] = useState<StrategySample[]>([]);
  const [sampleId, setSampleId] = useState('ema_cross');
  const [language, setLanguage] = useState<StrategyLanguage>('json');
  const [sources, setSources] = useState<Record<StrategyLanguage, string>>({ json: '', typescript: '', python: '' });
  const [compiled, setCompiled] = useState<Compiled | null>(null);
  /** Parameters moved away from what the source says, by name. */
  const [tuning, setTuning] = useState<Tuning>({});
  /** Hash of the strategy with those parameters. */
  const [hash, setHash] = useState<string | null>(null);
  const [compileError, setCompileError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [mode, setMode] = useState<'bars' | 'vectorized'>('bars');
  const [feeBps, setFeeBps] = useState('5');
  const [spreadBps, setSpreadBps] = useState('2');
  const [slippageBps, setSlippageBps] = useState('1');
  const [maxTrials, setMaxTrials] = useState('100');
  const [capital, setCapital] = useState('100000');
  const [backtest, setBacktest] = useState<(Ran & { result: StrategyBacktest }) | null>(null);
  const [report, setReport] = useState<(Ran & { result: ValidationReport }) | null>(null);
  /** The trades listed are those of the newest run, whichever kind it was. */
  const [latest, setLatest] = useState<(Ran & { result: StrategyBacktest | ValidationReport }) | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  const [view, setView] = useState<'overview' | 'trades' | 'checks'>('overview');
  const oms = useOms().session.connection;
  const omsReady = useOmsReady();
  const [graduation, setGraduation] = useState<string | null>(null);
  const compileSeq = useRef(0);
  const results = useRef<HTMLDivElement>(null);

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
            setTuning({});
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

  const spec = useMemo(() => (compiled === null ? null : tune(compiled.spec, tuning)), [compiled, tuning]);
  useEffect(() => {
    if (compiled === null || spec === null) return setHash(null);
    if (spec === compiled.spec) return setHash(compiled.info.strategy_hash);
    let wanted = true;
    client.request('compile', { language: 'json', source: JSON.stringify(spec) }).then(
      (tuned) => wanted && setHash(tuned.info.strategy_hash),
      (error: unknown) => wanted && setCompileError(error instanceof Error ? error.message : String(error)),
    );
    return () => {
      wanted = false;
    };
  }, [client, compiled, spec]);

  const bars = target?.bars ?? [];
  const ppy = useMemo(() => periodsPerYear(bars), [bars]);
  const initial = Number(capital);
  const canRun = spec !== null && busy === null && bars.length >= 2 && Number.isFinite(initial) && initial > 0;
  const costs = { fee_rate: Number(feeBps) / 10_000, spread_bps: Number(spreadBps), slippage_bps: Number(slippageBps) };

  async function run(kind: 'backtest' | 'validate') {
    if (spec === null || target === null || !canRun) return;
    setRunError(null);
    setGraduation(null);
    setBusy(kind === 'backtest' ? 'Backtesting…' : 'Running the six checks…');
    try {
      const columns = toBarArrays(bars);
      const backtestConfig = { initial_equity: initial, periods_per_year: ppy, costs };
      if (kind === 'backtest') {
        const result = await client.request('backtest', { spec, bars: columns, config: backtestConfig, mode });
        setBacktest({ target, initial, result });
        setLatest({ target, initial, result });
        setView('overview');
        onTrades(target.paneId, tradeMarkers(result), target.key);
      } else {
        const config: ValidationConfigInput = { backtest: backtestConfig, max_trials: Number(maxTrials) };
        const result = await client.request('validate', { spec, bars: columns, config });
        setReport({ target, initial, result });
        setLatest({ target, initial, result });
        setView('checks');
        onTrades(target.paneId, tradeMarkers(result), target.key);
      }
    } catch (error) {
      setRunError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
    // One under the other, the report starts below the screen.
    if (onPhone()) requestAnimationFrame(() => results.current?.scrollIntoView({ behavior: 'smooth' }));
  }

  async function graduate() {
    if (spec === null || target === null) return;
    const first = bars[0];
    if (first === undefined) return;
    setGraduation('Submitting to the OMS…');
    try {
      const response = await fetch(`${oms.url.replace(/\/+$/, '')}/v1/strategies/graduations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${oms.token}` },
        body: JSON.stringify({
          spec,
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

  return (
    <div data-testid="tester-panel" className="grid h-full grid-cols-[minmax(22rem,2fr)_3fr] gap-3 p-3 text-[13px] phone:h-auto phone:grid-cols-1 phone:gap-5 phone:text-[14px]">
      <div className="flex min-h-0 flex-col gap-2 phone:gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <select data-testid="tester-sample" aria-label="Sample strategy" className="rounded-md bg-panel-raised px-2 py-0.5 phone:w-full" value={sampleId} onChange={(e) => setSampleId(e.target.value)}>
            {samples.map((s) => (
              <option key={s.id} value={s.id}>
                {s.spec.name}
              </option>
            ))}
          </select>
          <span className="flex phone:w-full" role="tablist" aria-label="Language">
            {LANGUAGES.map((l) => (
              <button
                key={l.id}
                type="button"
                role="tab"
                data-testid={`tester-lang-${l.id}`}
                aria-selected={language === l.id}
                className={`px-2 py-0.5 first:rounded-l-md last:rounded-r-md phone:flex-1 ${language === l.id ? 'bg-edge-strong text-ink' : 'bg-panel-raised text-ink-muted hover:text-ink'}`}
                onClick={() => setLanguage(l.id)}
              >
                {l.label}
              </button>
            ))}
          </span>
          <span data-testid="tester-hash" className="truncate font-mono text-ink-muted" title={hash ?? undefined}>
            {compiled === null || hash === null ? '' : `hash ${hash.slice(0, 16)}… · ${compiled.info.grid_size} grid points`}
          </span>
        </div>
        {onPhone() ? (
          <div className="h-64 shrink-0">
            <Suspense fallback={<div className="h-full rounded-md bg-panel-raised" />}>
              <CodeEditor value={source} language={language} onChange={(text) => setSources((all) => ({ ...all, [language]: text }))} testId="tester-editor" />
            </Suspense>
          </div>
        ) : (
          <textarea
            data-testid="tester-editor"
            aria-label="Strategy source"
            spellCheck={false}
            className="min-h-40 flex-1 resize-none rounded-md bg-panel-raised p-2 font-mono text-[13px] leading-snug"
            value={source}
            onChange={(e) => setSources({ ...sources, [language]: e.target.value })}
            onKeyDown={(e) => e.stopPropagation()}
          />
        )}
        {compileError !== null && (
          <pre data-testid="tester-compile-error" className="whitespace-pre-wrap text-down">
            {compileError}
          </pre>
        )}
        {compiled !== null && Object.keys(compiled.spec.params ?? {}).length > 0 && (
          <div data-testid="tester-params" className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-x-5 gap-y-0.5">
            {Object.entries(compiled.spec.params ?? {}).map(([name, def]) => (
              <SliderRow key={name} name={name} def={def} value={tuning[name] ?? def.default} onChange={(value) => setTuning((t) => ({ ...t, [name]: value }))} />
            ))}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2 phone:grid phone:grid-cols-2 phone:gap-x-3">
          <label className={COST}>
            Starting capital <input data-testid="tester-capital" inputMode="decimal" aria-invalid={!(initial > 0)} className={cn(input, 'w-24')} value={capital} onChange={(e) => setCapital(e.target.value)} />
          </label>
          <select data-testid="tester-mode" aria-label="Backtest runner" className="rounded-md bg-panel-raised px-2 py-0.5 phone:self-end" value={mode} onChange={(e) => setMode(e.target.value as 'bars' | 'vectorized')}>
            <option value="bars">Event-driven</option>
            <option value="vectorized">Vectorized</option>
          </select>
          <label className={COST}>
            Fee bps <input className={input} value={feeBps} onChange={(e) => setFeeBps(e.target.value)} />
          </label>
          <label className={COST}>
            Spread bps <input className={input} value={spreadBps} onChange={(e) => setSpreadBps(e.target.value)} />
          </label>
          <label className={COST}>
            Slippage bps <input className={input} value={slippageBps} onChange={(e) => setSlippageBps(e.target.value)} />
          </label>
          <label className={COST}>
            Max trials <input data-testid="tester-trials" className={input} value={maxTrials} onChange={(e) => setMaxTrials(e.target.value)} />
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" data-testid="tester-run" className={cn(PRIMARY, 'phone:flex-1')} disabled={!canRun} onClick={() => run('backtest')}>
            Run backtest
          </button>
          <button type="button" data-testid="tester-validate" className={cn(button, 'phone:flex-1')} disabled={!canRun} onClick={() => run('validate')}>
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
          {omsReady ? (
            <button type="button" data-testid="tester-graduate" className={button} disabled={spec === null || bars.length < 2} onClick={graduate}>
              Submit to OMS lock
            </button>
          ) : (
            <ConnectOms panel="tester" className="py-1.5">
              Sign in to the OMS to submit this strategy to the graduation lock.
            </ConnectOms>
          )}
          {graduation !== null && <span data-testid="tester-graduation">{graduation}</span>}
        </div>
      </div>
      <div ref={results} className="@container flex min-h-0 flex-col gap-3 overflow-auto pr-1 text-[13px] phone:overflow-visible phone:pr-0">
        <div className="flex gap-1" role="tablist">
          {(['overview', 'trades', 'checks'] as const).map((v) => (
            <button
              key={v}
              type="button"
              role="tab"
              data-testid={`tester-view-${v}`}
              aria-selected={view === v}
              className={`rounded-md px-2 py-0.5 ${view === v ? 'bg-edge-strong text-ink' : 'bg-panel-raised text-ink-muted hover:text-ink'}`}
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
          (backtest === null ? (
            <span className="text-ink-muted">Run a backtest to see its report.</span>
          ) : (
            <Report result={backtest.result} bars={backtest.target.bars} initial={backtest.initial} />
          ))}
        {view === 'trades' &&
          (latest === null ? (
            <span className="text-ink-muted">Run a backtest to see its trades.</span>
          ) : (
            <TradeList
              trades={latest.result.trades}
              bars={latest.target.bars}
              name={latest.target.key.replace(/[^A-Za-z0-9._-]+/g, '_')}
              onShow={(t) => onShow(latest.target.paneId, latest.target.key, t.entry_ts, t.exit_ts)}
            />
          ))}
        {view === 'checks' &&
          (report === null ? <span className="text-ink-muted">Run the six checks to see whether this strategy may trade live.</span> : <Diagnostics report={report.result} />)}
      </div>
    </div>
  );
}
