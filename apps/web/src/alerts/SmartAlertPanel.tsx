import {
  TextSpanError,
  alertCompile,
  alertEvaluate,
  computeIndicator,
  type AlertEvaluation,
  type AlertNodeState,
  type AlertRule,
} from '@quantterminal/quant-wasm';
import type { NormalizedBar } from '@quantterminal/sdk';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { ChartMarker } from '../chart/ChartPane.tsx';
import { PairMark } from '../coins/PairMark.tsx';
import { toBarArrays } from '../indicators/series.ts';
import { useOms } from '../oms/session.tsx';
import { ConnectOms, useOmsReady } from '../ui/ConnectOms.tsx';
import { formatNumber, formatTime } from '../ui/format.ts';
import {
  armSmartAlert,
  createSmartAlert,
  deleteSmartAlert,
  listSmartAlerts,
  runSmartAlert,
  smartAlertEvents,
  smartEventText,
  type BracketAction,
  type SmartAlert,
  type SmartAlertEvent,
  type TargetRule,
} from './smartAlerts.ts';
import { pushSubscribed, pushSupported, subscribeToPush, unsubscribeFromPush } from './push.ts';
import { PALETTE } from '../ui/palette.ts';

export const EXAMPLE_RULE = 'alert me if BTC reclaims 68k with volume > 2x 20-bar average and funding is positive';

/** The series the builder previews on. */
export interface AlertTarget {
  paneId: string;
  key: string;
  bars: readonly NormalizedBar[];
}

/** What the OMS will watch: the market and interval the form is about. */
interface Market {
  symbol: string;
  venue: string;
  timeframe: string;
}

const marketText = (m: Market): string => `${m.symbol}@${m.venue} ${m.timeframe}`;

interface SmartAlertPanelProps {
  coreReady: boolean;
  target: AlertTarget | null;
  onMarkers: (paneId: string | null, markers: ChartMarker[]) => void;
}

const input = 'rounded-md bg-panel-raised px-2 py-0.5';
const button = 'rounded-md bg-panel-raised px-2 py-0.5 hover:bg-panel-hover disabled:opacity-40';
const POLL_MS = 3_000;

function Truth({ value }: { value: boolean | null }) {
  const [text, tone] = value === true ? ['true', 'bg-up/20 text-up'] : value === false ? ['false', 'bg-down/20 text-down'] : ['unknown', 'bg-panel-edge text-ink-muted'];
  return <span className={`rounded px-1 text-[12px] font-semibold ${tone}`}>{text}</span>;
}

/** The rule tree with each node's value on the last bar. */
function Tree({ node, depth = 0 }: { node: AlertNodeState; depth?: number }) {
  const composite = node.children !== undefined && node.children.length > 0;
  return (
    <li data-testid="alert-node" data-op={node.op} data-value={String(node.value)} className="flex flex-col gap-0.5">
      <div className="flex items-center gap-1.5" style={{ paddingLeft: depth * 14 }}>
        {composite ? (
          <span className="rounded bg-accent/15 px-1 font-mono text-[12px] font-semibold text-accent">{node.op}</span>
        ) : (
          <span className="font-mono text-[12px] text-ink-muted">{node.op}</span>
        )}
        <span className={composite ? 'text-ink-muted' : ''}>{node.label}</span>
        <Truth value={node.value} />
      </div>
      {composite && (
        <ul className="flex flex-col gap-0.5">
          {node.children?.map((child, i) => (
            <Tree key={i} node={child} depth={depth + 1} />
          ))}
        </ul>
      )}
    </li>
  );
}

function evaluate(rule: AlertRule, bars: readonly NormalizedBar[]): AlertEvaluation {
  const arrays = toBarArrays(bars);
  return alertEvaluate(rule, {
    ...arrays,
    tsOpenMs: bars.map((b) => b.ts_open),
    funding: bars.some((b) => b.funding_rate != null) ? bars.map((b) => b.funding_rate ?? Number.NaN) : null,
    openInterest: bars.some((b) => b.open_interest != null) ? bars.map((b) => b.open_interest ?? Number.NaN) : null,
  });
}

