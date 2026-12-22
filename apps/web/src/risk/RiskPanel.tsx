/**
 * Portfolio risk cockpit: holdings (edited here or loaded from the OMS) priced from the loaded
 * daily series, run through the Rust risk engine (`riskReport` in WebAssembly): VaR and expected
 * shortfall three ways, component VaR, factor decomposition on SPY/QQQ/BTC, correlation
 * clusters with rolling windows, drawdown attribution and scenario stress tests.
 */

import { riskReport, riskScenarios, type CorrelationReport, type FactorReport, type RiskConfig, type RiskReport, type Scenario, type ScenarioResult } from '@quantterminal/quant-wasm';
import type { PortfolioPosition } from '@quantterminal/sdk';
import { useEffect, useMemo, useState } from 'react';

import { PairMark } from '../coins/PairMark.tsx';
import { changeColor } from '../market/colors.ts';
import { useOms } from '../oms/session.tsx';
import { omsRequest } from '../screener/omsAlerts.ts';
import { ConnectOms, useOmsReady } from '../ui/ConnectOms.tsx';
import { CurveChart } from '../ui/CurveChart.tsx';
import { formatDate, formatNumber, formatPercent } from '../ui/format.ts';
import {
  ASSET_CLASSES,
  FACTORS,
  customScenario,
  equalWeight,
  guessFactor,
  holdingRow,
  holdingsFromPositions,
  neededInstruments,
  parseField,
  riskInput,
  type BarSource,
  type FactorName,
  type HoldingRow,
} from './portfolio.ts';
import { PALETTE } from '../ui/palette.ts';

interface RiskPanelProps {
  coreReady: boolean;
  source: BarSource;
  /** Tells the app whose daily bars the report needs, so it reads them from the lake. */
  onNeed: (instruments: readonly string[]) => void;
  /** Shows an instrument in the active pane. */
  onSelect: (instrument: string) => void;
}

const input = 'rounded-md bg-panel-raised px-1.5 py-0.5';
const button = 'rounded-md bg-panel-raised px-2 py-0.5 hover:bg-panel-hover disabled:opacity-40';
const card = 'flex min-w-0 flex-col gap-1.5 rounded-md bg-panel-raised p-2';
const th = 'px-1.5 py-0.5 text-right font-normal text-ink-muted';
const td = 'px-1.5 py-0.5 text-right tabular-nums';
const CLUSTER_COLORS = [PALETTE.mark, '#ffb74d', '#ba68c8', '#81c784', '#f06292', '#a1887f', '#90a4ae', '#fff176'];
const NOTIONAL = 10_000;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const money = (v: number | null | undefined, digits = 0) => formatNumber(v, digits);
const signedMoney = (v: number) => `${v > 0 ? '+' : ''}${formatNumber(v, 0)}`;
const bondFields = (r: HoldingRow) => r.assetClass === 'BOND' || r.duration !== null;
const tone = (v: number) => (v > 0 ? 'text-up' : v < 0 ? 'text-down' : '');

/** A numeric input that keeps what is typed and reports numbers (or `null` when blank). */
function NumberField({
  value,
  onChange,
  blank = false,
  className = 'w-20',
  testId,
  label,
}: {
  value: number | null;
  onChange: (v: number | null) => void;
  blank?: boolean;
  className?: string;
  testId?: string;
  label: string;
}) {
  const [text, setText] = useState(value === null ? '' : String(value));
  useEffect(() => {
    const parsed = parseField(text);
    if (parsed !== value && !(parsed !== null && Number.isNaN(parsed))) setText(value === null ? '' : String(value));
    // Only an outside change of `value` resets the text.
  }, [value]);
  const parsed = parseField(text);
  const bad = parsed === null ? !blank : Number.isNaN(parsed);
  return (
    <input
      aria-label={label}
      data-testid={testId}
      inputMode="decimal"
      className={`${input} ${className} text-right tabular-nums ${bad ? 'border-down text-down' : ''}`}
      value={text}
      onChange={(e) => {
        setText(e.target.value);
        const v = parseField(e.target.value);
        if (v === null ? blank : !Number.isNaN(v)) onChange(v);
      }}
    />
  );
}

interface Settings {
  horizon: number | null;
  lookback: number | null;
  paths: number | null;
  seed: number | null;
  window: number | null;
  snapshots: number | null;
  /** Correlation at which assets join one cluster. */
  clusterCorrelation: number | null;
}

const DEFAULT_SETTINGS: Settings = { horizon: 1, lookback: 0, paths: 10_000, seed: 7, window: 60, snapshots: 12, clusterCorrelation: 0.5 };

