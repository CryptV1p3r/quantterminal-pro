import type { NormalizedBar } from '@quantterminal/sdk';
import { useEffect, useState } from 'react';

import { formatNumber, formatTime } from '../ui/format.ts';
import { SPEEDS, type OrderSide, type OrderType, type RecordedTrade, type ReplayMode } from './engine.ts';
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
  /** Recorded trades for the bars from `start`, grouped by bar index, where the lake has them. */
  loadTrades?: (bars: readonly NormalizedBar[], start: number) => Promise<ReadonlyMap<number, readonly RecordedTrade[]>>;
}

const input = 'w-24 rounded border border-panel-edge bg-panel px-2 py-0.5';
const button = 'rounded border border-panel-edge px-2 py-0.5 hover:bg-panel-edge disabled:opacity-40';

const parseOptional = (text: string): number | undefined => (text.trim() === '' ? undefined : Number(text));

/** Bar replay: pick a start, step or play the bars back, and trade them on a paper account. */
export function ReplayPanel({ replay, target, loadTrades }: ReplayPanelProps) {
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

  useEffect(() => {
    setStartBar((s) => Math.min(Math.max(1, s), Math.max(1, bars.length - 1)));
  }, [bars.length]);

  const { session, snapshot } = replay;

  async function start() {
    if (target === null || bars.length < 2) return;
    setStarting(true);
    setError(null);
    try {
      const recorded = loadTrades === undefined ? undefined : await loadTrades(bars, startBar);
      replay.start({
        bars,
        start: startBar,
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
    return (
      <div data-testid="replay-panel" className="flex flex-wrap items-center gap-3 p-3 text-xs">
        {target === null || bars.length < 2 ? (
          <span className="text-ink-muted">Load bars into the active chart to replay them.</span>
        ) : (
          <>
            <label className="flex items-center gap-2">
              Start at
              <input
                data-testid="replay-start-bar"
                type="range"
                min={1}
                max={bars.length - 1}
                value={startBar}
                onChange={(e) => setStartBar(Number(e.target.value))}
                className="w-64"
              />
              <span className="tabular-nums text-ink-muted">
                bar {startBar} of {bars.length}
                {startTime !== undefined && ` · ${formatTime(startTime)}`}
              </span>
            </label>
            <label className="flex items-center gap-1">
              Step
              <select data-testid="replay-mode" className={input} value={mode} onChange={(e) => setMode(e.target.value as ReplayMode)}>
                <option value="bar">Bar by bar</option>
                <option value="tick">Tick by tick</option>
              </select>
            </label>
            <label className="flex items-center gap-1">
              Fee (bps)
              <input data-testid="replay-fee" className={input} value={feeBps} onChange={(e) => setFeeBps(e.target.value)} />
            </label>
            <label className="flex items-center gap-1">
              Slippage (bps)
              <input data-testid="replay-slippage" className={input} value={slippageBps} onChange={(e) => setSlippageBps(e.target.value)} />
            </label>
            <button type="button" data-testid="replay-start" className={button} disabled={starting} onClick={start}>
              Start replay on {target.key}
            </button>
          </>
        )}
        {error !== null && <span className="text-down">{error}</span>}
      </div>
    );
  }

  const { account } = snapshot;
  const working = snapshot.orders.filter((o) => o.state === 'working');
  return (
    <div data-testid="replay-panel" className="flex flex-col gap-2 p-3 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" data-testid="replay-back" className={button} disabled={snapshot.position === 0} onClick={replay.stepBack}>
          ◀ Step back
        </button>
        <button type="button" data-testid="replay-play" className={button} disabled={snapshot.done} onClick={replay.togglePlay}>
          {replay.playing ? '❚❚ Pause' : '▶ Play'}
        </button>
        <button type="button" data-testid="replay-forward" className={button} disabled={snapshot.done} onClick={replay.stepForward}>
          Step forward ▶
        </button>
        <select
          data-testid="replay-speed"
          aria-label="Playback speed"
          className={input}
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
          className={input}
          value={replay.mode}
          onChange={(e) => replay.setMode(e.target.value as ReplayMode)}
        >
          <option value="bar">Bar by bar</option>
          <option value="tick">Tick by tick</option>
        </select>
        <span data-testid="replay-position" className="tabular-nums text-ink-muted">
          {formatTime(snapshot.time)} · bar {snapshot.barsRevealed} of {session.engine.bars.length - session.engine.start} · tick{' '}
          {snapshot.position} of {snapshot.total} · last {formatNumber(snapshot.price)}
        </span>
        <button type="button" data-testid="replay-stop" className={`${button} ml-auto`} onClick={replay.stop}>
          Exit replay
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-1">
          Qty
          <input data-testid="replay-qty" className={input} value={qty} onChange={(e) => setQty(e.target.value)} />
        </label>
        <select
          data-testid="replay-order-type"
          aria-label="Order type"
          className={input}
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
        <button type="button" data-testid="replay-buy" className="rounded bg-up/80 px-3 py-0.5 font-semibold text-panel hover:bg-up" onClick={() => submit('BUY')}>
          Buy
        </button>
        <button type="button" data-testid="replay-sell" className="rounded bg-down/80 px-3 py-0.5 font-semibold text-panel hover:bg-down" onClick={() => submit('SELL')}>
          Sell
        </button>
        {error !== null && (
          <span data-testid="replay-error" className="text-down">
            {error}
          </span>
        )}
      </div>
      <div className="flex flex-wrap gap-x-5 gap-y-1 tabular-nums">
        <span>
          Position <b data-testid="replay-net">{formatNumber(account.netQty, 4)}</b>
        </span>
        <span>Avg {formatNumber(account.avgPrice)}</span>
        <span>
          Realized <b data-testid="replay-realized" className={account.realizedPnl < 0 ? 'text-down' : 'text-up'}>{formatNumber(account.realizedPnl)}</b>
        </span>
        <span>
          Unrealized <b className={account.unrealizedPnl < 0 ? 'text-down' : 'text-up'}>{formatNumber(account.unrealizedPnl)}</b>
        </span>
        <span>Fees {formatNumber(account.fees)}</span>
        <span>
          Equity <b data-testid="replay-equity">{formatNumber(account.equity)}</b>
        </span>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <table className="w-full text-left tabular-nums">
          <thead className="text-ink-muted">
            <tr>
              <th>Order</th>
              <th>Side</th>
              <th>Type</th>
              <th>Qty</th>
              <th>Price</th>
              <th>Bracket</th>
              <th>State</th>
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
        <table className="w-full text-left tabular-nums">
          <thead className="text-ink-muted">
            <tr>
              <th>Fill</th>
              <th>Time</th>
              <th>Side</th>
              <th>Qty</th>
              <th>Price</th>
              <th>Fee</th>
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
      {working.length > 0 && <span className="text-ink-muted">{working.length} working order(s) shown as lines on the chart.</span>}
    </div>
  );
}
