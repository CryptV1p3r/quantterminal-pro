import { AGENT_STEPS, TextSpanError, type ChartContext, type Heatmap } from '@quantterminal/quant-wasm';
import type { DataLake } from '@quantterminal/sdk';
import { useEffect, useRef, useState } from 'react';

import type { ChartMarker } from '../chart/ChartPane.tsx';
import { Diagnostics } from '../tester/Diagnostics.tsx';
import { CurveChart } from '../ui/CurveChart.tsx';
import { ErrorBoundary } from '../ui/ErrorBoundary.tsx';
import { formatNumber, formatPercent, formatTime } from '../ui/format.ts';
import { certificateKey, type SigningKey } from './keys.ts';
import { importRun, runInBrowser, type RunFile, type RunView } from './pipeline.ts';
import { alpha, PALETTE } from '../ui/palette.ts';

export const EXAMPLE_REQUEST =
  'fetch BTC 1h data -> find bullish engulfing -> build a strategy with $1,000 capital -> backtest';

const STEP_TITLES: Record<(typeof AGENT_STEPS)[number], string> = {
  extract_chart_context: 'Data',
  detect_pattern: 'Pattern',
  compile_strategy: 'Strategy',
  run_backtest: 'Backtest',
  run_6_quant_checks: 'Six checks',
  emit_artifacts: 'Artifacts',
};

const button = 'rounded-md bg-panel-raised px-2 py-1 hover:bg-panel-hover disabled:opacity-40';
const card = 'flex min-w-0 flex-col gap-1.5 rounded-md bg-panel-raised p-2';

interface AgentPanelProps {
  lake: DataLake | null;
  coreReady: boolean;
  /** What the active chart shows; fills what the request leaves out. */
  context: ChartContext;
  /** The active pane, for trade markers. */
  paneId: string | null;
  /** The active pane's series key (`SYMBOL@venue tf`). */
  paneKey: string | null;
  onTrades: (paneId: string | null, markers: ChartMarker[]) => void;
}

interface Failure {
  message: string;
  span: [number, number] | null;
}