/** The bracket an action would send on `bars`' last close (as the OMS prices it). */
function preview(action: BracketAction, bars: readonly NormalizedBar[]): { entry: number; stop: number; targets: number[] } | null {
  const last = bars[bars.length - 1];
  if (last === undefined) return null;
  const sign = action.side === 'BUY' ? 1 : -1;
  const entry = action.entry_type === 'LIMIT' ? last.close * (1 - (sign * action.limit_offset_bps) / 10_000) : last.close;
  let distance: number;
  if (action.stop.kind === 'percent') {
    distance = (entry * action.stop.value) / 100;
  } else {
    const atr = computeIndicator('atr', { period: action.stop.atr_period ?? 14 }, toBarArrays(bars))[0]?.values;
    const value = atr?.[atr.length - 1];
    if (value === undefined || !Number.isFinite(value)) return null;
    distance = value * action.stop.value;
  }
  return { entry, stop: entry - sign * distance, targets: action.targets.map((t) => entry + sign * distance * t.r) };
}

function Span({ text, start, end }: { text: string; start: number; end: number }) {
  const chars = Array.from(text);
  return (
    <span className="font-mono">
      {chars.slice(0, start).join('')}
      <mark data-testid="alert-error-span" className="rounded bg-down/30 text-ink">
        {chars.slice(start, end).join('') || ' '}
      </mark>
      {chars.slice(end).join('')}
    </span>
  );
}

/**
 * Smart conditional alerts: an English rule compiled live to its AND / OR / NOT / SEQUENCE tree
 * and previewed on the active chart, then created on the OMS, which evaluates it as bars
 * arrive, notifies by webhook and Web Push, and, once armed with one click, sends the bracket
 * order template attached to it (Alert → Bracket).
 */
