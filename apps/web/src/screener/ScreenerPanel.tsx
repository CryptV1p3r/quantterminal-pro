import { ScreenerCompileError, screenerCompile, type ScreenerPlan } from '@quantterminal/quant-wasm';
import { runScreen, type DataLake, type SqlRow } from '@quantterminal/sdk';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';

import { PairMark } from '../coins/PairMark.tsx';
import { venueLabel } from '../live/markets.ts';
import { useOms } from '../oms/session.tsx';
import { ConnectOms, useOmsReady } from '../ui/ConnectOms.tsx';
import { DEFAULT_INTERVAL_S, MIN_INTERVAL_S, eventText, formatValue, rowValues, splitAtSpan, type AlertTrigger, type ScreenOptions } from './alerts.ts';
import {
  OmsError,
  createOmsAlert,
  deleteOmsAlert,
  listOmsAlerts,
  omsAlertEvents,
  setOmsAlertEnabled,
  type OmsAlert,
  type OmsAlertEvent,
} from './omsAlerts.ts';
import type { ScreenerAlerts } from './useScreenerAlerts.ts';

interface Props {
  lake: DataLake | null;
  coreReady: boolean;
  alerts: ScreenerAlerts;
  /** Instruments the charts can show (`symbol@venue`). */
  instruments: readonly string[];
  onSelect: (instrument: string) => void;
}

const EXAMPLES = [
  'coins with volume spike > 3x 30-day average, RSI < 30, and positive funding',
  'US small-caps gapping up > 2% with pre-market volume > 500k',
  'top 10 perps on hyperliquid by funding with (rsi < 30 or rsi > 70)',
  'forex with atr 14 > 0.01 or rsi > 70 on the 4h chart',
  'forex, futures and options with change > 1%',
  'dex pairs with volume spike',
  'stocks within 3% of the 52 week high',
];
const TIMEFRAMES = ['', '1d', '4h', '1h', '15m', '5m', '1m'];

type Compiled = { plan: ScreenerPlan } | { error: string; span: [number, number] | null };
type Run = { rows: SqlRow[]; elapsedMs: number; totalMs: number; plan: ScreenerPlan; ranAt: number };

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const clock = (ms: number) => new Date(ms).toISOString().slice(11, 19);
const stamp = (ms: unknown) => (typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 16).replace('T', ' ') : '—');

function compile(query: string, options: ScreenOptions): Compiled | null {
  if (query.trim() === '') return null;
  try {
    return { plan: screenerCompile(query, options) };
  } catch (error) {
    return error instanceof ScreenerCompileError ? { error: error.message, span: [error.start, error.end] } : { error: message(error), span: null };
  }
}

/**
 * The universal screener: plain-English filters over crypto, equities, FX, futures, options and
 * DEX pairs, compiled by the Rust core to parameterized DuckDB SQL and scanned in the browser
 * lake. Any scan becomes a continuous background alert, in this browser or on the OMS server.
 */