function configOf(s: Settings, scenarios: Scenario[]): Partial<RiskConfig> {
  const rho = s.clusterCorrelation ?? 0.5;
  return {
    confidence: [0.95, 0.99],
    horizon_days: s.horizon ?? 1,
    lookback: Math.max(0, Math.round(s.lookback ?? 0)),
    mc_paths: Math.round(s.paths ?? 10_000),
    seed: Math.round(s.seed ?? 7),
    factors: [...FACTORS],
    correlation_window: Math.round(s.window ?? 60),
    correlation_snapshots: Math.max(1, Math.round(s.snapshots ?? 12)),
    cluster_distance: Math.sqrt(0.5 * (1 - Math.max(-1, Math.min(1, rho)))),
    scenarios,
  };
}

function Kpi({ label, value, sub, testId, className = '' }: { label: string; value: string; sub?: string; testId: string; className?: string }) {
  return (
    <div data-testid={testId} className="flex min-w-36 flex-1 flex-col rounded-md bg-panel-raised px-2 py-1.5">
      <span className="text-[12px] text-ink-muted">{label}</span>
      <span className={`text-base font-semibold tabular-nums ${className}`}>{value}</span>
      {sub !== undefined && <span className="text-[12px] text-ink-muted">{sub}</span>}
    </div>
  );
}