function download(file: RunFile): void {
  const url = URL.createObjectURL(new Blob([file.bytes as Uint8Array<ArrayBuffer>], { type: file.type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function Spanned({ text, span }: { text: string; span: [number, number] }) {
  const chars = Array.from(text);
  return (
    <span className="font-mono">
      {chars.slice(0, span[0]).join('')}
      <mark data-testid="agent-error-span" className="rounded bg-down/30 text-ink">
        {chars.slice(span[0], span[1]).join('') || ' '}
      </mark>
      {chars.slice(span[1]).join('')}
    </span>
  );
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: 'up' | 'down' }) {
  return (
    <div className="flex flex-col rounded bg-panel-raised px-2 py-1">
      <span className="text-[12px] text-ink-muted">{label}</span>
      <span className={`tabular-nums ${tone === 'up' ? 'text-up' : tone === 'down' ? 'text-down' : ''}`}>{value}</span>
    </div>
  );
}

/** Sharpe per cell on a diverging scale around zero. */
function cellColor(value: number | null, scale: number): string {
  if (value === null || !Number.isFinite(value)) return PALETTE.raised;
  const t = Math.max(-1, Math.min(1, value / (scale || 1)));
  return t >= 0 ? alpha(PALETTE.up, 0.15 + 0.75 * t) : alpha(PALETTE.down, 0.15 + 0.75 * -t);
}

function SensitivityHeatmap({ heatmap }: { heatmap: Heatmap }) {
  const scale = Math.max(...heatmap.sharpe.flat().map((v) => Math.abs(v ?? 0)), 1e-9);
  return (
    <div data-testid="agent-heatmap" className="overflow-auto">
      <table className="border-separate border-spacing-0.5 text-[13px] tabular-nums">
        <thead>
          <tr>
            <th className="px-1 text-left font-normal text-ink-muted">
              {heatmap.y_param} ↓ / {heatmap.x_param} →
            </th>
            {heatmap.x_values.map((x, j) => (
              <th key={j} className="px-1 font-normal text-ink-muted">
                {formatNumber(x, 2)}
                <div className="text-[11px]">{formatPercent(heatmap.x_moves[j] ?? 0, 0, true)}</div>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {heatmap.y_values.map((y, i) => (
            <tr key={i}>
              <th className="px-1 text-right font-normal text-ink-muted">
                {formatNumber(y, 2)} <span className="text-[11px]">{formatPercent(heatmap.y_moves[i] ?? 0, 0, true)}</span>
              </th>
              {heatmap.x_values.map((_, j) => {
                const v = heatmap.sharpe[i]?.[j] ?? null;
                const base = (heatmap.y_moves[i] ?? 1) === 0 && (heatmap.x_moves[j] ?? 1) === 0;
                return (
                  <td
                    key={j}
                    data-testid="agent-heatmap-cell"
                    title={`Sharpe ${formatNumber(v, 3)}, drop ${formatPercent(heatmap.drop[i]?.[j] ?? null, 1)}`}
                    className={`min-w-12 px-1 py-0.5 text-center ${base ? 'outline outline-1 outline-ink' : ''}`}
                    style={{ background: cellColor(v, scale) }}
                  >
                    {formatNumber(v, 2)}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      <div className="mt-1 text-ink-muted">
        Base Sharpe {formatNumber(heatmap.base_sharpe, 3)}, largest drop {formatPercent(heatmap.max_drop, 1)} (cliff above 40%).
      </div>
    </div>
  );
}

/** Beside what comes from files of an imported run that no certificate covers: anyone may have changed them on the way. */
function Uncovered({ run }: { run: RunView }) {
  if (run.origin === 'browser') return null;
  return (
    <span data-testid="agent-uncovered" className="rounded bg-panel-hover px-1.5 text-[12px] font-normal text-ink-muted" title="This part comes from files that the certificate does not cover">
      not signed
    </span>
  );
}

function Certificate({ run }: { run: RunView }) {
  const v = run.verification;
  if (run.certificate === null) {
    return <span className="text-ink-muted">This run has a backtest, without checks or a certificate.</span>;
  }
  const payload = v?.ok === true ? v.result.payload : null;
  const own = run.signer === 'own';
  return (
    <div data-testid="agent-certificate" data-verified={v?.ok === true} data-signer={run.signer ?? ''} data-passed={payload?.passed ?? ''} className="flex flex-col gap-1">
      {v?.ok === true ? (
        <span className={`font-semibold ${own ? 'text-up' : ''}`}>
          {own ? '✓ Signed by this browser' : 'Signed by a key this browser does not know'}: {v.result.checks.join(', ')} hold.
        </span>
      ) : (
        <span className="font-semibold text-down">✗ {v?.error ?? 'not verified'}</span>
      )}
      {run.signer === 'other' && (
        <span data-testid="agent-unknown-signer" className="text-ink-muted">
          The figures are those the signer wrote. Nobody has computed them again here: <span className="font-mono">quantterminal verify --reproduce</span> does.
        </span>
      )}
      <div className="grid grid-cols-[auto_1fr] gap-x-2 text-[13px]">
        <span className="text-ink-muted">Signer</span>
        <span className="font-mono">{run.certificate.key_id}</span>
        <span className="text-ink-muted">Strategy hash</span>
        <span className="truncate font-mono" title={run.strategy.strategy_hash}>
          {run.strategy.strategy_hash.slice(0, 16)}…
        </span>
        <span className="text-ink-muted">Snapshot SHA-256</span>
        <span className="truncate font-mono" title={run.data.snapshot_sha256}>
          {run.data.snapshot_sha256.slice(0, 16)}…
        </span>
        {payload !== null && (
          <>
            <span className="text-ink-muted">Issued</span>
            <span>{formatTime(payload.issued_at)} UTC</span>
            <span className="text-ink-muted">Verdict</span>
            <span className={!payload.passed ? 'text-down' : own ? 'text-up' : ''}>
              {payload.passed ? 'all six checks passed' : `failed: ${payload.failed.join(', ')}`}
              {own ? '' : ', says the signer'}
            </span>
          </>
        )}
      </div>
    </div>
  );
}

/**
 * Agentic chart-to-backtest: an English request becomes the six pipeline steps on the browser
 * lake (data snapshot, candlestick pattern study, compiled strategy, backtest, the six quant
 * checks, artifacts), each with what it produced: the Parquet snapshot, the typed Python script,
 * equity and drawdown curves, the sensitivity heatmap and the signed certificate. Run
 * directories written by the Python SDK or the MCP server open here and are verified the same way.
 */
export function AgentPanel({ lake, coreReady, context, paneId, paneKey, onTrades }: AgentPanelProps) {
  const [request, setRequest] = useState(EXAMPLE_REQUEST);
  const [run, setRun] = useState<RunView | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [key, setKey] = useState<SigningKey | null>(null);
  const importRef = useRef<HTMLInputElement>(null);
  /** Counts the runs shown: each starts with nothing left of the one before. */
  const runs = useRef(0);

  useEffect(() => {
    let live = true;
    certificateKey()
      .then((k) => live && setKey(k))
      .catch((error: unknown) => live && setFailure({ message: `No signing key: ${String(error)}`, span: null }));
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    if (run === null || run.report === null) return;
    const key = `${run.data.symbol}@${run.data.venue} ${run.data.timeframe}`;
    if (paneId === null || paneKey !== key) return;
    const markers: ChartMarker[] = [];
    // Entries as arrows, exits as dots coloured by outcome; no labels, so dense runs stay legible.
    for (const t of run.report.trades) {
      const long = t.side === 'LONG';
      markers.push({ time: t.entry_ts, position: long ? 'belowBar' : 'aboveBar', shape: long ? 'arrowUp' : 'arrowDown', color: long ? PALETTE.up : PALETTE.down });
      markers.push({ time: t.exit_ts, position: long ? 'aboveBar' : 'belowBar', shape: 'circle', color: t.pnl >= 0 ? PALETTE.up : PALETTE.down });
    }
    onTrades(paneId, markers);
  }, [run, paneId, paneKey, onTrades]);

  const show = (next: RunView) => {
    runs.current += 1;
    setRun(next);
  };

  const go = async () => {
    if (lake === null) return;
    setFailure(null);
    setBusy('Running the six steps…');
    // Let the busy state paint before the core runs on this thread.
    await new Promise((resolve) => setTimeout(resolve, 0));
    try {
      show(await runInBrowser({ request, context, lake, keys: key?.keys ?? null }));
    } catch (error) {
      setFailure(
        error instanceof TextSpanError
          ? { message: error.message, span: [error.start, error.end] }
          : { message: error instanceof Error ? error.message : String(error), span: null },
      );
    } finally {
      setBusy(null);
    }
  };

  const onImport = async (files: FileList | null) => {
    if (files === null || files.length === 0) return;
    setFailure(null);
    setBusy('Verifying the run…');
    try {
      // Without a key of its own, this browser knows no signer.
      const own = await certificateKey().then(
        (k) => k.publicKey,
        () => null,
      );
      show(await importRun([...files], own));
    } catch (error) {
      setFailure({ message: error instanceof Error ? error.message : String(error), span: null });
    } finally {
      setBusy(null);
      if (importRef.current !== null) importRef.current.value = '';
    }
  };

  const m = run?.metrics;
  return (
    <div data-testid="agent-panel" className="flex h-full flex-col gap-2 overflow-auto p-3 text-xs">
      <div className="flex flex-wrap items-start gap-2">
        <textarea
          data-testid="agent-request"
          value={request}
          onChange={(e) => setRequest(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void go();
          }}
          rows={2}
          spellCheck={false}
          className="min-w-80 flex-1 resize-y phone:min-w-full rounded-md bg-panel-raised px-2 py-1 font-mono"
          aria-label="Chart-to-backtest request"
        />
        <div className="flex flex-col gap-1 phone:w-full phone:flex-row phone:gap-2 phone:[&>*]:grid phone:[&>*]:min-h-10 phone:[&>*]:flex-1 phone:[&>*]:place-items-center">
          <button type="button" data-testid="agent-run" className={button} disabled={lake === null || !coreReady || busy !== null} onClick={() => void go()}>
            Run pipeline
          </button>
          <label className={`${button} cursor-pointer text-center`}>
            Open run files…
            <input
              ref={importRef}
              data-testid="agent-import"
              type="file"
              multiple
              accept=".json,.csv,.py,.parquet,.svg"
              className="hidden"
              onChange={(e) => void onImport(e.target.files)}
            />
          </label>
        </div>
        <div className="max-w-64 text-[13px] text-ink-muted phone:max-w-none">
          {key === null
            ? 'Preparing the signing key…'
            : `This browser signs certificates with its Ed25519 key ${key.keyId}${key.persistent ? '' : ' (this page only)'}. You cannot export the private key.`}
        </div>
      </div>
      {busy !== null && <div data-testid="agent-busy" className="text-accent">{busy}</div>}
      {failure !== null && (
        <div data-testid="agent-error" className="flex flex-col gap-1 rounded border border-down/60 p-2 text-down">
          <span>{failure.message}</span>
          {failure.span !== null && <Spanned text={request} span={failure.span} />}
        </div>
      )}
      {run !== null && (
        <ErrorBoundary key={runs.current} what="run">
          {run.origin === 'imported' && run.signer === null && (
            <div data-testid="agent-unsigned" className="rounded border border-down/60 p-2 text-down">
              No valid certificate stands behind these files: the figures below are whatever their maker wrote.
            </div>
          )}
          <ol data-testid="agent-steps" className="grid grid-cols-6 gap-1 phone:grid-cols-2">
            {AGENT_STEPS.map((name, i) => {
              const step = run.steps.find((s) => s.name === name);
              return (
                <li
                  key={name}
                  data-testid="agent-step"
                  data-step={name}
                  data-done={step !== undefined}
                  className={`rounded border px-2 py-1 ${step === undefined ? 'border-panel-edge text-ink-muted' : 'border-up/50'}`}
                  title={step?.summary}
                >
                  <div className="flex items-center justify-between gap-1">
                    <span className="font-semibold">
                      {i + 1}. {STEP_TITLES[name]}
                    </span>
                    <span className={step === undefined ? '' : 'text-up'}>{step === undefined ? '…' : '✓'}</span>
                  </div>
                  <div className="font-mono text-[12px] text-ink-muted">{name}</div>
                  <div className="line-clamp-2 text-[13px]">{step?.summary}</div>
                </li>
              );
            })}
          </ol>
          <div className="text-ink-muted">
            {run.origin === 'imported' ? 'Imported run: ' : ''}“{run.request}”. {run.plan.explain.join(' ')} <Uncovered run={run} />
          </div>
          <div className="grid grid-cols-1 gap-2 xl:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
            <div className={card}>
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="font-semibold">
                  Equity and drawdown: {run.strategy.name}
                </span>
                <span className="text-ink-muted">
                  {run.data.symbol}@{run.data.venue} {run.data.timeframe}, {run.data.bars} bars, {formatTime(run.data.first_ts)} to {formatTime(run.data.last_ts)}
                </span>
              </div>
              <CurveChart ts={run.curves.ts} values={run.curves.equity} drawdown={run.curves.drawdown} valueTitle="Equity" testId="agent-equity-chart" />
              {m !== undefined && (
                <div data-testid="agent-metrics" className="grid grid-cols-4 gap-1 lg:grid-cols-8">
                  <Stat label="Capital" value={formatNumber(run.strategy.config.initial_equity, 0)} />
                  <Stat label="Final equity" value={formatNumber(m.final_equity, 2)} tone={m.final_equity >= run.strategy.config.initial_equity ? 'up' : 'down'} />
                  <Stat label="Return" value={formatPercent(m.total_return, 2, true)} tone={m.total_return >= 0 ? 'up' : 'down'} />
                  <Stat label="Sharpe" value={formatNumber(m.sharpe, 2)} />
                  <Stat label="Max drawdown" value={formatPercent(m.max_drawdown, 1)} tone="down" />
                  <Stat label="Trades" value={String(m.trade_count)} />
                  <Stat label="Win rate" value={formatPercent(m.win_rate, 1)} />
                  <Stat label="Profit factor" value={formatNumber(m.profit_factor, 2)} />
                </div>
              )}
            </div>
            <div className="flex min-w-0 flex-col gap-2">
              <div className={card}>
                <span className="font-semibold">Signed six-check certificate</span>
                <Certificate run={run} />
              </div>
              <div className={card}>
                <span className="font-semibold">
                  Pattern: {run.detection.name} <Uncovered run={run} />
                </span>
                <span data-testid="agent-detection">
                  {run.detection.occurrences.length} {run.detection.direction === 'short' ? 'bearish' : run.detection.direction === 'long' ? 'bullish' : ''} prints studied (
                  {run.detection.bullish} bullish and {run.detection.bearish} bearish in all); the last bar is in a{' '}
                  {run.detection.regime_now.replace('_', ' ')} regime.
                </span>
                <span className="text-ink-muted">{run.detection.hypothesis}</span>
                <table className="tabular-nums">
                  <thead className="text-ink-muted">
                    <tr>
                      <th className="text-left font-normal">Bars ahead</th>
                      <th className="text-right font-normal">After pattern</th>
                      <th className="text-right font-normal">Any bar</th>
                      <th className="text-right font-normal">Hit rate</th>
                    </tr>
                  </thead>
                  <tbody>
                    {run.detection.horizons.map((h, i) => (
                      <tr key={h.bars}>
                        <td>{h.bars}</td>
                        <td className="text-right">{formatPercent(h.mean, 3, true)}</td>
                        <td className="text-right">{formatPercent(run.detection.baseline[i]?.mean ?? null, 3, true)}</td>
                        <td className="text-right">{formatPercent(h.hit_rate, 1)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
          <div className="grid grid-cols-1 gap-2 xl:grid-cols-2">
            <div className={card}>
              <span className="font-semibold">
                Parameter sensitivity (Sharpe) <Uncovered run={run} />
              </span>
              {run.heatmap === null ? <span className="text-ink-muted">No sensitivity surface (checks skipped).</span> : <SensitivityHeatmap heatmap={run.heatmap} />}
            </div>
            <div className={card}>
              <span className="font-semibold">
                Strategy {run.strategy.strategy_hash.slice(0, 12)}… <Uncovered run={run} />
              </span>
              <ul className="list-disc pl-4">
                {run.strategy.rules.map((r) => (
                  <li key={r}>{r}</li>
                ))}
              </ul>
              <details>
                <summary className="cursor-pointer text-ink-muted">
                  {run.origin === 'browser' ? 'strategy.py (typed script that reproduces the backtest from the snapshot)' : 'strategy.py (came with the files and is not signed: read it before you run it)'}
                </summary>
                <pre data-testid="agent-script" className="max-h-64 overflow-auto rounded bg-panel-raised p-2 font-mono text-[13px]">
                  {run.strategy.python}
                </pre>
              </details>
              <span className="font-semibold">Run files</span>
              <div className="flex flex-wrap gap-1">
                {run.files.map((f) => (
                  <button key={f.name} type="button" data-testid="agent-file" className={button} onClick={() => download(f)} title={`${f.bytes.length.toLocaleString()} bytes`}>
                    {f.name}
                  </button>
                ))}
              </div>
            </div>
          </div>
          {run.report !== null && (
            <div className={card}>
              <span className="font-semibold">
                Six quant checks: {run.report.passed ? 'passed' : `${run.report.failed.length} of 6 failed`}
              </span>
              <Diagnostics report={run.report} />
            </div>
          )}
        </ErrorBoundary>
      )}
    </div>
  );
}
