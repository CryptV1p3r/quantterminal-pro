/**
 * The shape of the JSON in a run directory. Its files may come from anyone, and what is read from
 * them is drawn: a list that is no list would take the page down with it.
 */

import type { AgentPlan, DataSummary, Detection, Heatmap, StepRecord } from '@quantterminal/quant-wasm';
import type { BacktestConfig, Metrics, ValidationReport } from '@quantterminal/quant-wasm/strategy';
import type { CertifiedPayload } from '@quantterminal/sdk/certificates';

/** Says what is wrong with a value at a path, `null` when nothing is. */
type Shape = (value: unknown, path: string) => string | null;

const must = (path: string, what: string): string => `${path === '' ? 'it' : path} must be ${what}`;
const text: Shape = (v, path) => (typeof v === 'string' ? null : must(path, 'a text'));
const flag: Shape = (v, path) => (typeof v === 'boolean' ? null : must(path, 'true or false'));
const number: Shape = (v, path) => (typeof v === 'number' && Number.isFinite(v) ? null : must(path, 'a number'));
/** Epoch milliseconds a `Date` can hold. */
const time: Shape = (v, path) => (typeof v === 'number' && Math.abs(v) <= 8.64e15 ? null : must(path, 'a time'));
const orNull = (shape: Shape): Shape => (v, path) => (v === null ? null : shape(v, path));
const optional = (shape: Shape): Shape => (v, path) => (v === undefined ? null : shape(v, path));
/** A figure of a report: `null` where there is none. */
const figure = orNull(number);
const list = (shape: Shape, most = 1_000_000): Shape => (v, path) => {
  if (!Array.isArray(v)) return must(path, 'a list');
  if (v.length > most) return must(path, `a list of ${most} at most`);
  for (let i = 0; i < v.length; i += 1) {
    const wrong = shape(v[i], `${path}[${i}]`);
    if (wrong !== null) return wrong;
  }
  return null;
};
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const record = (shape: Shape): Shape => (v, path) => {
  if (!isRecord(v)) return must(path, 'an object');
  for (const [name, one] of Object.entries(v)) {
    const wrong = shape(one, `${path}.${name}`);
    if (wrong !== null) return wrong;
  }
  return null;
};
const object = (fields: Record<string, Shape>): Shape => (v, path) => {
  if (!isRecord(v)) return must(path, 'an object');
  for (const [name, shape] of Object.entries(fields)) {
    const wrong = shape(Object.hasOwn(v, name) ? v[name] : undefined, path === '' ? name : `${path}.${name}`);
    if (wrong !== null) return wrong;
  }
  return null;
};
const all = (names: string, shape: Shape): Record<string, Shape> => Object.fromEntries(names.split(' ').map((name) => [name, shape]));

const metrics = object({ ...all('total_return max_drawdown trade_count final_equity', number), ...all('sharpe win_rate profit_factor', figure) });
const config = object({ initial_equity: number, periods_per_year: number });
const horizon = object({ bars: number, mean: figure, hit_rate: figure });
const grid = list(list(figure, 200), 200);

const PIPELINE = object({
  request: text,
  plan: object({ explain: list(text, 100) }),
  steps: list(object({ name: text, summary: text }), 100),
  data: object({ ...all('symbol venue timeframe snapshot_sha256', text), bars: number, first_ts: time, last_ts: time }),
  detection: object({ ...all('name direction regime_now hypothesis', text), bullish: number, bearish: number, occurrences: list(object({})), horizons: list(horizon, 100), baseline: list(horizon, 100) }),
  strategy: object({ name: text, strategy_hash: text, rules: list(text, 200), config }),
  metrics,
  heatmap: orNull(object({ y_param: text, x_param: text, ...all('y_moves x_moves y_values x_values', list(number, 200)), sharpe: grid, drop: grid, base_sharpe: figure, max_drop: figure })),
});

/** A check that could not run has a reason in place of its figures, so each figure may be absent. */
const check = (fields: Record<string, Shape>): Shape => object({ passed: flag, error: optional(text), ...Object.fromEntries(Object.entries(fields).map(([name, shape]) => [name, optional(shape)])) });
const distribution = object({ ...all('max_drawdown_p95 max_drawdown_p99 ruin_probability drawdown_histogram_max', figure), drawdown_histogram: list(number, 10_000) });

