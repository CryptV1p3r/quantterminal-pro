/**
 * The chart-to-backtest pipeline in the browser, and the run directories it shares with the
 * Python SDK and the MCP server.
 *
 * A run here does what `quantterminal.agent.chart_to_backtest` does on disk: parse the request
 * against the chart, resolve its symbol against the browser lake, load the bars, export them as
 * a canonical Parquet snapshot (DuckDB-WASM) and hash it, run steps 2 to 6 in the WebAssembly
 * core, and sign the certificate payload with this browser's Ed25519 key. The files are those
 * of a Python run directory, so either side verifies the other's runs.
 */

import {
  agentPlan,
  agentResolve,
  agentRun,
  strategyInfo,
  validationConfig,
  type AgentInstrument,
  type AgentPlan,
  type ChartContext,
  type DataSource,
  type DataSummary,
  type Detection,
  type Heatmap,
  type PipelineResult,
  type StepRecord,
} from '@quantterminal/quant-wasm';
import type { BacktestConfig, Metrics, ValidationReport } from '@quantterminal/quant-wasm/strategy';
import type { DataLake, NormalizedBar } from '@quantterminal/sdk';
import {
  CertificateError,
  sha256Hex,
  signCertificate,
  verifyRun,
  type RunVerification,
  type SignedCertificate,
} from '@quantterminal/sdk/certificates';

import { toBarArrays } from '../indicators/series.ts';
import { checkPayload, readCurves, readPipeline, readReport, type PipelineFile } from './runFiles.ts';

export const SNAPSHOT_FILE = 'snapshot.parquet';

/** One file of a run directory. */
export interface RunFile {
  name: string;
  bytes: Uint8Array;
  type: string;
}

