import { RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { PairMark } from '../coins/PairMark.tsx';
import { useOms } from '../oms/session.tsx';
import { OmsError, omsRequest } from '../screener/omsAlerts.ts';
import { cn } from '../ui/cn.ts';
import { ConnectOms, useOmsReady } from '../ui/ConnectOms.tsx';

/** A bracket as `GET /v1/brackets` lists it. */
export interface BracketRow {
  order: {
    order_id: string;
    account_id: string;
    venue: string;
    symbol: string;
    side: 'BUY' | 'SELL';
    entry_type: string;
    entry_price: number;
    qty: number;
    take_profit_legs: { target_price: number; qty_fraction: number; status: string }[];
    stop_loss_leg: { stop_price: number; status: string };
  };
  state: string;
  terminal: boolean;
  position: number;
  entry_avg: number | null;
  realized_pnl: number;
  last_price: number | null;
}

/** `PortfolioPosition` as the OMS returns it. */
export interface PositionRow {
  position_id: string;
  venue: string;
  symbol: string;
  net_qty: number;
  avg_entry: number;
  mark_price: number;
  unrealized_pnl: number;
  realized_pnl: number;
}

interface PreviewRow {
  mid_price: number;
  expected_avg_price: number;
  slippage_bps: number;
  fee: number;
  fillable_qty: number;
}

/** What a quick-order pill on the chart puts in the ticket. */
export interface TicketDraft {
  seq: number;
  side: 'BUY' | 'SELL';
  price: number | null;
}

/** The paper venue's spelling of a chart symbol: `BTCUSDT` → `BTC-USDT`; others unchanged. */
export function executionSymbol(instrument: string | null): string {
  if (instrument === null) return '';
  const [symbol = ''] = instrument.split('@');
  const quote = ['USDT', 'USDC', 'FDUSD', 'USD', 'BTC', 'ETH', 'EUR'].find((q) => symbol.endsWith(q) && symbol.length > q.length);
  return quote === undefined || symbol.includes('-') ? symbol : `${symbol.slice(0, -quote.length)}-${quote}`;
}

/** Take-profit and stop one percent and half a percent from `price`, on the side's correct sides. */
export function defaultExits(side: 'BUY' | 'SELL', price: number): { target: number; stop: number } {
  const sign = side === 'BUY' ? 1 : -1;
  const round = (v: number) => Number(v.toPrecision(6));
  return { target: round(price * (1 + sign * 0.01)), stop: round(price * (1 - sign * 0.005)) };
}

interface TradePanelProps {
  instrument: string | null;
  lastPrice: number | null;
  draft: TicketDraft | null;
}

const field = 'h-7 w-full rounded-md bg-panel-raised px-2 text-[13px] text-ink tnum';
const label = 'flex flex-col gap-1 text-[13px] text-ink-faint';

/**
 * Broker and paper OMS: a bracket ticket (entry, one take-profit, a stop) sent to the
 * server-side OMS, with a cost preview, the account's active brackets (cancel, flatten) and
 * its positions. Paper venues by default; the OMS sign-in is the top bar's (token in React state only).
 */
export function TradePanel({ instrument, lastPrice, draft }: TradePanelProps) {
  const oms = useOms().session.connection;
  const [account, setAccount] = useState('paper');
  const [venue, setVenue] = useState('paper');
  const [symbol, setSymbol] = useState(() => executionSymbol(instrument));
  const [side, setSide] = useState<'BUY' | 'SELL'>('BUY');
  const [type, setType] = useState<'MARKET' | 'LIMIT'>('MARKET');
  const [qty, setQty] = useState('0.01');
  const [entry, setEntry] = useState('');
  const [target, setTarget] = useState('');
  const [stop, setStop] = useState('');
  const [brackets, setBrackets] = useState<BracketRow[]>([]);
  const [positions, setPositions] = useState<PositionRow[]>([]);
  const [preview, setPreview] = useState<PreviewRow | null>(null);
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => setSymbol(executionSymbol(instrument)), [instrument]);
  const reference = type === 'LIMIT' && entry !== '' ? Number(entry) : lastPrice;
  const fillExits = useCallback((s: 'BUY' | 'SELL', price: number | null) => {
    if (price === null || !Number.isFinite(price)) return;
    const exits = defaultExits(s, price);
    setTarget(String(exits.target));
    setStop(String(exits.stop));
  }, []);
  useEffect(() => {
    if (draft === null) return;
    setSide(draft.side);
    if (draft.price !== null) setEntry(String(draft.price));
    fillExits(draft.side, draft.price ?? lastPrice);
    setPreview(null);
  }, [draft]);

  const connected = useOmsReady();
  const refresh = useCallback(async () => {
    if (!connected) return;
    try {
      const [b, p] = await Promise.all([
        omsRequest<BracketRow[]>(oms, 'GET', `/v1/brackets?account_id=${encodeURIComponent(account)}&active=true&limit=100`),
        omsRequest<PositionRow[]>(oms, 'GET', `/v1/accounts/${encodeURIComponent(account)}/positions`),
      ]);
      setBrackets(b);
      setPositions(p);
    } catch (error) {
      setMessage({ tone: 'error', text: error instanceof OmsError ? error.message : String(error) });
    }
  }, [oms, account, connected]);
  useEffect(() => {
    void refresh();
    if (!connected) return undefined;
    const timer = window.setInterval(() => void refresh(), 5_000);
    return () => window.clearInterval(timer);
  }, [refresh, connected]);

  const body = useMemo(() => {
    const q = Number(qty);
    const px = type === 'LIMIT' ? Number(entry) : (lastPrice ?? Number(entry));
    return {
      account_id: account,
      venue,
      symbol,
      side,
      entry_type: type,
      entry_price: px,
      qty: q,
      take_profit_legs: [{ target_price: Number(target), qty_fraction: 1 }],
      stop_loss_leg: { stop_price: Number(stop) },
    };
  }, [account, venue, symbol, side, type, qty, entry, target, stop, lastPrice]);
  const problem =
    symbol === ''
      ? 'Enter a symbol'
      : !(body.qty > 0)
        ? 'Quantity must be above zero'
        : !Number.isFinite(body.entry_price) || body.entry_price === 0
          ? 'Enter an entry price'
          : !Number.isFinite(body.take_profit_legs[0]?.target_price ?? NaN) || target === ''
            ? 'Enter a take-profit price'
            : !Number.isFinite(body.stop_loss_leg.stop_price) || stop === ''
              ? 'Enter a stop price'
              : side === 'BUY' && !(body.stop_loss_leg.stop_price < body.entry_price && (body.take_profit_legs[0]?.target_price ?? 0) > body.entry_price)
                ? 'A buy needs its stop below and its target above the entry'
                : side === 'SELL' && !(body.stop_loss_leg.stop_price > body.entry_price && (body.take_profit_legs[0]?.target_price ?? Infinity) < body.entry_price)
                  ? 'A sell needs its stop above and its target below the entry'
                  : null;

  async function run(what: () => Promise<string>) {
    setBusy(true);
    setMessage(null);
    try {
      setMessage({ tone: 'ok', text: await what() });
      await refresh();
    } catch (error) {
      setMessage({ tone: 'error', text: error instanceof OmsError ? error.message : String(error) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div data-testid="trade-panel" className="grid h-full min-h-0 grid-cols-[minmax(300px,340px)_1fr] text-[13px] phone:h-auto phone:grid-cols-1">
      <form
        className="flex min-h-0 flex-col gap-2 overflow-y-auto border-r border-panel-edge p-3 phone:gap-3 phone:border-r-0 phone:p-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (problem !== null) return;
          void run(async () => {
            const placed = await omsRequest<BracketRow>(oms, 'POST', '/v1/brackets', body);
            return `Bracket ${placed.order.order_id.slice(0, 8)} ${placed.state.toLowerCase()}`;
          });
        }}
      >
        {!connected && <ConnectOms panel="trade">Sign in to the OMS to preview and place brackets.</ConnectOms>}
        <div className="grid grid-cols-3 gap-2">
          <label className={label}>
            Account
            <input data-testid="trade-account" className={field} value={account} onChange={(e) => setAccount(e.target.value)} />
          </label>
          <label className={label}>
            Venue
            <input data-testid="trade-venue" className={field} value={venue} onChange={(e) => setVenue(e.target.value)} />
          </label>
          <label className={label}>
            Symbol
            <input data-testid="trade-symbol" className={field} value={symbol} onChange={(e) => setSymbol(e.target.value)} />
          </label>
        </div>
        <div role="radiogroup" aria-label="Side" className="grid grid-cols-2 gap-1 rounded-md bg-canvas p-0.5">
          {(['BUY', 'SELL'] as const).map((s) => (
            <button
              key={s}
              type="button"
              role="radio"
              aria-checked={side === s}
              data-testid={`trade-side-${s.toLowerCase()}`}
              className={cn('h-7 rounded text-[13px] font-semibold phone:h-10 phone:text-[15px]', side === s ? (s === 'BUY' ? 'bg-up text-[#06120f]' : 'bg-down text-[#170707]') : 'text-ink-muted hover:text-ink')}
              onClick={() => {
                setSide(s);
                fillExits(s, reference);
              }}
            >
              {s === 'BUY' ? 'Buy' : 'Sell'}
            </button>
          ))}
        </div>
        <div className="grid grid-cols-3 gap-2">
          <label className={label}>
            Type
            <select data-testid="trade-type" className={field} value={type} onChange={(e) => setType(e.target.value as 'MARKET' | 'LIMIT')}>
              <option value="MARKET">Market</option>
              <option value="LIMIT">Limit</option>
            </select>
          </label>
          <label className={label}>
            Quantity
            <input data-testid="trade-qty" inputMode="decimal" className={field} value={qty} onChange={(e) => setQty(e.target.value)} />
          </label>
          <label className={label}>
            {type === 'LIMIT' ? 'Limit price' : 'Reference'}
            <input
              data-testid="trade-entry"
              inputMode="decimal"
              className={cn(field, type === 'MARKET' && 'text-ink-muted')}
              value={type === 'MARKET' ? (lastPrice === null ? entry : String(lastPrice)) : entry}
              readOnly={type === 'MARKET' && lastPrice !== null}
              onChange={(e) => setEntry(e.target.value)}
            />
          </label>
        </div>
        <div className="grid grid-cols-[1fr_1fr_auto] items-end gap-2">
          <label className={label}>
            Take profit
            <input data-testid="trade-target" inputMode="decimal" className={cn(field, 'text-up')} value={target} onChange={(e) => setTarget(e.target.value)} />
          </label>
          <label className={label}>
            Stop
            <input data-testid="trade-stop" inputMode="decimal" className={cn(field, 'text-down')} value={stop} onChange={(e) => setStop(e.target.value)} />
          </label>
          <button type="button" className="h-7 rounded px-2 text-[13px] text-ink-muted hover:bg-panel-hover hover:text-ink" onClick={() => fillExits(side, reference)} title="One percent target, half a percent stop">
            ±1%
          </button>
        </div>
        <div className="mt-1 flex items-center gap-2">
          <button
            type="button"
            data-testid="trade-preview"
            disabled={!connected || busy || symbol === '' || !(Number(qty) > 0)}
            className="h-8 rounded-md bg-panel-raised px-3 text-ink phone:h-11 phone:px-4 phone:text-[15px] hover:bg-panel-hover disabled:opacity-40"
            onClick={() =>
              void run(async () => {
                const p = await omsRequest<PreviewRow>(oms, 'POST', '/v1/preview', {
                  venue,
                  account_id: account,
                  symbol,
                  side,
                  qty: Number(qty),
                  ...(type === 'LIMIT' && entry !== '' ? { limit_price: Number(entry) } : {}),
                });
                setPreview(p);
                return 'Preview ready';
              })
            }
          >
            Preview
          </button>
          <button
            type="submit"
            data-testid="trade-submit"
            disabled={!connected || busy || problem !== null}
            title={!connected ? 'Connect the OMS first' : (problem ?? '')}
            className={cn('h-8 flex-1 rounded-md font-semibold disabled:opacity-40 phone:h-11 phone:text-[15px]', side === 'BUY' ? 'bg-up text-[#06120f] hover:brightness-110' : 'bg-down text-[#170707] hover:brightness-110')}
          >
            {side === 'BUY' ? 'Buy' : 'Sell'} {qty} {symbol}
          </button>
        </div>
        {preview !== null && (
          <dl data-testid="trade-preview-result" className="tnum grid grid-cols-2 gap-x-3 gap-y-0.5 rounded-md bg-panel-raised p-2 text-[13px]">
            <dt className="text-ink-faint">Mid</dt>
            <dd className="text-right">{preview.mid_price}</dd>
            <dt className="text-ink-faint">Expected fill</dt>
            <dd className="text-right">{preview.expected_avg_price}</dd>
            <dt className="text-ink-faint">Slippage</dt>
            <dd className="text-right">{preview.slippage_bps.toFixed(1)} bps</dd>
            <dt className="text-ink-faint">Fee</dt>
            <dd className="text-right">{preview.fee}</dd>
          </dl>
        )}
        <p data-testid="trade-message" className={cn('min-h-4 text-[13px]', message?.tone === 'error' ? 'text-down' : 'text-ink-muted')}>
          {message?.text ?? (connected ? (problem ?? '') : null)}
        </p>
      </form>
      <div className="flex min-h-0 min-w-0 flex-col">
        <div className="flex h-9 shrink-0 items-center gap-3 border-b border-panel-edge px-3">
          <h3 className="text-[13px] font-semibold text-ink">Active brackets</h3>
          <span className="text-ink-faint">{brackets.length}</span>
          <div className="flex-1" />
          <button type="button" aria-label="Refresh" className="grid size-7 place-items-center rounded text-ink-muted hover:bg-panel-hover hover:text-ink disabled:opacity-40" disabled={!connected} onClick={() => void refresh()}>
            <RefreshCw className="size-3.5" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-auto">
          <table data-testid="trade-brackets" className="w-full text-left text-[13px]">
            <thead className="sticky top-0 bg-panel text-[13px] text-ink-faint">
              <tr className="[&>th]:px-3 [&>th]:py-1.5 [&>th]:font-normal [&>th]:whitespace-nowrap">
                <th>Symbol</th>
                <th>Side</th>
                <th className="text-right">Qty</th>
                <th>State</th>
                <th className="text-right">Entry</th>
                <th className="text-right">Target</th>
                <th className="text-right">Stop</th>
                <th className="text-right">Last</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {brackets.length === 0 && (
                <tr>
                  <td colSpan={9} className="px-3 py-4 text-ink-muted">
                    {connected ? 'No active brackets on this account.' : 'Brackets and positions appear once the OMS is connected.'}
                  </td>
                </tr>
              )}
              {brackets.map((b) => (
                <tr key={b.order.order_id} data-testid="trade-bracket" className="border-t border-panel-edge hover:bg-panel-hover [&>td]:px-3 [&>td]:py-1.5">
                  <td className="font-medium">
                    <span className="flex items-center gap-2">
                      <PairMark instrument={`${b.order.symbol}@${b.order.venue}`} size={18} />
                      {b.order.symbol}
                    </span>
                  </td>
                  <td className={b.order.side === 'BUY' ? 'text-up' : 'text-down'}>{b.order.side === 'BUY' ? 'Buy' : 'Sell'}</td>
                  <td className="text-right">{b.order.qty}</td>
                  <td className="text-ink-muted">{b.state.toLowerCase().replaceAll('_', ' ')}</td>
                  <td className="text-right">{b.entry_avg ?? b.order.entry_price}</td>
                  <td className="text-right text-up">{b.order.take_profit_legs.map((l) => l.target_price).join(', ')}</td>
                  <td className="text-right text-down">{b.order.stop_loss_leg.stop_price}</td>
                  <td className="text-right">{b.last_price ?? '—'}</td>
                  <td className="text-right whitespace-nowrap">
                    <button type="button" className="rounded px-1.5 py-0.5 text-ink-muted hover:bg-panel-raised hover:text-ink" disabled={busy} onClick={() => void run(async () => (await omsRequest<BracketRow>(oms, 'POST', `/v1/brackets/${b.order.order_id}/cancel`), 'Cancel sent'))}>
                      Cancel
                    </button>
                    <button type="button" className="rounded px-1.5 py-0.5 text-ink-muted hover:bg-panel-raised hover:text-ink" disabled={busy} onClick={() => void run(async () => (await omsRequest<BracketRow>(oms, 'POST', `/v1/brackets/${b.order.order_id}/flatten`), 'Flatten sent'))}>
                      Flatten
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="flex h-9 items-center gap-3 border-y border-panel-edge px-3">
            <h3 className="text-[13px] font-semibold text-ink">Positions</h3>
            <span className="text-ink-faint">{positions.length}</span>
          </div>
          <table data-testid="trade-positions" className="tnum w-full text-left text-[13px]">
            <thead className="text-[13px] text-ink-faint">
              <tr className="[&>th]:px-3 [&>th]:py-1.5 [&>th]:font-normal [&>th]:whitespace-nowrap">
                <th>Symbol</th>
                <th>Venue</th>
                <th className="text-right">Net qty</th>
                <th className="text-right">Avg entry</th>
                <th className="text-right">Mark</th>
                <th className="text-right">Unrealized</th>
                <th className="text-right">Realized</th>
              </tr>
            </thead>
            <tbody>
              {positions.map((p) => (
                <tr key={p.position_id} className="border-t border-panel-edge [&>td]:px-3 [&>td]:py-1.5">
                  <td className="font-medium">
                    <span className="flex items-center gap-2">
                      <PairMark instrument={`${p.symbol}@${p.venue}`} size={18} />
                      {p.symbol}
                    </span>
                  </td>
                  <td className="text-ink-muted">{p.venue}</td>
                  <td className={cn('text-right', p.net_qty > 0 ? 'text-up' : p.net_qty < 0 ? 'text-down' : '')}>{p.net_qty}</td>
                  <td className="text-right">{p.avg_entry}</td>
                  <td className="text-right">{p.mark_price}</td>
                  <td className={cn('text-right', p.unrealized_pnl >= 0 ? 'text-up' : 'text-down')}>{p.unrealized_pnl.toFixed(2)}</td>
                  <td className={cn('text-right', p.realized_pnl >= 0 ? 'text-up' : 'text-down')}>{p.realized_pnl.toFixed(2)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