const REPORT = object({
  strategy_hash: text,
  strategy_name: text,
  bars: number,
  trials: number,
  config: object({ backtest: config }),
  backtest: metrics,
  equity: list((v, path) => (Array.isArray(v) && v.length === 2 && Number.isInteger(v[0]) && Number.isFinite(v[1]) ? null : must(path, 'a bar and its equity')), 10_000),
  trades: list(object({ side: text, entry_ts: time, exit_ts: time, pnl: number })),
  checks: object({
    walk_forward: check({ windows: list(object({ is_sharpe: figure, oos_sharpe: figure }), 1_000), ...all('efficiency min_efficiency profitable_windows oos_sharpe oos_total_return', figure) }),
    pbo: check({ ...all('pbo max_pbo trials partitions combinations probability_of_loss degradation_slope', figure), logits: list(object({ hi: number, count: number }), 10_000) }),
    deflated_sharpe: check(all('sharpe_annualized deflated_sharpe min_deflated_sharpe p_value max_p_value expected_max_sharpe skewness kurtosis trials observations', figure)),
    cost_stress: check({ scenarios: list(object({ cost_multiplier: number, latency_bars: number, gated: flag, profitable: flag, total_return: figure, sharpe: figure, max_drawdown: figure }), 1_000) }),
    sensitivity: check({ mode: text, points: list(object({ moves: record(number), sharpe: figure, drop: figure }), 100_000), ...all('base_sharpe worst_drop max_drop', figure) }),
    monte_carlo: check({ ...all('paths trades max_drawdown_p99 ruin_drawdown max_ruin_probability', figure), bootstrap: distribution, reshuffle: distribution }),
  }),
  failed: list(text, 6),
  passed: flag,
});

const PAYLOAD = object({
  issued_at: time,
  request: text,
  data: object({ ...all('symbol venue asset_class timeframe snapshot_file snapshot_sha256', text), bars: number, first_ts: time, last_ts: time }),
  strategy: object({ name: text, strategy_hash: text }),
  failed: list(text, 6),
  passed: flag,
});

/** What `pipeline.json` holds of what the viewer shows. */
export interface PipelineFile {
  request: string;
  plan: AgentPlan;
  steps: StepRecord[];
  data: DataSummary;
  detection: Detection;
  strategy: { name: string; strategy_hash: string; rules: string[]; config: BacktestConfig };
  metrics: Metrics;
  heatmap: Heatmap | null;
}

function read(name: string, json: string, shape: Shape): unknown {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new Error(`${name} is not JSON`);
  }
  const wrong = shape(value, '');
  if (wrong !== null) throw new Error(`${name}: ${wrong}`);
  return value;
}

export const readPipeline = (json: string): PipelineFile => read('pipeline.json', json, PIPELINE) as PipelineFile;
export const readReport = (json: string): ValidationReport => read('validation.json', json, REPORT) as ValidationReport;
/** Whether a signed text says what a certificate has to. Whoever signs may sign anything. */
export function checkPayload(payload: CertifiedPayload): void {
  const wrong = PAYLOAD(payload, '');
  if (wrong !== null) throw new Error(`the signed text: ${wrong}`);
}

/** The curves of `equity.csv`. */
export function readCurves(csv: string): { ts: number[]; equity: number[]; drawdown: number[] } {
  const curves = { ts: [] as number[], equity: [] as number[], drawdown: [] as number[] };
  csv.split('\n').forEach((line, i) => {
    if (i === 0 || line.trim() === '') return;
    const [ms, equity, drawdown] = line.split(',').slice(1).map(Number);
    if (time(ms, '') !== null || !Number.isFinite(equity) || !Number.isFinite(drawdown)) throw new Error(`equity.csv: line ${i + 1} is not a time with its equity and drawdown`);
    curves.ts.push(ms as number);
    curves.equity.push(equity as number);
    curves.drawdown.push(drawdown as number);
  });
  return curves;
}