/** What the artifact viewer shows, from a run made here or a run directory imported. */
export interface RunView {
  origin: 'browser' | 'imported';
  request: string;
  plan: AgentPlan;
  steps: StepRecord[];
  data: Pick<DataSummary, 'symbol' | 'venue' | 'timeframe' | 'snapshot_sha256' | 'bars' | 'first_ts' | 'last_ts'>;
  detection: Detection;
  strategy: {
    name: string;
    strategy_hash: string;
    rules: string[];
    config: BacktestConfig;
    spec_json: string;
    python: string;
  };
  metrics: Metrics;
  curves: { ts: number[]; equity: number[]; drawdown: number[] };
  heatmap: Heatmap | null;
  report: ValidationReport | null;
  certificate: SignedCertificate | null;
  /** The certificate checked against the files (`null`: no certificate, a backtest-only run). */
  verification: { ok: true; result: RunVerification } | { ok: false; error: string } | null;
  /** Whose key signed a certificate that holds: this browser's, or one it does not know. `null` when nothing vouches for the run. */
  signer: 'own' | 'other' | null;
  files: RunFile[];
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function textFile(name: string, text: string, type: string): RunFile {
  return { name, bytes: encoder.encode(text), type };
}

/** The lake's bar series: symbol, venue, asset class and stored timeframes. */
export async function lakeInstruments(lake: DataLake): Promise<AgentInstrument[]> {
  const rows = await lake.engine.query(
    `SELECT symbol, venue, any_value(asset_class) AS asset_class,
            string_agg(DISTINCT timeframe, ',' ORDER BY timeframe) AS timeframes
       FROM normalized_bars GROUP BY symbol, venue ORDER BY symbol, venue`,
  );
  return rows.map((r) => ({
    symbol: String(r.symbol),
    venue: String(r.venue),
    asset_class: String(r.asset_class),
    timeframes: String(r.timeframes ?? '')
      .split(',')
      .filter((t) => t !== ''),
  }));
}

/** Bars of a plan in the lake: its range (`end_ms` inclusive), then only the latest `max_bars`. */
export async function planBars(lake: DataLake, plan: AgentPlan, instrument: AgentInstrument): Promise<NormalizedBar[]> {
  if (!instrument.timeframes.includes(plan.timeframe)) {
    throw new Error(
      `the lake has no ${plan.timeframe} bars of ${instrument.symbol} on ${instrument.venue} (stored: ${instrument.timeframes.join(', ') || 'none'})`,
    );
  }
  const bars = await lake.fetch('NormalizedBar', {
    symbols: [instrument.symbol],
    venues: [instrument.venue],
    ...(plan.start_ms === null ? {} : { startMs: plan.start_ms }),
    ...(plan.end_ms === null ? {} : { endMs: plan.end_ms + 1 }),
    where: 'timeframe = ?',
    params: [plan.timeframe],
  });
  const kept = plan.max_bars !== null && bars.length > plan.max_bars ? bars.slice(bars.length - plan.max_bars) : bars;
  if (kept.length === 0) throw new Error(`no ${plan.timeframe} bars of ${instrument.symbol} on ${instrument.venue} in that range`);
  return kept;
}

/** `ts_open` (ISO UTC), `ts_open_ms`, `equity` and `drawdown` per bar close. */
export function equityCsv(ts: readonly number[], equity: readonly number[], drawdown: readonly number[]): string {
  const lines = ['ts_open,ts_open_ms,equity,drawdown'];
  ts.forEach((t, i) => lines.push(`${new Date(t).toISOString()},${t},${equity[i] ?? ''},${drawdown[i] ?? ''}`));
  return `${lines.join('\n')}\n`;
}

const strategyHash = (spec: string): string => strategyInfo(spec).strategy_hash;

async function manifest(files: readonly RunFile[]) {
  return Promise.all(files.map(async (f) => ({ name: f.name, bytes: f.bytes.length, sha256: await sha256Hex(f.bytes) })));
}

/** What a browser run needs from the page. */
export interface BrowserRunInput {
  request: string;
  context: ChartContext;
  lake: DataLake;
  /** Signs the certificate; `null` writes an unsigned run (no certificate.json). */
  keys: CryptoKeyPair | null;
  issuedAtMs?: number;
}

/** Runs the six steps of a request on the browser lake and returns the viewer's run. */
export async function runInBrowser(input: BrowserRunInput): Promise<RunView> {
  const plan = agentPlan(input.request, input.context);
  const listed = await lakeInstruments(input.lake);
  const instrument = agentResolve(plan.symbol, listed, { venue: plan.venue, timeframe: plan.timeframe });
  if (instrument === null) {
    const known = [...new Set(listed.map((i) => i.symbol))].join(', ') || 'the lake is empty';
    throw new Error(`no instrument in the lake matches “${plan.symbol}” (${known})`);
  }
  const bars = await planBars(input.lake, plan, instrument);
  const first = bars[0] as NormalizedBar;
  const last = bars[bars.length - 1] as NormalizedBar;
  const snapshot = await input.lake.export('NormalizedBar', {
    format: 'parquet',
    symbols: [instrument.symbol],
    venues: [instrument.venue],
    startMs: first.ts_open,
    endMs: last.ts_open + 1,
    where: 'timeframe = ?',
    params: [plan.timeframe],
  });
  if (snapshot.rows !== bars.length) throw new Error(`the snapshot holds ${snapshot.rows} bars, the run ${bars.length}`);
  const source: DataSource = {
    symbol: instrument.symbol,
    venue: instrument.venue,
    asset_class: instrument.asset_class,
    timeframe: plan.timeframe,
    snapshot_sha256: await sha256Hex(snapshot.bytes),
    snapshot_file: SNAPSHOT_FILE,
  };
  const checks = validationConfig();
  const arrays = toBarArrays(bars);
  const result = agentRun(plan, { ...arrays, tsOpenMs: bars.map((b) => b.ts_open) }, source, {
    validation: checks,
    issued_at_ms: input.issuedAtMs ?? Date.now(),
  });
  const payload = result.artifacts.certificate_payload;
  const certificate = payload === null || input.keys === null ? null : await signCertificate(payload, input.keys);
  return assemble(result, snapshot.bytes, certificate, checks);
}

async function assemble(
  result: PipelineResult,
  snapshot: Uint8Array,
  certificate: SignedCertificate | null,
  checks: ReturnType<typeof validationConfig>,
): Promise<RunView> {
  const { artifacts, strategy } = result;
  const name = strategy.spec.name;
  const files: RunFile[] = [
    { name: SNAPSHOT_FILE, bytes: snapshot, type: 'application/vnd.apache.parquet' },
    textFile('strategy.json', strategy.spec_json, 'application/json'),
    textFile('strategy.py', strategy.python, 'text/x-python'),
    textFile('backtest.json', JSON.stringify(result.backtest), 'application/json'),
    textFile('equity.csv', equityCsv(artifacts.ts, artifacts.equity, artifacts.drawdown), 'text/csv'),
  ];
  const report = artifacts.validation_json === null ? null : (JSON.parse(artifacts.validation_json) as ValidationReport);
  if (artifacts.validation_json !== null) files.push(textFile('validation.json', artifacts.validation_json, 'application/json'));
  if (certificate !== null) files.push(textFile('certificate.json', `${JSON.stringify(certificate, null, 2)}\n`, 'application/json'));
  const pipeline = {
    request: result.plan.request,
    plan: result.plan,
    steps: result.steps,
    data: result.data,
    detection: result.detection,
    strategy: { name, strategy_hash: strategy.strategy_hash, rules: strategy.rules, config: strategy.config },
    metrics: result.backtest.metrics,
    validation_config: { ...checks, backtest: strategy.config },
    verdict: report === null ? null : { passed: report.passed, failed: report.failed },
    heatmap: artifacts.heatmap,
    certificate: certificate === null ? null : { key_id: certificate.key_id, public_key: certificate.public_key },
    files: await manifest(files),
  };
  files.push(textFile('pipeline.json', `${JSON.stringify(pipeline, null, 2)}\n`, 'application/json'));
  const view: RunView = {
    origin: 'browser',
    request: result.plan.request,
    plan: result.plan,
    steps: result.steps,
    data: result.data,
    detection: result.detection,
    strategy: {
      name,
      strategy_hash: strategy.strategy_hash,
      rules: strategy.rules,
      config: strategy.config,
      spec_json: strategy.spec_json,
      python: strategy.python,
    },
    metrics: result.backtest.metrics,
    curves: { ts: artifacts.ts, equity: artifacts.equity, drawdown: artifacts.drawdown },
    heatmap: artifacts.heatmap,
    report,
    certificate,
    verification: null,
    signer: null,
    files,
  };
  const verification = await verifyView(view);
  return { ...view, verification, signer: verification?.ok === true ? 'own' : null };
}

async function verifyView(view: Pick<RunView, 'certificate' | 'files'>): Promise<RunView['verification']> {
  if (view.certificate === null) return null;
  const file = (name: string) => view.files.find((f) => f.name === name);
  const snapshot = file(SNAPSHOT_FILE);
  const validation = file('validation.json');
  const strategy = file('strategy.json');
  if (snapshot === undefined || validation === undefined || strategy === undefined) {
    return { ok: false, error: 'the run lacks snapshot.parquet, validation.json or strategy.json' };
  }
  try {
    const result = await verifyRun(
      {
        certificate: view.certificate,
        snapshot: snapshot.bytes,
        validation: decoder.decode(validation.bytes),
        strategy: decoder.decode(strategy.bytes),
      },
      { strategyHash },
    );
    checkPayload(result.payload);
    return { ok: true, result };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

const TYPES: Record<string, string> = {
  '.parquet': 'application/vnd.apache.parquet',
  '.json': 'application/json',
  '.py': 'text/x-python',
  '.csv': 'text/csv',
  '.svg': 'image/svg+xml',
};

/** Drawdown from the running peak, a fraction `<= 0`. */
function drawdownOf(equity: readonly number[]): number[] {
  let peak = Number.NEGATIVE_INFINITY;
  return equity.map((e) => {
    peak = Math.max(peak, e);
    return peak > 0 ? e / peak - 1 : 0;
  });
}

/** Where `pipeline.json` and `equity.csv`, which no certificate covers, contradict the files that one does. */
function contradiction(pipeline: PipelineFile, curves: RunView['curves'], report: ValidationReport, { payload }: RunVerification): string | null {
  const { data, strategy } = payload;
  if (report.strategy_hash !== strategy.strategy_hash || report.passed !== payload.passed || report.bars !== data.bars) return 'validation.json and the certificate are not of one run';
  for (const name of ['symbol', 'venue', 'timeframe', 'bars', 'first_ts', 'last_ts', 'snapshot_sha256'] as const) {
    if (pipeline.data[name] !== data[name]) return `pipeline.json has another ${name} than the certificate`;
  }
  if (pipeline.strategy.strategy_hash !== strategy.strategy_hash) return 'pipeline.json has another strategy_hash than the certificate';
  for (const name of ['final_equity', 'total_return', 'sharpe', 'max_drawdown', 'trade_count', 'win_rate', 'profit_factor'] as const) {
    if (pipeline.metrics[name] !== report.backtest[name]) return `pipeline.json has another ${name} than the certified report`;
  }
  const rising = curves.ts.every((t, i) => i === 0 || t > (curves.ts[i - 1] ?? 0));
  if (curves.ts.length !== data.bars || curves.ts[0] !== data.first_ts || curves.ts.at(-1) !== data.last_ts || !rising) return 'equity.csv has other bars than the certificate';
  return report.equity.some(([bar, equity]) => curves.equity[bar] !== equity) ? 'equity.csv has another equity than the certified report' : null;
}

/**
 * A run directory written by the Python SDK, the MCP server or this page, from its files (any
 * order; the folder picker or a multi-file selection). Verifies the certificate against them. The
 * figures of a certified run come from what the certificate covers, not from `pipeline.json` and
 * `equity.csv`, which anyone may have changed on the way. `ownKey` is this browser's public key.
 */
export async function importRun(selected: readonly File[], ownKey: string | null): Promise<RunView> {
  const files: RunFile[] = await Promise.all(
    selected.map(async (f) => {
      const name = f.name.split('/').pop() ?? f.name;
      const suffix = name.slice(name.lastIndexOf('.'));
      return { name, bytes: new Uint8Array(await f.arrayBuffer()), type: TYPES[suffix] ?? 'application/octet-stream' };
    }),
  );
  const text = (name: string): string | null => {
    const found = files.find((f) => f.name === name);
    return found === undefined ? null : decoder.decode(found.bytes);
  };
  const pipelineText = text('pipeline.json');
  const equityText = text('equity.csv');
  const specText = text('strategy.json');
  if (pipelineText === null || equityText === null || specText === null) {
    throw new Error('choose the files of a run directory: pipeline.json, equity.csv and strategy.json at least');
  }
  const pipeline = readPipeline(pipelineText);
  const reportText = text('validation.json');
  const report = reportText === null ? null : readReport(reportText);
  const certificateText = text('certificate.json');
  let certificate: SignedCertificate | null = null;
  if (certificateText !== null) {
    try {
      certificate = JSON.parse(certificateText) as SignedCertificate;
    } catch {
      throw new CertificateError('certificate.json is not JSON');
    }
  }
  const view: RunView = {
    origin: 'imported',
    request: pipeline.request,
    plan: pipeline.plan,
    steps: pipeline.steps,
    data: pipeline.data,
    detection: pipeline.detection,
    strategy: { ...pipeline.strategy, spec_json: specText, python: text('strategy.py') ?? '' },
    metrics: pipeline.metrics,
    curves: readCurves(equityText),
    heatmap: pipeline.heatmap,
    report,
    certificate,
    verification: null,
    signer: null,
    files,
  };
  const verification = await verifyView(view);
  if (verification?.ok !== true || report === null) return { ...view, verification };
  const { payload } = verification.result;
  const equity = report.equity.map(([, e]) => e);
  const certified: RunView = {
    ...view,
    request: payload.request,
    data: payload.data,
    strategy: { ...view.strategy, name: payload.strategy.name, strategy_hash: payload.strategy.strategy_hash, config: report.config.backtest },
    metrics: report.backtest,
    curves: { ts: report.equity.map(([bar]) => view.curves.ts[bar] ?? Number.NaN), equity, drawdown: drawdownOf(equity) },
  };
  const wrong = contradiction(pipeline, view.curves, report, verification.result);
  if (wrong !== null) return { ...certified, verification: { ok: false, error: wrong } };
  return { ...certified, verification, signer: certificate?.public_key === ownKey ? 'own' : 'other' };
}