function VarTable({ report }: { report: RiskReport }) {
  const methods = [
    ['parametric', 'Parametric (delta-normal)'],
    ['historical', 'Historical'],
    ['monte_carlo', `Monte Carlo (${report.config.mc_paths.toLocaleString('en-US')} paths)`],
  ] as const;
  return (
    <table data-testid="risk-var-table" className="w-full text-[13px]">
      <thead>
        <tr>
          <th className={`${th} text-left`}>Method</th>
          {report.var.map((v) => (
            <th key={v.confidence} colSpan={2} className={th}>
              {formatPercent(v.confidence, 0)}: VaR / ES
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {methods.map(([key, label]) => (
          <tr key={key} className="border-t border-panel-edge">
            <td className="px-1.5 py-0.5">{label}</td>
            {report.var.map((v) =>
              (['var', 'es'] as const).map((m) => {
                const value = v[`${key}_${m}`];
                return (
                  <td key={`${v.confidence}-${m}`} data-testid="risk-var-cell" data-method={`${key}_${m}`} data-confidence={v.confidence} data-value={value} className={`${td} ${m === 'es' ? 'text-down' : ''}`}>
                    {money(value, 2)}
                  </td>
                );
              }),
            )}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Positions({ report, onSelect, instrumentOf }: { report: RiskReport; onSelect: (i: string) => void; instrumentOf: (symbol: string) => string | null }) {
  const top = report.var[report.var.length - 1];
  const maxShare = Math.max(...(top?.components ?? []).map((c) => Math.abs(c.share)), 1e-9);
  return (
    <table data-testid="risk-positions" className="w-full text-[13px]">
      <thead>
        <tr>
          <th className={`${th} text-left`}>Holding</th>
          <th className={th}>Exposure</th>
          <th className={th}>Weight</th>
          <th className={th}>Vol (ann.)</th>
          <th className={th}>Standalone VaR</th>
          <th className={th}>Component VaR {top === undefined ? '' : formatPercent(top.confidence, 0)}</th>
          <th className={`${th} w-28`}>Share</th>
        </tr>
      </thead>
      <tbody>
        {report.exposures.map((e, i) => {
          const c = top?.components[i];
          const instrument = instrumentOf(e.symbol);
          return (
            <tr key={e.symbol} data-testid="risk-position" className="border-t border-panel-edge">
              <td className="px-1.5 py-0.5">
                <button type="button" className="flex items-center gap-1.5 text-left" disabled={instrument === null} onClick={() => instrument !== null && onSelect(instrument)}>
                  <PairMark instrument={instrument ?? e.symbol} assetClass={e.asset_class} size={16} />
                  {e.symbol} <span className="text-[12px] text-ink-muted">{e.asset_class}</span>
                </button>
              </td>
              <td className={`${td} ${tone(e.exposure)}`}>{money(e.exposure)}</td>
              <td className={td}>{formatPercent(e.weight, 1)}</td>
              <td className={td}>{formatPercent(e.volatility, 1)}</td>
              <td className={td}>{money(e.standalone_var)}</td>
              <td className={td}>{money(c?.component)}</td>
              <td className="px-1.5 py-0.5">
                <div className="flex items-center gap-1">
                  <div className="h-2 flex-1 rounded bg-panel-edge">
                    <div className={`h-2 rounded ${(c?.share ?? 0) >= 0 ? 'bg-down' : 'bg-up'}`} style={{ width: `${(Math.abs(c?.share ?? 0) / maxShare) * 100}%` }} />
                  </div>
                  <span className="w-11 text-right tabular-nums">{formatPercent(c?.share, 1)}</span>
                </div>
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

const SHARE_COLORS = [PALETTE.mark, '#ffb74d', '#f7931a'];

function Factors({ factors }: { factors: FactorReport }) {
  const segments = [
    ...factors.orthogonal_labels.map((label, j) => ({ label, share: factors.variance_share[j] ?? 0, color: SHARE_COLORS[j % SHARE_COLORS.length] ?? PALETTE.mark })),
    { label: 'idiosyncratic', share: factors.idiosyncratic_share, color: PALETTE.faint },
  ];
  const rows = [...factors.holdings, { ...factors.portfolio, name: 'Portfolio' }];
  return (
    <div data-testid="risk-factors" className="flex flex-col gap-1.5">
      <div className="text-[13px] text-ink-muted">
        P&amp;L variance by factor ({factors.observations} returns; each factor beyond the ones before it)
        {factors.missing.length > 0 && <span className="text-down"> · not used: {factors.missing.join(', ')} (no series covering 80% of the dates)</span>}
      </div>
      <div className="flex h-4 w-full overflow-hidden rounded">
        {segments.map((s) => (
          <div key={s.label} data-testid="risk-variance-share" data-share={s.share} title={`${s.label}: ${formatPercent(s.share, 1)}`} style={{ width: `${Math.max(0, s.share) * 100}%`, background: s.color }} />
        ))}
      </div>
      <div className="flex flex-wrap gap-x-3 text-[13px]">
        {segments.map((s) => (
          <span key={s.label} className="flex items-center gap-1">
            <span className="inline-block h-2 w-2 rounded-sm" style={{ background: s.color }} />
            {s.label} {formatPercent(s.share, 1)}
          </span>
        ))}
      </div>
      <table className="w-full text-[13px]">
        <thead>
          <tr>
            <th className={`${th} text-left`}>Beta to</th>
            {factors.factors.map((f) => (
              <th key={f} className={th}>
                {f}
              </th>
            ))}
            {factors.orthogonal_labels.slice(1).map((l) => (
              <th key={l} className={th}>
                {l}
              </th>
            ))}
            <th className={th}>R²</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((l) => (
            <tr key={l.name} data-testid="risk-loading" className={`border-t border-panel-edge ${l.name === 'Portfolio' ? 'font-semibold' : ''}`}>
              <td className="px-1.5 py-0.5">{l.name}</td>
              {l.betas.map((b, j) => (
                <td key={j} className={td}>
                  {formatNumber(b, l.name === 'Portfolio' ? 0 : 2)}
                </td>
              ))}
              {l.orthogonal.slice(1).map((b, j) => (
                <td key={j} className={`${td} text-ink-muted`}>
                  {formatNumber(b, l.name === 'Portfolio' ? 0 : 2)}
                </td>
              ))}
              <td className={td}>{formatNumber(l.r_squared, 2)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="text-[12px] text-ink-muted">The portfolio row is P&amp;L in currency per unit factor return; holding rows are betas of their own returns.</div>
    </div>
  );
}

/** A line of `values` over `ts` with a zero rule (nulls leave gaps). */
function Sparkline({ ts, values, testId }: { ts: readonly number[]; values: readonly (number | null)[]; testId: string }) {
  const w = 320;
  const h = 64;
  const finite = values.filter((v): v is number => v !== null && Number.isFinite(v));
  if (finite.length < 2 || ts.length < 2) return <div className="text-[13px] text-ink-muted">Not enough returns for a rolling window.</div>;
  const lo = Math.min(-0.1, ...finite);
  const hi = Math.max(0.1, ...finite);
  const t0 = ts[0] ?? 0;
  const t1 = ts[ts.length - 1] ?? 1;
  const x = (t: number) => ((t - t0) / Math.max(1, t1 - t0)) * w;
  const y = (v: number) => h - ((v - lo) / (hi - lo)) * h;
  let d = '';
  let pen = false;
  values.forEach((v, i) => {
    if (v === null || !Number.isFinite(v)) {
      pen = false;
      return;
    }
    d += `${pen ? 'L' : 'M'}${x(ts[i] ?? t0).toFixed(1)},${y(v).toFixed(1)}`;
    pen = true;
  });
  const last = finite[finite.length - 1] ?? 0;
  return (
    <div className="flex items-center gap-2">
      <svg data-testid={testId} data-last={last} viewBox={`0 0 ${w} ${h}`} className="h-16 w-full max-w-[420px]" preserveAspectRatio="none">
        <line x1={0} x2={w} y1={y(0)} y2={y(0)} stroke={PALETTE.edge} strokeDasharray="3 3" />
        <path d={d} fill="none" stroke={PALETTE.ink} strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
      </svg>
      <div className="flex flex-col text-[12px] text-ink-muted">
        <span>
          now <span className="text-ink">{formatNumber(last, 2)}</span>
        </span>
        <span>
          range {formatNumber(Math.min(...finite), 2)} to {formatNumber(Math.max(...finite), 2)}
        </span>
      </div>
    </div>
  );
}

function Correlation({ correlation, window }: { correlation: CorrelationReport; window: number }) {
  const [snapshot, setSnapshot] = useState<number>(-1);
  const snaps = correlation.snapshots;
  const pick = snapshot >= 0 && snapshot < snaps.length ? snaps[snapshot] : undefined;
  const matrix = pick?.[1] ?? correlation.matrix;
  const order = correlation.order;
  const clusterCount = new Set(correlation.clusters).size;
  return (
    <div data-testid="risk-correlation" className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-2 text-[13px]">
        <span className="text-ink-muted">
          Average linkage on √(½(1 − ρ)); {clusterCount} cluster{clusterCount === 1 ? '' : 's'}
        </span>
        <label className="flex items-center gap-1">
          Window
          <input
            type="range"
            data-testid="risk-correlation-window"
            min={-1}
            max={snaps.length - 1}
            value={snapshot}
            onChange={(e) => setSnapshot(Number(e.target.value))}
          />
          <span data-testid="risk-correlation-label" className="tabular-nums">
            {pick === undefined ? 'full sample' : `${window} returns to ${formatDate(pick[0])}`}
          </span>
        </label>
      </div>
      <div className="overflow-auto">
        <table className="border-separate border-spacing-0.5 text-[13px] tabular-nums">
          <thead>
            <tr>
              <th />
              <th />
              {order.map((j) => (
                <th key={j} className="px-1 font-normal text-ink-muted">
                  {correlation.symbols[j]}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {order.map((i) => (
              <tr key={i}>
                <td className="w-1.5 rounded-sm" style={{ background: CLUSTER_COLORS[(correlation.clusters[i] ?? 0) % CLUSTER_COLORS.length] }} title={`cluster ${correlation.clusters[i] ?? 0}`} data-testid="risk-cluster" data-cluster={correlation.clusters[i]} />
                <th className="px-1 text-right font-normal text-ink-muted">{correlation.symbols[i]}</th>
                {order.map((j) => {
                  const rho = matrix[i]?.[j] ?? null;
                  return (
                    <td key={j} data-testid="risk-correlation-cell" data-value={rho ?? ''} className="min-w-12 px-1 py-0.5 text-center" style={{ background: changeColor(rho, 1) }}>
                      {formatNumber(rho, 2)}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="text-[13px] text-ink-muted">Mean pairwise correlation, rolling {window} returns</div>
      <Sparkline ts={correlation.rolling_ts} values={correlation.rolling_mean} testId="risk-rolling-correlation" />
    </div>
  );
}

function Drawdown({ report }: { report: RiskReport }) {
  const dd = report.drawdown;
  const max = Math.max(...dd.contributions.map((c) => Math.abs(c)), 1e-9);
  return (
    <div data-testid="risk-drawdown" className="flex flex-col gap-1.5">
      <div className="text-[13px]">
        Largest fall of today's holdings: <span className="font-semibold text-down">{money(dd.drawdown)}</span> ({formatPercent(dd.drawdown_pct, 1)}) from {formatDate(dd.peak_ts)} to {formatDate(dd.trough_ts)}
      </div>
      <CurveChart ts={dd.ts} values={dd.value} drawdown={dd.underwater} drawdownCurrency valueTitle="Value" height={240} testId="risk-drawdown-chart" />
      <div className="flex flex-col gap-0.5 text-[13px]">
        {report.exposures.map((e, i) => {
          const c = dd.contributions[i] ?? 0;
          return (
            <div key={e.symbol} data-testid="risk-drawdown-contribution" data-value={c} className="flex items-center gap-2">
              <span className="w-20 truncate">{e.symbol}</span>
              <div className="relative h-2 flex-1 rounded bg-panel-edge">
                <div className={`absolute h-2 rounded ${c < 0 ? 'right-1/2 bg-down' : 'left-1/2 bg-up'}`} style={{ width: `${(Math.abs(c) / max) * 50}%` }} />
              </div>
              <span className={`w-20 text-right tabular-nums ${tone(c)}`}>{signedMoney(c)}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function StressRow({ s, open, onToggle }: { s: ScenarioResult; open: boolean; onToggle: () => void }) {
  return (
    <>
      <tr data-testid="risk-scenario" data-id={s.id} data-pnl={s.pnl} className="cursor-pointer border-t border-panel-edge hover:bg-panel-raised" onClick={onToggle}>
        <td className="px-1.5 py-0.5">
          <span className="mr-1 text-ink-muted">{open ? '▾' : '▸'}</span>
          {s.name}
          <span className="ml-1 text-[12px] text-ink-muted">{s.kind}</span>
        </td>
        <td className={`${td} font-semibold ${tone(s.pnl)}`}>{signedMoney(s.pnl)}</td>
        <td className={`${td} ${tone(s.pnl)}`}>{formatPercent(s.pnl_pct, 1, true)}</td>
        <td className={td}>{formatPercent(s.coverage, 0)}</td>
      </tr>
      {open && (
        <tr>
          <td colSpan={4} className="bg-panel-raised px-2 py-1.5">
            <div data-testid="risk-scenario-detail" className="flex flex-col gap-1 text-[13px]">
              {s.description !== undefined && s.description !== '' && <div className="text-ink-muted">{s.description}</div>}
              <div className="flex flex-wrap gap-2">
                {s.factor_shocks.map((f) => (
                  <span key={f.name} className={`rounded-md bg-panel-raised px-1.5 ${tone(f.shock)}`}>
                    {f.name} {formatPercent(f.shock, 1, true)}
                    {f.implied && <span className="ml-1 text-[12px] text-ink-muted">implied</span>}
                  </span>
                ))}
                {s.rates_bp !== null && s.rates_bp !== undefined && <span className="rounded-md bg-panel-raised px-1.5">yields {s.rates_bp > 0 ? '+' : ''}{s.rates_bp} bp</span>}
              </div>
              <table className="w-full">
                <thead>
                  <tr>
                    <th className={`${th} text-left`}>Holding</th>
                    <th className={`${th} text-left`}>How it moves</th>
                    <th className={th}>Price</th>
                    <th className={th}>Rates</th>
                    <th className={th}>P&amp;L</th>
                  </tr>
                </thead>
                <tbody>
                  {s.holdings.map((h) => (
                    <tr key={h.symbol} data-testid="risk-scenario-holding" data-method={h.method}>
                      <td className="px-1.5">{h.symbol}</td>
                      <td className="px-1.5 text-ink-muted">{h.method === 'historical' ? 'own history in the window' : h.method === 'direct' ? 'is the factor' : h.method === 'factor' ? 'factor loadings' : 'not covered'}</td>
                      <td className={`${td} ${tone(h.price_return)}`}>{formatPercent(h.price_return, 1, true)}</td>
                      <td className={`${td} ${tone(h.rates_return)}`}>{h.rates_return === 0 ? '—' : formatPercent(h.rates_return, 1, true)}</td>
                      <td className={`${td} ${tone(h.pnl)}`}>{signedMoney(h.pnl)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {s.source !== undefined && s.source !== '' && <div className="text-[12px] text-ink-muted">Source: {s.source}</div>}
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

export function RiskPanel({ coreReady, source, onNeed, onSelect }: RiskPanelProps) {
  const oms = useOms().session.connection;
  const omsReady = useOmsReady();
  const instruments = source.instruments;
  const [rows, setRows] = useState<HoldingRow[]>([]);
  const [factorMap, setFactorMap] = useState<Record<FactorName, string | null>>({ SPY: null, QQQ: null, BTC: null });
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);
  const [enabled, setEnabled] = useState<Set<string> | null>(null);
  const [custom, setCustom] = useState<Scenario[]>([]);
  const [draft, setDraft] = useState<{ name: string; SPY: number | null; QQQ: number | null; BTC: number | null; rates: number | null }>({ name: '', SPY: null, QQQ: null, BTC: -30, rates: 50 });
  const [note, setNote] = useState<string | null>(null);
  const [account, setAccount] = useState('paper');
  const [adding, setAdding] = useState('');
  const [open, setOpen] = useState<string | null>(null);

  const builtins = useMemo(() => (coreReady ? riskScenarios() : []), [coreReady]);
  const active = enabled ?? new Set(builtins.map((s) => s.id));

  // Map factors to loaded instruments by ticker until the user chooses.
  useEffect(() => {
    setFactorMap((current) => {
      const next = { ...current };
      for (const f of FACTORS) if (next[f] === null || !instruments.includes(next[f] ?? '')) next[f] = guessFactor(f, instruments);
      return FACTORS.every((f) => next[f] === current[f]) ? current : next;
    });
  }, [instruments]);

  const scenarios = useMemo(() => [...builtins.filter((s) => active.has(s.id)), ...custom], [builtins, active, custom]);

  const needed = useMemo(() => neededInstruments(rows, factorMap), [rows, factorMap]);
  useEffect(() => onNeed(needed), [onNeed, needed]);
  const loading = needed.some((i) => source.loading(i));

  const computed = useMemo((): { report: RiskReport; ms: number } | { error: string } | null => {
    if (!coreReady || rows.length === 0 || loading) return null;
    try {
      const data = riskInput(rows, factorMap, source);
      const started = performance.now();
      const report = riskReport(data, configOf(settings, scenarios));
      return { report, ms: performance.now() - started };
    } catch (e) {
      return { error: message(e) };
    }
  }, [coreReady, rows, factorMap, source, loading, settings, scenarios]);
  const report = computed !== null && 'report' in computed ? computed.report : null;

  const update = (id: string, patch: Partial<HoldingRow>) => setRows((rs) => rs.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  const set = (key: keyof Settings) => (v: number | null) => setSettings((s) => ({ ...s, [key]: v }));

  async function loadPositions() {
    setNote(null);
    try {
      const positions = await omsRequest<PortfolioPosition[]>(oms, 'GET', `/v1/accounts/${encodeURIComponent(account)}/positions`);
      const { rows: loaded, unmatched } = holdingsFromPositions(positions, source);
      if (loaded.length === 0) {
        setNote(positions.length === 0 ? `The OMS has no open positions on ${account}.` : `No loaded series prices these positions: ${unmatched.join(', ')}.`);
        return;
      }
      setRows(loaded);
      setNote(`Loaded ${loaded.length} position${loaded.length === 1 ? '' : 's'} from ${account}, marked at the OMS's prices${unmatched.length > 0 ? `; no series for ${unmatched.join(', ')}` : ''}.`);
    } catch (e) {
      setNote(message(e));
    }
  }

  function addCustom() {
    try {
      const s = customScenario(custom.length + 1, draft.name, { SPY: draft.SPY, QQQ: draft.QQQ, BTC: draft.BTC }, draft.rates);
      setCustom((c) => [...c, s]);
      setOpen(s.id);
      setNote(null);
    } catch (e) {
      setNote(message(e));
    }
  }

  const symbolToInstrument = (symbol: string) => instruments.find((i) => i === symbol || i.split('@')[0] === symbol) ?? null;
  const top = report?.var[report.var.length - 1];
  const worst = report?.stress.reduce<ScenarioResult | null>((w, s) => (w === null || s.pnl < w.pnl ? s : w), null) ?? null;

  return (
    <div data-testid="risk-panel" className="grid h-full grid-cols-[minmax(300px,390px)_minmax(0,1fr)] gap-2 p-2 text-xs">
      <aside className="flex min-h-0 flex-col gap-2 overflow-auto pr-1">
        <div className={card}>
          <div className="flex items-center justify-between">
            <span className="font-semibold">Holdings</span>
            <button type="button" className={button} disabled={instruments.length === 0} data-testid="risk-equal-weight" onClick={() => setRows(equalWeight(source, factorMap, NOTIONAL))} title={`One holding of ${NOTIONAL.toLocaleString('en-US')} per loaded instrument`}>
              Equal-weight loaded
            </button>
          </div>
          {rows.length === 0 && <span className="text-ink-muted">Add holdings from the loaded instruments, or load the OMS's open positions below.</span>}
          {rows.map((r) => (
            <div key={r.id} data-testid="risk-holding" data-instrument={r.instrument} className="flex flex-col gap-1 rounded-md bg-panel/70 p-1.5">
              <div className="flex items-center gap-1">
                <span className="min-w-0 flex-1 truncate font-semibold" title={r.instrument}>
                  {r.instrument}
                </span>
                <select aria-label="Asset class" data-testid="risk-holding-class" className={input} value={r.assetClass} onChange={(e) => update(r.id, { assetClass: e.target.value })}>
                  {ASSET_CLASSES.map((c) => (
                    <option key={c}>{c}</option>
                  ))}
                </select>
                <button type="button" aria-label={`Remove ${r.instrument}`} className="px-1 text-ink-muted hover:text-down" onClick={() => setRows((rs) => rs.filter((x) => x.id !== r.id))}>
                  ×
                </button>
              </div>
              <div className="flex flex-wrap items-center gap-1 text-[13px] text-ink-muted">
                qty
                <NumberField label="Quantity" testId="risk-holding-qty" className={bondFields(r) ? 'w-16' : 'w-20'} value={r.quantity} onChange={(v) => update(r.id, { quantity: v ?? 0 })} />
                price
                <NumberField label="Price" testId="risk-holding-price" blank className={bondFields(r) ? 'w-16' : 'w-20'} value={r.price} onChange={(v) => update(r.id, { price: v })} />
                {bondFields(r) && (
                  <>
                    dur
                    <NumberField label="Duration" testId="risk-holding-duration" blank className="w-12" value={r.duration} onChange={(v) => update(r.id, { duration: v })} />
                    cvx
                    <NumberField label="Convexity" testId="risk-holding-convexity" blank className="w-12" value={r.convexity} onChange={(v) => update(r.id, { convexity: v })} />
                  </>
                )}
              </div>
            </div>
          ))}
          <div className="flex items-center gap-1">
            <select aria-label="Instrument to add" data-testid="risk-add-instrument" className={`${input} min-w-0 flex-1`} value={adding} onChange={(e) => setAdding(e.target.value)}>
              <option value="">Add an instrument…</option>
              {instruments
                .filter((i) => !rows.some((r) => r.instrument === i))
                .map((i) => (
                  <option key={i}>{i}</option>
                ))}
            </select>
            <button
              type="button"
              className={button}
              data-testid="risk-add"
              disabled={adding === ''}
              onClick={() => {
                setRows((rs) => [...rs, holdingRow(adding, 1, source)]);
                setAdding('');
              }}
            >
              Add
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-1 border-t border-panel-edge pt-1.5">
            {omsReady ? (
              <>
                <span className="text-ink-muted">OMS account</span>
                <input aria-label="OMS account" data-testid="risk-oms-account" className={`${input} w-24`} value={account} onChange={(e) => setAccount(e.target.value)} />
                <button type="button" className={button} data-testid="risk-load-positions" onClick={() => void loadPositions()}>
                  Load positions
                </button>
              </>
            ) : (
              <ConnectOms panel="risk" className="w-full">
                Sign in to the OMS to load its open positions.
              </ConnectOms>
            )}
          </div>
        </div>

        <div className={card}>
          <span className="font-semibold">Factors</span>
          {FACTORS.map((f) => (
            <label key={f} className="flex items-center gap-1">
              <span className="w-10">{f}</span>
              <select aria-label={`${f} factor series`} data-testid={`risk-factor-${f}`} className={`${input} min-w-0 flex-1`} value={factorMap[f] ?? ''} onChange={(e) => setFactorMap((m) => ({ ...m, [f]: e.target.value === '' ? null : e.target.value }))}>
                <option value="">not mapped</option>
                {instruments.map((i) => (
                  <option key={i}>{i}</option>
                ))}
              </select>
            </label>
          ))}
        </div>

        <div className={card}>
          <span className="font-semibold">Settings</span>
          <div className="grid grid-cols-2 gap-x-2 gap-y-1 text-[13px]">
            <label className="flex items-center justify-between gap-1">
              Horizon (days)
              <NumberField label="Horizon" testId="risk-horizon" className="w-16" value={settings.horizon} onChange={set('horizon')} />
            </label>
            <label className="flex items-center justify-between gap-1" title="Most recent daily returns used; 0 uses all">
              Lookback
              <NumberField label="Lookback" testId="risk-lookback" className="w-16" value={settings.lookback} onChange={set('lookback')} />
            </label>
            <label className="flex items-center justify-between gap-1">
              MC paths
              <NumberField label="Monte Carlo paths" testId="risk-paths" className="w-16" value={settings.paths} onChange={set('paths')} />
            </label>
            <label className="flex items-center justify-between gap-1">
              Seed
              <NumberField label="Seed" testId="risk-seed" className="w-16" value={settings.seed} onChange={set('seed')} />
            </label>
            <label className="flex items-center justify-between gap-1">
              Corr. window
              <NumberField label="Correlation window" testId="risk-window" className="w-16" value={settings.window} onChange={set('window')} />
            </label>
            <label className="flex items-center justify-between gap-1">
              Snapshots
              <NumberField label="Correlation snapshots" testId="risk-snapshots" className="w-16" value={settings.snapshots} onChange={set('snapshots')} />
            </label>
            <label className="col-span-2 flex items-center justify-between gap-1" title="Holdings whose average-linkage correlation is at least this join one cluster">
              Cluster at correlation ≥
              <NumberField label="Cluster correlation" testId="risk-cluster-correlation" className="w-16" value={settings.clusterCorrelation} onChange={set('clusterCorrelation')} />
            </label>
          </div>
        </div>

        <div className={card}>
          <span className="font-semibold">Scenarios</span>
          {builtins.map((s) => (
            <label key={s.id} className="flex items-start gap-1" title={s.description}>
              <input
                type="checkbox"
                data-testid="risk-scenario-toggle"
                className="mt-0.5"
                checked={active.has(s.id)}
                onChange={(e) => {
                  const next = new Set(active);
                  if (e.target.checked) next.add(s.id);
                  else next.delete(s.id);
                  setEnabled(next);
                }}
              />
              <span>
                {s.name} <span className="text-[12px] text-ink-muted">{s.kind}</span>
              </span>
            </label>
          ))}
          {custom.map((s) => (
            <div key={s.id} className="flex items-center gap-1">
              <span className="min-w-0 flex-1 truncate">{s.name}</span>
              <button type="button" aria-label={`Remove ${s.name}`} className="px-1 text-ink-muted hover:text-down" onClick={() => setCustom((c) => c.filter((x) => x.id !== s.id))}>
                ×
              </button>
            </div>
          ))}
          <div className="flex flex-col gap-1 border-t border-panel-edge pt-1.5 text-[13px]">
            <input aria-label="Scenario name" data-testid="risk-custom-name" placeholder="Custom scenario name (optional)" className={input} value={draft.name} onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))} />
            <div className="flex flex-wrap items-center gap-1 text-ink-muted">
              {FACTORS.map((f) => (
                <span key={f} className="flex items-center gap-0.5">
                  {f} %
                  <NumberField label={`${f} shock %`} testId={`risk-custom-${f}`} blank className="w-12" value={draft[f]} onChange={(v) => setDraft((d) => ({ ...d, [f]: v }))} />
                </span>
              ))}
              <span className="flex items-center gap-0.5">
                bp
                <NumberField label="Yield change bp" testId="risk-custom-rates" blank className="w-12" value={draft.rates} onChange={(v) => setDraft((d) => ({ ...d, rates: v }))} />
              </span>
              <button type="button" className={button} data-testid="risk-custom-add" onClick={addCustom}>
                Add scenario
              </button>
            </div>
          </div>
        </div>
        {note !== null && (
          <div data-testid="risk-note" className="rounded-md bg-panel-raised p-1.5 text-[13px]">
            {note}
          </div>
        )}
      </aside>

      <main className="flex min-h-0 min-w-0 flex-col gap-2 overflow-auto">
        {!coreReady && <div className="text-ink-muted">Loading the risk engine…</div>}
        {coreReady && loading && (
          <div data-testid="risk-loading-bars" className="text-ink-muted">
            Loading daily bars…
          </div>
        )}
        {computed !== null && 'error' in computed && (
          <div data-testid="risk-error" className="rounded border border-down/60 bg-down/10 p-2 text-down">
            {computed.error}
          </div>
        )}
        {coreReady && rows.length === 0 && <div className="text-ink-muted">The cockpit computes as soon as there is a holding.</div>}
        {report !== null && (
          <>
            <div className="flex flex-wrap gap-2">
              <Kpi testId="risk-kpi-value" label="Net value" value={money(report.value)} sub={`gross ${money(report.gross)} · ${report.exposures.length} holdings`} />
              <Kpi testId="risk-kpi-vol" label="Volatility (ann.)" value={formatPercent(report.volatility, 1)} sub={`of gross, ${report.observations} daily returns`} />
              <Kpi
                testId="risk-kpi-var"
                label={`VaR ${formatPercent(top?.confidence, 0)} · ${report.config.horizon_days}d`}
                value={money(top?.historical_var)}
                className="text-down"
                sub={`parametric ${money(top?.parametric_var)} · MC ${money(top?.monte_carlo_var)}`}
              />
              <Kpi testId="risk-kpi-es" label={`Expected shortfall ${formatPercent(top?.confidence, 0)}`} value={money(top?.historical_es)} className="text-down" sub={`parametric ${money(top?.parametric_es)} · MC ${money(top?.monte_carlo_es)}`} />
              <Kpi testId="risk-kpi-drawdown" label="Max drawdown" value={money(report.drawdown.drawdown)} className="text-down" sub={formatPercent(report.drawdown.drawdown_pct, 1)} />
              {worst !== null && <Kpi testId="risk-kpi-worst" label="Worst scenario" value={signedMoney(worst.pnl)} className={tone(worst.pnl)} sub={worst.name} />}
            </div>
            <div className="grid grid-cols-1 gap-2 @[1240px]:grid-cols-2">
              <div className={card}>
                <span className="font-semibold">
                  Value at risk and expected shortfall over {report.config.horizon_days} days, from {formatDate(report.ts[0] ?? 0)} to {formatDate(report.ts[report.ts.length - 1] ?? 0)}
                  <span className="ml-1 font-normal text-ink-muted">({computed !== null && 'ms' in computed ? `${computed.ms.toFixed(0)} ms in WebAssembly` : ''})</span>
                </span>
                <VarTable report={report} />
                <Positions report={report} onSelect={onSelect} instrumentOf={symbolToInstrument} />
              </div>
              <div className={card}>
                <span className="font-semibold">Stress tests</span>
                <table data-testid="risk-stress" className="w-full text-[13px]">
                  <thead>
                    <tr>
                      <th className={`${th} text-left`}>Scenario</th>
                      <th className={th}>P&amp;L</th>
                      <th className={th}>of value</th>
                      <th className={th}>Covered</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.stress.map((s) => (
                      <StressRow key={s.id} s={s} open={open === s.id} onToggle={() => setOpen(open === s.id ? null : s.id)} />
                    ))}
                  </tbody>
                </table>
                {report.stress.length === 0 && <span className="text-ink-muted">No scenario selected.</span>}
              </div>
              <div className={card}>
                <span className="font-semibold">Factor decomposition</span>
                {report.factors === null ? <span className="text-ink-muted">Map at least one factor to a loaded series with enough overlapping dates.</span> : <Factors factors={report.factors} />}
              </div>
              <div className={card}>
                <span className="font-semibold">Correlation clusters</span>
                {report.correlation === null ? <span className="text-ink-muted">Correlation needs at least two holdings.</span> : <Correlation correlation={report.correlation} window={report.config.correlation_window} />}
              </div>
              <div className={`${card} @[1240px]:col-span-2`}>
                <span className="font-semibold">Drawdown attribution</span>
                <Drawdown report={report} />
              </div>
            </div>
          </>
        )}
      </main>
    </div>
  );
}
