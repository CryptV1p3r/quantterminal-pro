import type { NormalizedBar } from '@quantterminal/sdk';
import { ChevronDown, ChevronUp, MousePointerClick, Pause, Play, StepBack, StepForward } from 'lucide-react';
import { useEffect, useState } from 'react';

import { localInput, zonedTime } from '../shell/zonedTime.ts';
import { cn } from '../ui/cn.ts';
import { formatNumber, formatTime } from '../ui/format.ts';
import { onPhone } from '../ui/phone.ts';
import { SPEEDS, type OrderSide, type OrderType, type RecordedTrade, type ReplayMode } from './engine.ts';
import { randomStart, startAfterBar, startAtDate } from './start.ts';
import type { ReplayControls } from './useReplay.ts';

/** The pane a replay would run in. */
export interface ReplayTarget {
  paneId: string;
  key: string;
  bars: readonly NormalizedBar[];
}

interface ReplayPanelProps {
  replay: ReplayControls;
  target: ReplayTarget | null;
  /** Time zone of the chart, for the start date. */
  timeZone: string;
  /** Recorded trades for the bars from `start`, grouped by bar index, where the lake has them. */
  loadTrades?: (bars: readonly NormalizedBar[], start: number) => Promise<ReadonlyMap<number, readonly RecordedTrade[]>>;
}

const input = 'h-7 w-24 rounded-lg bg-panel-raised px-2';
const select = 'h-7 rounded-lg bg-panel-raised px-2';
const button = 'inline-flex h-7 items-center gap-1.5 rounded-lg bg-panel-raised px-2.5 hover:bg-panel-hover disabled:opacity-40';
/** The buttons that move a replay: only their icons on a phone, each as wide as a thumb. */
const STEP = 'phone:min-w-12 phone:justify-center';
const primary = 'inline-flex h-7 items-center gap-1.5 rounded-lg bg-ink px-3 font-medium text-canvas hover:bg-accent-strong disabled:opacity-40';

const pnlTone = (value: number) => (value > 0 ? 'text-up' : value < 0 ? 'text-down' : undefined);
const parseOptional = (text: string): number | undefined => (text.trim() === '' ? undefined : Number(text));