export function ScreenerPanel({ lake, coreReady, alerts, instruments, onSelect }: Props) {
  const oms = useOms().session.connection;
  const omsReady = useOmsReady();
  const [query, setQuery] = useState(EXAMPLES[0] as string);
  const [timeframe, setTimeframe] = useState('');
  const [intraday, setIntraday] = useState('');
  const [run, setRun] = useState<Run | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [showSql, setShowSql] = useState(false);
  const [alertName, setAlertName] = useState('');
  const [trigger, setTrigger] = useState<AlertTrigger>('enter');
  const [intervalS, setIntervalS] = useState(DEFAULT_INTERVAL_S);
  const [webhook, setWebhook] = useState(false);
  const [alertNote, setAlertNote] = useState<string | null>(null);
  const [alertError, setAlertError] = useState<string | null>(null);
  const [omsAlerts, setOmsAlerts] = useState<OmsAlert[] | null>(null);
  const [omsEvents, setOmsEvents] = useState<OmsAlertEvent[]>([]);
  const [omsError, setOmsError] = useState<string | null>(null);
  const lastSeq = useRef<number | null>(null);

  const options = useMemo((): ScreenOptions => ({ ...(timeframe === '' ? {} : { timeframe }), ...(intraday === '' ? {} : { intraday_timeframe: intraday }) }), [timeframe, intraday]);
  const compiled = useMemo(() => (coreReady ? compile(query, options) : null), [coreReady, query, options]);
  const plan = compiled !== null && 'plan' in compiled ? compiled.plan : null;
  const chartable = useMemo(() => new Set(instruments), [instruments]);

  async function scan(event?: FormEvent) {
    event?.preventDefault();
    if (lake === null || plan === null) return;
    setBusy(true);
    setRunError(null);
    const began = performance.now();
    try {
      const fresh = screenerCompile(query, options);
      const result = await runScreen(lake.engine, fresh);
      setRun({ rows: result.rows, elapsedMs: result.elapsedMs, totalMs: performance.now() - began, plan: fresh, ranAt: Date.now() });
    } catch (error) {
      setRunError(message(error));
    } finally {
      setBusy(false);
    }
  }

  function alertHere() {
    setAlertError(null);
    try {
      const created = alerts.create({ name: alertName, query, options, trigger, intervalS });
      setAlertNote(`Alert “${created.name}” scans this browser's lake every ${created.intervalS} s.`);
      setAlertName('');
    } catch (error) {
      setAlertError(message(error));
    }
  }

  const refreshOms = useCallback(async () => {
    try {
      const [list, events] = await Promise.all([listOmsAlerts(oms), omsAlertEvents(oms, lastSeq.current)]);
      setOmsAlerts(list);
      if (events.length > 0) {
        const newestFirst = lastSeq.current === null ? events : [...events].reverse();
        lastSeq.current = Math.max(lastSeq.current ?? 0, ...events.map((e) => e.seq));
        setOmsEvents((old) => [...newestFirst, ...old].slice(0, 100));
      }
      setOmsError(null);
    } catch (error) {
      setOmsError(message(error));
    }
  }, [oms]);

  async function alertOnOms() {
    setAlertError(null);
    try {
      const created = await createOmsAlert(oms, { name: alertName, query, options, trigger, intervalS, webhook });
      setAlertNote(`The OMS scans “${created.name}” every ${created.interval_s} s${created.webhook ? ' and calls its webhook' : ''}.`);
      setAlertName('');
      await refreshOms();
    } catch (error) {
      setAlertError(error instanceof OmsError && error.span !== null ? `OMS compiler: ${error.message}` : message(error));
    }
  }

  // While the panel is open and the OMS has answered once, poll its alerts and events.
  const omsLive = omsAlerts !== null && omsReady;
  useEffect(() => {
    if (!omsLive) return;
    const timer = window.setInterval(() => void refreshOms(), 10_000);
    return () => window.clearInterval(timer);
  }, [omsLive, refreshOms]);

  const columns = run?.plan.columns ?? [];
  const highlighted = compiled !== null && 'error' in compiled && compiled.span !== null ? splitAtSpan(query, compiled.span[0], compiled.span[1]) : null;

  return (
    <div data-testid="screener-panel" className="grid h-full min-h-0 grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)] gap-3 p-3 text-xs phone:grid-cols-1 phone:content-start phone:gap-6 phone:overflow-auto">
      <section className="flex min-h-0 min-w-0 flex-col gap-2 overflow-auto pr-1 phone:min-h-auto phone:gap-3 phone:overflow-visible phone:pr-0">
        <form className="flex items-center gap-2 phone:flex-wrap" onSubmit={scan}>
          <input
            data-testid="screener-query"
            aria-label="Screen in plain English"
            className="min-w-0 flex-1 rounded-md bg-panel-raised px-2 py-1 text-sm phone:flex-none phone:basis-full"
            value={query}
            spellCheck={false}
            onChange={(e) => setQuery(e.target.value)}
          />
          <select data-testid="screener-timeframe" aria-label="Bar timeframe" className="rounded-md bg-panel-raised px-1 py-1 phone:min-w-0 phone:flex-1" value={timeframe} onChange={(e) => setTimeframe(e.target.value)}>
            {TIMEFRAMES.map((tf) => (
              <option key={tf} value={tf}>
                {tf === '' ? 'Bars: auto' : `Bars: ${tf}`}
              </option>
            ))}
          </select>
          <select data-testid="screener-intraday" aria-label="Intraday timeframe" className="rounded-md bg-panel-raised px-1 py-1 phone:min-w-0 phone:flex-1" value={intraday} onChange={(e) => setIntraday(e.target.value)}>
            {TIMEFRAMES.filter((tf) => tf !== '1d').map((tf) => (
              <option key={tf} value={tf}>
                {tf === '' ? 'Intraday: auto' : `Intraday: ${tf}`}
              </option>
            ))}
          </select>
          <button
            type="submit"
            data-testid="screener-run"
            className="rounded-md px-3 py-1 bg-ink font-medium text-canvas hover:bg-ink/85 disabled:opacity-50"
            disabled={lake === null || plan === null || busy}
          >
            {busy ? 'Scanning…' : 'Scan'}
          </button>
        </form>
        <div className="no-scrollbar flex flex-wrap gap-1 phone:-mx-3 phone:flex-nowrap phone:gap-2 phone:overflow-x-auto phone:px-3">
          {EXAMPLES.map((ex) => (
            <button key={ex} type="button" data-testid="screener-example" className="rounded-md bg-panel-raised px-1.5 py-0.5 text-ink-muted hover:bg-panel-hover phone:shrink-0 phone:rounded-full phone:px-4" onClick={() => setQuery(ex)}>
              {ex}
            </button>
          ))}
        </div>
        {!coreReady && <div className="text-ink-muted">Loading the compiler…</div>}
        {compiled !== null && 'error' in compiled && (
          <div data-testid="screener-error" className="rounded border border-down/50 p-2">
            {highlighted !== null && (
              <div className="mb-1 font-mono text-ink">
                {highlighted[0]}
                <mark data-testid="screener-error-span" className="rounded bg-down/30 px-0.5 text-ink">
                  {highlighted[1] === '' ? '␣' : highlighted[1]}
                </mark>
                {highlighted[2]}
              </div>
            )}
            <div className="text-down">{compiled.error}</div>
          </div>
        )}
        {plan !== null && (
          <div className="rounded-md bg-panel-raised p-2">
            <ul data-testid="screener-explain" className="space-y-0.5">
              {plan.explain.map((line) => (
                <li key={line} className="text-ink">
                  · {line}
                </li>
              ))}
            </ul>
            <button type="button" data-testid="screener-sql-toggle" className="mt-1 text-ink-muted hover:text-ink" onClick={() => setShowSql(!showSql)}>
              {showSql ? 'Hide SQL' : `Show SQL (${plan.tables.join(', ')})`}
            </button>
            {showSql && (
              <pre data-testid="screener-sql" className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap rounded bg-panel p-2 font-mono text-[13px] text-ink-muted">
                {plan.sql}
              </pre>
            )}
          </div>
        )}
        <div className="flex items-center gap-3 text-ink-muted">
          {run !== null && (
            <span data-testid="screener-timing" data-ms={run.elapsedMs.toFixed(3)} data-rows={run.rows.length}>
              {run.rows.length} matches · scan {run.elapsedMs.toFixed(1)} ms (with session anchors {run.totalMs.toFixed(1)} ms) · {clock(run.ranAt)} UTC
            </span>
          )}
          {runError !== null && (
            <span data-testid="screener-run-error" className="text-down">
              {runError}
            </span>
          )}
        </div>
        <div className="min-h-0 overflow-auto">
          {run !== null && run.rows.length > 0 && (
            <table data-testid="screener-results" className="w-full border-collapse text-right tabular-nums">
              <thead className="sticky top-0 z-10 bg-panel-raised text-ink-muted">
                <tr className="text-[12px] text-ink-faint">
                  <th colSpan={4} className="border-b border-panel-edge px-2 pt-1 pb-0.5 text-left font-medium">
                    Instrument
                  </th>
                  {columns.length > 0 && (
                    <th colSpan={columns.length} className="border-b border-l border-panel-edge px-2 pt-1 pb-0.5 text-right font-medium">
                      Matched on
                    </th>
                  )}
                </tr>
                <tr>
                  <th className="px-2 py-1 text-left font-normal">Symbol</th>
                  <th className="px-2 py-1 text-left font-normal">Venue</th>
                  <th className="px-2 py-1 text-left font-normal">Class</th>
                  <th className="px-2 py-1 font-normal">Bar (UTC)</th>
                  {columns.map((c, i) => (
                    <th key={c.name} className={`px-2 py-1 font-normal whitespace-nowrap ${i === 0 ? 'border-l border-panel-edge' : ''}`}>
                      {c.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {run.rows.map((row) => {
                  const instrument = `${String(row.symbol)}@${String(row.venue)}`;
                  const canChart = chartable.has(instrument);
                  return (
                    <tr
                      key={instrument}
                      data-testid="screener-row"
                      data-symbol={String(row.symbol)}
                      className={`border-t border-panel-edge ${canChart ? 'cursor-pointer hover:bg-panel-hover' : ''}`}
                      title={canChart ? 'Show on the active chart' : undefined}
                      onClick={() => canChart && onSelect(instrument)}
                    >
                      <td className="px-2 py-1 text-left text-ink">
                        <span className="flex items-center gap-1.5">
                          <PairMark instrument={instrument} size={16} />
                          {String(row.symbol)}
                        </span>
                      </td>
                      <td className="px-2 py-0.5 text-left whitespace-nowrap text-ink-muted">{venueLabel(String(row.venue))}</td>
                      <td className="px-2 py-0.5 text-left text-ink-muted">{String(row.asset_class)}</td>
                      <td className="px-2 py-0.5 whitespace-nowrap text-ink-muted">{stamp(row.ts_ms)}</td>
                      {rowValues(row, columns).map((v, i) => (
                        <td key={columns[i]?.name ?? i} data-column={columns[i]?.name} className={`px-2 py-0.5 ${v === '—' ? 'text-ink-faint' : 'text-ink'} ${i === 0 ? 'border-l border-panel-edge' : ''}`}>
                          {v}
                        </td>
                      ))}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
          {run !== null && run.rows.length === 0 && <div className="p-2 text-ink-muted">Nothing in the lake matches.</div>}
        </div>
      </section>

      <section className="flex min-h-0 min-w-0 flex-col gap-2 overflow-auto border-l border-panel-edge pl-3 phone:min-h-auto phone:gap-3 phone:overflow-visible phone:border-l-0 phone:pl-0">
        <h3 className="font-semibold text-ink">Alert on this scan</h3>
        <div className="flex flex-wrap items-center gap-2 text-ink-muted">
          <input
            data-testid="screener-alert-name"
            aria-label="Alert name"
            placeholder="Name (optional)"
            className="w-36 rounded-md bg-panel-raised px-1 py-0.5 text-ink"
            value={alertName}
            onChange={(e) => setAlertName(e.target.value)}
          />
          <select data-testid="screener-alert-trigger" aria-label="Fire" className="rounded-md bg-panel-raised px-1 py-0.5 text-ink" value={trigger} onChange={(e) => setTrigger(e.target.value as AlertTrigger)}>
            <option value="enter">when a symbol enters</option>
            <option value="every">on every scan with matches</option>
          </select>
          <label className="flex items-center gap-1">
            every
            <input
              data-testid="screener-alert-interval"
              type="number"
              min={MIN_INTERVAL_S}
              className="w-14 rounded-md bg-panel-raised px-1 py-0.5 text-ink"
              value={intervalS}
              onChange={(e) => setIntervalS(Math.max(MIN_INTERVAL_S, Number(e.target.value) || MIN_INTERVAL_S))}
            />
            s
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="screener-alert-local"
            className="rounded-md px-2 py-0.5 bg-ink font-medium text-canvas hover:bg-ink/85 disabled:opacity-50"
            disabled={plan === null || lake === null}
            onClick={alertHere}
          >
            Alert in this browser
          </button>
          <button
            type="button"
            data-testid="screener-alert-oms"
            className="rounded-md bg-panel-raised px-2 py-0.5 hover:bg-panel-hover disabled:opacity-50"
            disabled={plan === null || !omsReady}
            title={omsReady ? '' : 'Connect the OMS first'}
            onClick={() => void alertOnOms()}
          >
            Alert on the OMS
          </button>
          <label className="flex items-center gap-1 text-ink-muted">
            <input type="checkbox" data-testid="screener-alert-webhook" checked={webhook} onChange={(e) => setWebhook(e.target.checked)} />
            OMS webhook
          </label>
        </div>
        {omsReady ? (
          <div className="flex flex-wrap items-center gap-1 text-ink-muted">
            <button type="button" data-testid="screener-oms-refresh" className="rounded-md bg-panel-raised px-2 py-0.5 hover:bg-panel-hover" onClick={() => void refreshOms()}>
              Load OMS alerts
            </button>
          </div>
        ) : (
          <ConnectOms panel="screener">Sign in to the OMS to run alerts on the server as well as in this browser.</ConnectOms>
        )}
        {alertNote !== null && (
          <div data-testid="screener-alert-note" className="text-ink-muted">
            {alertNote}
          </div>
        )}
        {alertError !== null && (
          <div data-testid="screener-alert-error" className="text-down">
            {alertError}
          </div>
        )}
        {omsError !== null && (
          <div data-testid="screener-oms-error" className="text-down">
            {omsError}
          </div>
        )}

        <h3 className="mt-1 font-semibold text-ink">Background alerts</h3>
        <ul className="space-y-1">
          {alerts.alerts.map((a) => {
            const state = alerts.states.get(a.id);
            return (
              <li key={a.id} data-testid="screener-alert" data-enabled={a.enabled} className="rounded-md bg-panel-raised p-1.5">
                <div className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-ink" title={a.query}>
                    {a.name}
                  </span>
                  <span className="text-ink-muted">browser · {a.intervalS} s</span>
                  <button type="button" className="text-ink-muted hover:text-ink" onClick={() => alerts.runNow(a.id)}>
                    Scan now
                  </button>
                  <button type="button" className="text-ink-muted hover:text-ink" onClick={() => alerts.setEnabled(a.id, !a.enabled)}>
                    {a.enabled ? 'Pause' : 'Resume'}
                  </button>
                  <button type="button" data-testid="screener-alert-delete" className="text-ink-muted hover:text-down" onClick={() => alerts.remove(a.id)}>
                    Delete
                  </button>
                </div>
                <div className="text-ink-muted" data-testid="screener-alert-state">
                  {alerts.running === a.id
                    ? 'scanning…'
                    : state === undefined || state.lastRunAt === null
                      ? 'waiting for the first scan'
                      : state.lastError !== null
                        ? `failing: ${state.lastError}`
                        : `${state.lastMatches ?? 0} matches at ${clock(state.lastRunAt)} UTC · ${(state.lastElapsedMs ?? 0).toFixed(1)} ms`}
                </div>
              </li>
            );
          })}
          {(omsAlerts ?? []).map((a) => (
            <li key={a.alert_id} data-testid="oms-alert" className="rounded-md bg-panel-raised p-1.5">
              <div className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate text-ink" title={a.query}>
                  {a.name}
                </span>
                <span className="text-ink-muted">
                  OMS · {a.interval_s} s{a.webhook ? ' · webhook' : ''}
                </span>
                <button
                  type="button"
                  className="text-ink-muted hover:text-ink"
                  onClick={() =>
                    void setOmsAlertEnabled(oms, a.alert_id, !a.enabled)
                      .then(refreshOms)
                      .catch((e: unknown) => setOmsError(message(e)))
                  }
                >
                  {a.enabled ? 'Pause' : 'Resume'}
                </button>
                <button
                  type="button"
                  className="text-ink-muted hover:text-down"
                  onClick={() =>
                    void deleteOmsAlert(oms, a.alert_id)
                      .then(refreshOms)
                      .catch((e: unknown) => setOmsError(message(e)))
                  }
                >
                  Delete
                </button>
              </div>
              <div className="text-ink-muted">
                {a.last_run_at === null
                  ? 'waiting for the first scan'
                  : a.last_error !== null
                    ? `failing: ${a.last_error}`
                    : `${a.last_matches ?? 0} matches at ${clock(a.last_run_at)} UTC`}
              </div>
            </li>
          ))}
          {alerts.alerts.length === 0 && (omsAlerts ?? []).length === 0 && <li className="text-ink-muted">No alerts yet. Scan a query, then alert on it.</li>}
        </ul>

        <div className="mt-1 flex items-center justify-between">
          <h3 className="font-semibold text-ink">Alert log</h3>
          {alerts.events.length > 0 && (
            <button type="button" className="text-ink-muted hover:text-ink" onClick={alerts.clearEvents}>
              Clear
            </button>
          )}
        </div>
        <ul data-testid="screener-alert-log" className="space-y-0.5">
          {alerts.events.map((e) => (
            <li key={`b${e.seq}`} data-testid="screener-alert-event" data-kind={e.kind} className={e.kind === 'error' ? 'text-down' : 'text-ink'}>
              <span className="text-ink-muted">{clock(e.ts)}</span> {eventText(e)}
              {e.kind === 'triggered' && e.entered[0] !== undefined && run !== null && (
                <span className="text-ink-muted"> {run.plan.columns[0] === undefined ? '' : `· ${run.plan.columns[0].label} ${formatValue(e.entered[0][run.plan.columns[0].name], run.plan.columns[0].unit)}`}</span>
              )}
            </li>
          ))}
          {omsEvents.map((e) => (
            <li key={`o${e.seq}`} data-testid="oms-alert-event" data-kind={e.kind} className={e.kind === 'error' ? 'text-down' : 'text-ink'}>
              <span className="text-ink-muted">{clock(e.ts)} OMS</span>{' '}
              {e.kind === 'error'
                ? `${e.name}: scan failed: ${e.error ?? ''}`
                : e.kind === 'recovered'
                  ? `${e.name}: scanning again`
                  : `${e.name}: ${e.entered.map((r) => String(r.symbol)).slice(0, 5).join(', ')}${e.entered_count > 5 ? ` and ${e.entered_count - 5} more` : ''}`}
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