export function SmartAlertPanel({ coreReady, target, onMarkers }: SmartAlertPanelProps) {
  const oms = useOms().session.connection;
  const [text, setText] = useState(EXAMPLE_RULE);
  const [trigger, setTrigger] = useState<'edge' | 'every_bar'>('edge');
  const [cooldownMin, setCooldownMin] = useState(0);
  const [webhook, setWebhook] = useState(false);
  const [push, setPush] = useState(false);
  const [withBracket, setWithBracket] = useState(true);
  const [action, setAction] = useState<BracketAction>({
    account_id: 'paper',
    venue: 'paper',
    symbol: '',
    side: 'BUY',
    qty: 0.01,
    entry_type: 'MARKET',
    limit_offset_bps: 0,
    stop: { kind: 'percent', value: 1, atr_period: 14 },
    targets: [
      { r: 1, qty_fraction: 0.5 },
      { r: 2, qty_fraction: 0.5 },
    ],
    armed: true,
    max_fires: 1,
  });
  const [alerts, setAlerts] = useState<SmartAlert[]>([]);
  const [events, setEvents] = useState<SmartAlertEvent[]>([]);
  const [omsError, setOmsError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const lastSeq = useRef<number | null>(null);
  const [notified, setNotified] = useState(false);

  // The chart can change under the form (a chart room moves it, too). The form stays with the
  // market it was looked at with, and creates nothing for another one until the user takes it.
  const bar = target?.bars[0];
  const charted = useMemo((): Market | null => (bar === undefined ? null : { symbol: bar.symbol, venue: bar.venue, timeframe: bar.timeframe }), [bar?.symbol, bar?.venue, bar?.timeframe]);
  const [pinned, setPinned] = useState<Market | null>(null);
  const edited = useRef(false);
  const pin = () => setPinned((p) => p ?? charted);
  const market = pinned ?? charted;
  const moved = pinned !== null && charted !== null && marketText(pinned) !== marketText(charted);

  const chartSymbol = charted?.symbol ?? '';
  const symbol = action.symbol === '' ? (market?.symbol ?? '') : action.symbol;
  const timeframe = market?.timeframe ?? '1h';

  const compiled = useMemo((): { rule: AlertRule } | { error: string; span: [number, number] | null } | null => {
    if (!coreReady || text.trim() === '') return null;
    try {
      return { rule: alertCompile(text, timeframe) };
    } catch (error) {
      return error instanceof TextSpanError ? { error: error.message, span: [error.start, error.end] } : { error: String(error), span: null };
    }
  }, [coreReady, text, timeframe]);
  const rule = compiled !== null && 'rule' in compiled ? compiled.rule : null;

  const evaluation = useMemo(() => (rule === null || target === null || target.bars.length === 0 ? null : evaluate(rule, target.bars)), [rule, target]);
  const symbolMismatch = rule?.symbol != null && chartSymbol !== '' && !chartSymbol.toUpperCase().startsWith(rule.symbol.toUpperCase());

  useEffect(() => {
    if (target === null || evaluation === null) return;
    onMarkers(
      target.paneId,
      evaluation.fired_ts.map((time) => ({ time, position: 'aboveBar', shape: 'arrowDown', color: PALETTE.warn, text: 'alert' })),
    );
  }, [evaluation, target, onMarkers]);

  const fractions = action.targets.reduce((sum, t) => sum + t.qty_fraction, 0);
  const plan = useMemo(() => (target === null ? null : preview(action, target.bars)), [action, target]);
  const connected = useOmsReady();

  // What one session read is not for the next one: its lists go, and its late answers are dropped.
  const session = useRef(oms);
  session.current = oms;
  useEffect(() => {
    lastSeq.current = null;
    setAlerts([]);
    setEvents([]);
    setNote(null);
    setOmsError(null);
    let live = true;
    void pushSubscribed().then((on) => live && setNotified(on), () => undefined);
    return () => {
      live = false;
    };
  }, [oms]);

  const refresh = useCallback(async () => {
    if (!connected) return;
    try {
      const listed = await listSmartAlerts(oms);
      // The latest events come newest first; later pages (after a seq) oldest first.
      const fresh = await smartAlertEvents(oms, lastSeq.current);
      if (session.current !== oms) return;
      setAlerts(listed);
      if (fresh.length > 0) {
        const newestFirst = lastSeq.current === null ? fresh : [...fresh].reverse();
        lastSeq.current = Math.max(lastSeq.current ?? 0, ...fresh.map((e) => e.seq));
        setEvents((current) => [...newestFirst, ...current].slice(0, 100));
      }
      setOmsError(null);
    } catch (error) {
      if (session.current === oms) setOmsError(error instanceof Error ? error.message : String(error));
    }
  }, [oms, connected]);

  // Poll while signed in to the OMS (from the top bar's OMS menu).
  useEffect(() => {
    if (!connected) return undefined;
    void refresh();
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [refresh, connected]);

  const setTarget = (i: number, change: Partial<TargetRule>) =>
    setAction((a) => ({ ...a, targets: a.targets.map((t, j) => (j === i ? { ...t, ...change } : t)) }));

  const create = async () => {
    if (rule === null || market === null || moved) return;
    setBusy(true);
    setNote(null);
    try {
      const created = await createSmartAlert(oms, {
        text,
        ...market,
        trigger,
        cooldown_s: cooldownMin * 60,
        webhook,
        push,
        action: withBracket ? { ...action, symbol } : null,
      });
      if (session.current !== oms) return;
      setNote(
        `The OMS watches ${created.symbol}@${created.venue} ${created.timeframe}: ${created.explain}${
          created.action === null ? '.' : created.action.armed ? `, then sends a ${created.action.side} bracket on ${created.action.venue}.` : '; the bracket waits until you arm it.'
        }`,
      );
      edited.current = false;
      setPinned(null);
      await refresh();
    } catch (error) {
      if (session.current === oms) setOmsError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const act = async (run: () => Promise<unknown>) => {
    try {
      await run();
      await refresh();
    } catch (error) {
      if (session.current === oms) setOmsError(error instanceof Error ? error.message : String(error));
    }
  };

  const notifyHere = async (on: boolean) => {
    try {
      await (on ? subscribeToPush(oms, navigator.userAgent.slice(0, 90)) : unsubscribeFromPush(oms));
      if (session.current !== oms) return;
      setNotified(on);
      setNote(on ? 'This browser now receives push notifications from the OMS.' : 'This browser no longer receives push notifications from the OMS.');
    } catch (error) {
      if (session.current === oms) setOmsError(error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <div
      data-testid="alerts-panel"
      onPointerEnter={pin}
      onPointerLeave={() => {
        if (!edited.current) setPinned(null);
      }}
      onChange={() => {
        edited.current = true;
        pin();
      }}
      className="grid h-full grid-cols-1 content-start gap-4 overflow-auto p-3 text-xs @[640px]:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)]"
    >
      <section className="flex min-w-0 flex-col gap-2">
        <label className="flex flex-col gap-1">
          <span className="font-semibold">Rule in plain English</span>
          <textarea
            data-testid="alert-rule"
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={2}
            spellCheck={false}
            className={`${input} resize-y py-1 font-mono`}
          />
        </label>
        {compiled !== null && 'error' in compiled && (
          <div data-testid="alert-error" className="flex flex-col gap-1 rounded border border-down/60 p-2 text-down">
            <span>{compiled.error}</span>
            {compiled.span !== null && <Span text={text} start={compiled.span[0]} end={compiled.span[1]} />}
          </div>
        )}
        {rule !== null && (
          <div className="flex flex-col gap-1.5 rounded-md bg-panel-raised p-2">
            <div data-testid="alert-explain" className="font-mono text-[13px]">
              {rule.explain}
            </div>
            <div className="text-ink-muted">
              {rule.symbol === null ? 'No symbol in the rule: the chart’s.' : `Symbol ${rule.symbol}`}
              {rule.timeframe === null ? '' : `, ${rule.timeframe} chart`} · warms up over {rule.warm_up} bars · {rule.needs_derivatives ? 'needs funding / open interest' : 'price and volume only'}
            </div>
            {evaluation?.last != null ? (
              <ul data-testid="alert-tree" className="flex flex-col gap-0.5">
                <Tree node={evaluation.last} />
              </ul>
            ) : (
              <span className="text-ink-muted">Open bars on the chart to test the rule on the last bar.</span>
            )}
            {evaluation !== null && target !== null && (
              <div data-testid="alert-preview" className="text-ink-muted">
                On {target.key}: fires {evaluation.fired.length} time{evaluation.fired.length === 1 ? '' : 's'} over {evaluation.bars} bars
                {evaluation.fired_ts.length > 0 ? `, last ${formatTime(evaluation.fired_ts[evaluation.fired_ts.length - 1] ?? 0)}` : ''}
                {evaluation.fires_now ? ', and on the latest bar.' : '.'}
                {evaluation.missing.length > 0 && <span className="text-down"> The bars lack {evaluation.missing.join(', ')}: those conditions stay unknown.</span>}
                {symbolMismatch && <span className="text-down"> The rule names {rule.symbol}; the chart shows {chartSymbol}.</span>}
              </div>
            )}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-1">
            Fire
            <select value={trigger} onChange={(e) => setTrigger(e.target.value as 'edge' | 'every_bar')} className={input}>
              <option value="edge">when it turns true</option>
              <option value="every_bar">on every bar it holds</option>
            </select>
          </label>
          <label className="flex items-center gap-1">
            Cooldown
            <input type="number" min={0} value={cooldownMin} onChange={(e) => setCooldownMin(Math.max(0, Number(e.target.value)))} className={`${input} w-16`} />
            min
          </label>
          <label className="flex items-center gap-1">
            <input type="checkbox" checked={webhook} onChange={(e) => setWebhook(e.target.checked)} /> webhook
          </label>
          <label className="flex items-center gap-1">
            <input type="checkbox" checked={push} onChange={(e) => setPush(e.target.checked)} /> push
          </label>
        </div>
        <fieldset data-testid="bracket-form" className="flex min-w-0 flex-col gap-1.5 rounded-md bg-panel-raised p-2">
          <legend className="px-1">
            <label className="flex items-center gap-1 font-semibold">
              <input data-testid="bracket-enabled" type="checkbox" checked={withBracket} onChange={(e) => setWithBracket(e.target.checked)} />
              Alert → Bracket order
            </label>
          </legend>
          <div className={`grid grid-cols-[auto_minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-x-2 gap-y-1 phone:grid-cols-[auto_minmax(0,1fr)] phone:gap-y-2 ${withBracket ? '' : 'opacity-40'}`}>
            <span className="text-ink-muted">Account</span>
            <input value={action.account_id} onChange={(e) => setAction({ ...action, account_id: e.target.value })} className={`${input} w-full min-w-0`} />
            <span className="text-ink-muted">Venue</span>
            <input data-testid="bracket-venue" value={action.venue} onChange={(e) => setAction({ ...action, venue: e.target.value })} className={`${input} w-full min-w-0`} />
            <span className="text-ink-muted">Symbol</span>
            <input data-testid="bracket-symbol" value={symbol} placeholder="as the venue names it" onChange={(e) => setAction({ ...action, symbol: e.target.value })} className={`${input} w-full min-w-0`} />
            <span className="text-ink-muted">Side / qty</span>
            <span className="flex min-w-0 gap-1">
              <select data-testid="bracket-side" value={action.side} onChange={(e) => setAction({ ...action, side: e.target.value as 'BUY' | 'SELL' })} className={input}>
                <option value="BUY">Buy</option>
                <option value="SELL">Sell</option>
              </select>
              <input data-testid="bracket-qty" type="number" min={0} step="any" value={action.qty} onChange={(e) => setAction({ ...action, qty: Number(e.target.value) })} className={`${input} w-24 min-w-0 flex-1`} />
            </span>
            <span className="text-ink-muted">Entry</span>
            <span className="flex min-w-0 gap-1">
              <select value={action.entry_type} onChange={(e) => setAction({ ...action, entry_type: e.target.value as 'MARKET' | 'LIMIT' })} className={input}>
                <option value="MARKET">Market</option>
                <option value="LIMIT">Limit</option>
              </select>
              {action.entry_type === 'LIMIT' && (
                <input type="number" min={0} value={action.limit_offset_bps} title="bps better than the signal close" onChange={(e) => setAction({ ...action, limit_offset_bps: Number(e.target.value) })} className={`${input} w-16`} />
              )}
            </span>
            <span className="text-ink-muted">Stop</span>
            <span className="flex min-w-0 gap-1">
              <input data-testid="bracket-stop" type="number" min={0} step="any" value={action.stop.value} onChange={(e) => setAction({ ...action, stop: { ...action.stop, value: Number(e.target.value) } })} className={`${input} w-16`} />
              <select value={action.stop.kind} onChange={(e) => setAction({ ...action, stop: { ...action.stop, kind: e.target.value as 'percent' | 'atr' } })} className={input}>
                <option value="percent">% of entry</option>
                <option value="atr">× ATR(14)</option>
              </select>
            </span>
            <span className="text-ink-muted">Targets</span>
            <span className="col-span-3 flex flex-wrap items-center gap-1 phone:col-span-1">
              {action.targets.map((t, i) => (
                <span key={i} className="flex items-center gap-0.5 rounded-md bg-panel-raised px-1">
                  <input type="number" min={0} step="any" value={t.r} onChange={(e) => setTarget(i, { r: Number(e.target.value) })} className={`${input} w-14`} />R
                  <input type="number" min={0} max={100} value={Math.round(t.qty_fraction * 100)} onChange={(e) => setTarget(i, { qty_fraction: Number(e.target.value) / 100 })} className={`${input} w-14`} />%
                  <button type="button" className="px-1 text-ink-muted hover:text-down" aria-label="Remove target" disabled={action.targets.length === 1} onClick={() => setAction({ ...action, targets: action.targets.filter((_, j) => j !== i) })}>
                    ×
                  </button>
                </span>
              ))}
              <button type="button" className={button} disabled={action.targets.length >= 10} onClick={() => setAction({ ...action, targets: [...action.targets, { r: action.targets.length + 1, qty_fraction: 0 }] })}>
                + target
              </button>
              {Math.abs(fractions - 1) > 1e-9 && <span className="text-down">sizes add up to {Math.round(fractions * 100)}%, not 100%</span>}
            </span>
            <span className="text-ink-muted">Fires</span>
            <span className="col-span-3 flex items-center gap-2 phone:col-span-1 phone:flex-wrap">
              <input type="number" min={1} value={action.max_fires} onChange={(e) => setAction({ ...action, max_fires: Math.max(1, Math.round(Number(e.target.value))) })} className={`${input} w-14`} />
              bracket{action.max_fires === 1 ? '' : 's'}, then disarm
              <label className="flex items-center gap-1">
                <input data-testid="bracket-arm" type="checkbox" checked={action.armed} onChange={(e) => setAction({ ...action, armed: e.target.checked })} /> armed on creation
              </label>
            </span>
          </div>
          {withBracket && plan !== null && (
            <div data-testid="bracket-preview" className="text-ink-muted">
              On the latest close: {action.side === 'BUY' ? 'buy' : 'sell'} {formatNumber(action.qty, 4)} {symbol} at {formatNumber(plan.entry, 2)}, stop {formatNumber(plan.stop, 2)}, targets{' '}
              {plan.targets.map((p) => formatNumber(p, 2)).join(' / ')}. Live venues need the OMS’s <code>live_actions</code>; strategies pass the graduation lock.
            </div>
          )}
        </fieldset>
      </section>
      <section className="flex min-w-0 flex-col gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-semibold">OMS</span>
          <button
            type="button"
            data-testid="alert-create"
            className="rounded-md px-2 py-1 bg-ink font-medium text-canvas hover:bg-ink/85 disabled:opacity-40"
            disabled={busy || rule === null || target === null || moved || !connected || (withBracket && (Math.abs(fractions - 1) > 1e-9 || symbol === '' || action.qty <= 0))}
            onClick={() => void create()}
          >
            Create on OMS
          </button>
          <button type="button" data-testid="alerts-refresh" className={button} disabled={!connected} onClick={() => void refresh()}>
            Refresh
          </button>
          {pushSupported() && (
            <button
              type="button"
              className={button}
              disabled={!connected}
              onClick={() => void notifyHere(!notified)}
            >
              {notified ? 'Stop notifying this browser' : 'Notify this browser'}
            </button>
          )}
        </div>
        {moved && (
          <div data-testid="alert-moved" className="flex flex-wrap items-center gap-2 text-warn">
            The chart changed to {marketText(charted)}. This alert is for {marketText(pinned)}.
            <button type="button" data-testid="alert-take-chart" className={button} onClick={() => setPinned(charted)}>
              Use {marketText(charted)}
            </button>
          </div>
        )}
        {!connected && <ConnectOms panel="alerts">Sign in to the OMS to run alerts on the server and arm brackets.</ConnectOms>}
        {note !== null && (
          <div data-testid="alert-note" className="text-accent">
            {note}
          </div>
        )}
        {omsError !== null && (
          <div data-testid="alerts-oms-error" className="text-down">
            {omsError}
          </div>
        )}
        <div className="flex flex-col gap-1">
          <span className="font-semibold">Alerts on the OMS ({alerts.length})</span>
          {alerts.map((a) => (
            <div key={a.alert_id} data-testid="smart-alert" data-armed={a.action?.armed ?? false} className="flex flex-col gap-1 rounded-md bg-panel-raised p-2">
              <div className="flex items-center justify-between gap-2">
                <span className="truncate font-semibold" title={a.text}>
                  {a.name}
                </span>
                <span className="flex shrink-0 items-center gap-1.5 text-ink-muted">
                  <PairMark instrument={`${a.symbol}@${a.venue}`} size={16} />
                  {a.symbol}@{a.venue} {a.timeframe}, fired {a.fired_count} times
                </span>
              </div>
              <span className="font-mono text-[13px] text-ink-muted">{a.explain}</span>
              <div className="flex flex-wrap items-center gap-1.5">
                {a.action === null ? (
                  <span className="text-ink-muted">notify only</span>
                ) : (
                  <>
                    <span className={a.action.armed ? 'font-semibold text-up' : 'text-ink-muted'}>
                      {a.action.armed ? 'ARMED' : 'disarmed'}: {a.action.side} {a.action.qty} {a.action.symbol} on {a.action.venue} ({a.action.fired ?? 0}/{a.action.max_fires} sent)
                    </span>
                    <button type="button" data-testid="smart-alert-arm" className={button} onClick={() => void act(() => armSmartAlert(oms, a.alert_id, !(a.action?.armed ?? false)))}>
                      {a.action.armed ? 'Disarm' : 'Arm'}
                    </button>
                  </>
                )}
                <button type="button" data-testid="smart-alert-run" className={button} onClick={() => void act(() => runSmartAlert(oms, a.alert_id))}>
                  Evaluate now
                </button>
                <button type="button" className={button} onClick={() => void act(() => deleteSmartAlert(oms, a.alert_id))}>
                  Delete
                </button>
                {a.last_error !== null && <span className="text-down">{a.last_error}</span>}
              </div>
            </div>
          ))}
        </div>
        <div className="flex flex-col gap-1">
          <span className="font-semibold">Events</span>
          {events.length === 0 && <span className="text-ink-muted">None yet.</span>}
          {events.map((e) => (
            <div key={e.seq} data-testid="smart-alert-event" data-kind={e.kind} data-action={e.action?.status ?? ''} className="flex flex-col rounded-md bg-panel-raised px-2 py-1">
              <span className={e.kind === 'error' ? 'text-down' : ''}>{smartEventText(e)}</span>
              <span className="text-[12px] text-ink-muted">
                {formatTime(e.ts)} UTC{e.bar_ts === null ? '' : ` · bar ${formatTime(e.bar_ts)}`}
                {e.action?.plan != null &&
                  ` · entry ${formatNumber(e.action.plan.entry_price, 2)}, stop ${formatNumber(e.action.plan.stop_price, 2)}, targets ${e.action.plan.target_prices.map((p) => formatNumber(p, 2)).join(' / ')}`}
              </span>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