/** Bar replay: pick a start, step or play the bars back, and trade them on a paper account. */
export function ReplayPanel({ replay, target, timeZone, loadTrades }: ReplayPanelProps) {
  const bars = target?.bars ?? [];
  const [startBar, setStartBar] = useState(() => Math.max(1, Math.floor(bars.length / 2)));
  const [mode, setMode] = useState<ReplayMode>('bar');
  const [feeBps, setFeeBps] = useState('2');
  const [slippageBps, setSlippageBps] = useState('1');
  const [qty, setQty] = useState('1');
  const [orderType, setOrderType] = useState<OrderType>('market');
  const [price, setPrice] = useState('');
  const [takeProfit, setTakeProfit] = useState('');
  const [stopLoss, setStopLoss] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  /** A phone shows what moves the replay, and the rest when asked, so that the chart keeps its room. */
  const [all, setAll] = useState(!onPhone());

  useEffect(() => {
    setStartBar((s) => Math.min(Math.max(1, s), Math.max(1, bars.length - 1)));
  }, [bars.length]);

  const { session, snapshot, setPicking, onPicked } = replay;

  // Opening the replay lets the first click on the chart choose the bar, and closing it gives the chart back.
  const running = session !== null;
  useEffect(() => {
    if (!running) setPicking(true);
    return () => setPicking(false);
    // Only on opening: leaving a replay does not start choosing the next one.
  }, []);
  useEffect(() => {
    onPicked.current = (time) => void start(startAfterBar(bars, time));
    return () => {
      onPicked.current = null;
    };
  });

  async function start(from: number) {
    if (target === null || bars.length < 2 || starting) return;
    setStartBar(from);
    setStarting(true);
    setError(null);
    try {
      const recorded = loadTrades === undefined ? undefined : await loadTrades(bars, from);
      replay.start({
        bars,
        start: from,
        paneId: target.paneId,
        key: target.key,
        mode,
        costs: { feeRate: Number(feeBps) / 10_000, slippageBps: Number(slippageBps) },
        ...(recorded === undefined ? {} : { recorded }),
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setStarting(false);
    }
  }

  function submit(side: OrderSide) {
    const tp = parseOptional(takeProfit);
    const sl = parseOptional(stopLoss);
    const limitPrice = parseOptional(price);
    const refused = replay.place({
      side,
      type: orderType,
      qty: Number(qty),
      ...(orderType === 'market' || limitPrice === undefined ? {} : { price: limitPrice }),
      ...(tp === undefined ? {} : { takeProfit: tp }),
      ...(sl === undefined ? {} : { stopLoss: sl }),
    });
    setError(refused);
  }

  if (session === null || snapshot === null) {
    const startTime = bars[startBar]?.ts_open;
    const [first, last] = [bars[0]?.ts_open, bars.at(-1)?.ts_open];
    if (target === null || first === undefined || last === undefined || bars.length < 2) {
      return (
        <div data-testid="replay-panel" className="p-3 text-[13px] text-ink-muted">
          Load bars into the active chart to replay them.
        </div>
      );
    }
    return (
      <div data-testid="replay-panel" className="flex flex-col gap-3 p-3 text-[13px]">
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" data-testid="replay-pick" aria-pressed={replay.picking} className={cn(button, replay.picking && 'bg-edge-strong')} disabled={starting} onClick={() => setPicking(!replay.picking)}>
            <MousePointerClick className="size-3.5" />
            {!replay.picking ? 'Pick a bar on the chart' : onPhone() ? 'Tap a bar on the chart' : 'Click a bar on the chart'}
          </button>
          <button type="button" data-testid="replay-first" className={button} disabled={starting} onClick={() => void start(1)}>
            First bar
          </button>
          <button type="button" data-testid="replay-random" className={button} disabled={starting} onClick={() => void start(randomStart(bars.length, Math.random()))}>
            Random bar
          </button>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <label className="flex items-center gap-2">
            Start at
            <input
              data-testid="replay-date"
              type="datetime-local"
              className="tnum h-7 rounded-lg bg-panel-raised px-2"
              value={startTime === undefined ? '' : localInput(startTime, timeZone)}
              min={localInput(first, timeZone)}
              max={localInput(last, timeZone)}
              onChange={(e) => {
                const time = zonedTime(e.target.value, timeZone);
                if (time !== null) setStartBar(startAtDate(bars, time));
              }}
            />
          </label>
          <input
            data-testid="replay-start-bar"
            aria-label="Bar to start at"
            type="range"
            min={1}
            max={bars.length - 1}
            value={startBar}
            onChange={(e) => setStartBar(Number(e.target.value))}
            className="w-64 phone:w-full"
          />
          <span className="tnum text-ink-muted phone:mr-auto">
            Bar {formatNumber(startBar + 1, 0)} of {formatNumber(bars.length, 0)}
          </span>
          <button type="button" data-testid="replay-start" className={primary} disabled={starting} onClick={() => void start(startBar)}>
            Start replay
          </button>
        </div>
        <div className="flex flex-wrap items-center gap-3 text-ink-muted">
          <label className="flex items-center gap-1.5">
            Step
            <select data-testid="replay-mode" className={cn(select, 'text-ink')} value={mode} onChange={(e) => setMode(e.target.value as ReplayMode)}>
              <option value="bar">Bar by bar</option>
              <option value="tick">Tick by tick</option>
            </select>
          </label>
          <label className="flex items-center gap-1.5">
            Fee (bps)
            <input data-testid="replay-fee" className={cn(input, 'w-14 text-ink')} value={feeBps} onChange={(e) => setFeeBps(e.target.value)} />
          </label>
          <label className="flex items-center gap-1.5">
            Slippage (bps)
            <input data-testid="replay-slippage" className={cn(input, 'w-14 text-ink')} value={slippageBps} onChange={(e) => setSlippageBps(e.target.value)} />
          </label>
        </div>
        {error !== null && <span className="text-down">{error}</span>}
      </div>
    );
  }

  const { account } = snapshot;
  const working = snapshot.orders.filter((o) => o.state === 'working');
  return (
    <div data-testid="replay-panel" className="flex flex-col gap-2 p-3 text-[13px]">
      <div className="flex flex-wrap items-center gap-2 phone:pr-11">
        <button type="button" data-testid="replay-back" title="One step back (Shift+←)" className={cn(button, STEP)} disabled={snapshot.position === 0} onClick={replay.stepBack}>
          <StepBack className="size-3.5 phone:size-5" />
          <span className="phone:sr-only">Back</span>
        </button>
        <button type="button" data-testid="replay-play" title="Play or pause (Shift+↓)" className={cn(button, STEP)} disabled={snapshot.done} onClick={replay.togglePlay}>
          {replay.playing ? <Pause className="size-3.5 phone:size-5" /> : <Play className="size-3.5 phone:size-5" />}
          <span className="phone:sr-only">{replay.playing ? 'Pause' : 'Play'}</span>
        </button>
        <button type="button" data-testid="replay-forward" title="One step forward (Shift+→)" className={cn(button, STEP)} disabled={snapshot.done} onClick={replay.stepForward}>
          <StepForward className="size-3.5 phone:size-5" />
          <span className="phone:sr-only">Forward</span>
        </button>
        <select
          data-testid="replay-speed"
          aria-label="Playback speed"
          className={select}
          value={replay.speed}
          onChange={(e) => replay.setSpeed(Number(e.target.value))}
        >
          {SPEEDS.map((s) => (
            <option key={s} value={s}>
              {s}×
            </option>
          ))}
        </select>
        <select
          data-testid="replay-mode"
          aria-label="Step size"
          className={cn(select, 'phone:order-1', !all && 'hidden')}
          value={replay.mode}
          onChange={(e) => replay.setMode(e.target.value as ReplayMode)}
        >
          <option value="bar">Bar by bar</option>
          <option value="tick">Tick by tick</option>
        </select>
        <button type="button" data-testid="replay-more" aria-expanded={all} className={cn(button, 'hidden phone:inline-flex')} onClick={() => setAll(!all)}>
          Trade
          {all ? <ChevronDown className="size-4" /> : <ChevronUp className="size-4" />}
        </button>
        <span data-testid="replay-position" className={cn('tabular-nums text-ink-muted phone:order-1', !all && 'hidden')}>
          {formatTime(snapshot.time)}, bar {snapshot.barsRevealed} of {session.engine.bars.length - session.engine.start}, tick {snapshot.position} of {snapshot.total}, last{' '}
          {formatNumber(snapshot.price)}
        </span>
        <button
          type="button"
          data-testid="replay-elsewhere"
          className={cn(button, 'ml-auto phone:order-1 phone:ml-0', !all && 'hidden')}
          onClick={() => {
            replay.stop();
            setPicking(true);
          }}
        >
          Start elsewhere
        </button>
        <button type="button" data-testid="replay-stop" className={cn(button, 'phone:hidden')} onClick={replay.stop}>
          Exit replay
        </button>
      </div>
      <div className={cn('flex flex-wrap items-center gap-2', !all && 'hidden')}>
        <label className="flex items-center gap-1">
          Qty
          <input data-testid="replay-qty" className={input} value={qty} onChange={(e) => setQty(e.target.value)} />
        </label>
        <select
          data-testid="replay-order-type"
          aria-label="Order type"
          className={select}
          value={orderType}
          onChange={(e) => setOrderType(e.target.value as OrderType)}
        >
          <option value="market">Market</option>
          <option value="limit">Limit</option>
          <option value="stop">Stop</option>
        </select>
        <label className="flex items-center gap-1">
          Price
          <input
            data-testid="replay-price"
            className={input}
            disabled={orderType === 'market'}
            value={price}
            onChange={(e) => setPrice(e.target.value)}
          />
        </label>
        <label className="flex items-center gap-1">
          Take profit
          <input data-testid="replay-tp" className={input} value={takeProfit} onChange={(e) => setTakeProfit(e.target.value)} />
        </label>
        <label className="flex items-center gap-1">
          Stop loss
          <input data-testid="replay-sl" className={input} value={stopLoss} onChange={(e) => setStopLoss(e.target.value)} />
        </label>
        <button type="button" data-testid="replay-buy" className="h-7 rounded-lg bg-up px-3 font-medium text-canvas hover:bg-up/85 phone:min-w-24" onClick={() => submit('BUY')}>
          Buy
        </button>
        <button type="button" data-testid="replay-sell" className="h-7 rounded-lg bg-down px-3 font-medium text-canvas hover:bg-down/85 phone:min-w-24" onClick={() => submit('SELL')}>
          Sell
        </button>
        {error !== null && (
          <span data-testid="replay-error" className="text-down">
            {error}
          </span>
        )}
      </div>
      <div className={cn('flex flex-wrap gap-x-5 gap-y-1 tabular-nums', !all && 'hidden')}>
        <span>
          Position <b data-testid="replay-net">{formatNumber(account.netQty, 4)}</b>
        </span>
        <span>Avg {formatNumber(account.avgPrice)}</span>
        <span>
          Realized <b data-testid="replay-realized" className={pnlTone(account.realizedPnl)}>{formatNumber(account.realizedPnl)}</b>
        </span>
        <span>
          Unrealized <b className={pnlTone(account.unrealizedPnl)}>{formatNumber(account.unrealizedPnl)}</b>
        </span>
        <span>Fees {formatNumber(account.fees)}</span>
        <span>
          Equity <b data-testid="replay-equity">{formatNumber(account.equity)}</b>
        </span>
      </div>
      {all && snapshot.orders.length > 0 && (
      <div className="grid grid-cols-2 gap-6 phone:grid-cols-1 phone:gap-3 phone:overflow-x-auto phone:whitespace-nowrap phone:[&_:is(td,th)]:pr-3">
        <table className="w-full self-start text-left tabular-nums">
          <thead className="text-ink-muted">
            <tr>
              <th className="font-normal">Order</th>
              <th className="font-normal">Side</th>
              <th className="font-normal">Type</th>
              <th className="font-normal">Qty</th>
              <th className="font-normal">Price</th>
              <th className="font-normal">Bracket</th>
              <th className="font-normal">State</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {snapshot.orders.map((o) => (
              <tr key={o.order.id} data-testid="replay-order" data-state={o.state}>
                <td>{o.order.id}</td>
                <td className={o.order.side === 'BUY' ? 'text-up' : 'text-down'}>{o.order.side}</td>
                <td>{o.order.type}</td>
                <td>{o.order.qty}</td>
                <td>{o.order.type === 'market' ? 'market' : formatNumber(o.order.price)}</td>
                <td>
                  {o.exits.length === 0
                    ? [o.order.takeProfit, o.order.stopLoss].some((x) => x !== undefined)
                      ? `TP ${formatNumber(o.order.takeProfit)} / SL ${formatNumber(o.order.stopLoss)}`
                      : '—'
                    : o.exits.map((e) => `${e.role === 'take_profit' ? 'TP' : 'SL'} ${formatNumber(e.price)} ${e.state}`).join(' · ')}
                </td>
                <td>{o.state}</td>
                <td>
                  {o.state === 'working' && (
                    <button type="button" data-testid="replay-cancel" className="text-ink-muted hover:text-ink" onClick={() => replay.cancel(o.order.id)}>
                      Cancel
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <table className="w-full self-start text-left tabular-nums">
          <thead className="text-ink-muted">
            <tr>
              <th className="font-normal">Fill</th>
              <th className="font-normal">Time</th>
              <th className="font-normal">Side</th>
              <th className="font-normal">Qty</th>
              <th className="font-normal">Price</th>
              <th className="font-normal">Fee</th>
            </tr>
          </thead>
          <tbody>
            {snapshot.fills.map((f) => (
              <tr key={`${f.orderId}-${f.tick}`} data-testid="replay-fill" data-role={f.role}>
                <td>
                  {f.orderId} {f.role === 'entry' ? '' : f.role === 'take_profit' ? 'TP' : 'SL'}
                </td>
                <td>{formatTime(f.time)}</td>
                <td className={f.side === 'BUY' ? 'text-up' : 'text-down'}>{f.side}</td>
                <td>{f.qty}</td>
                <td>{formatNumber(f.price)}</td>
                <td>{formatNumber(f.fee)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      )}
      {all && working.length > 0 && <span className="text-ink-muted">{working.length === 1 ? 'The working order is a line on the chart.' : `${working.length} working orders are lines on the chart.`}</span>}
    </div>
  );
}
