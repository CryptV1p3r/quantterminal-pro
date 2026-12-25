/**
 * Offline and sync panel: whether the workstation is cached for offline use, the state of the
 * workspace document (local, syncing, synced, offline), and a paper order ticket whose orders
 * queue in the workspace and are placed by the OMS when it next sees the document, on
 * simulated venues only.
 */

import { useEffect, useState } from 'react';

import type { Collab } from '../collab/useCollab.ts';
import { ConnectOms } from '../ui/ConnectOms.tsx';
import { formatTime } from '../ui/format.ts';
import { button, card, input } from '../ui/panelStyles.ts';
import { initialOfflineState, watchOffline, type OfflineState } from '../pwa.ts';
import type { OfflineWorkspaceState } from './useOfflineWorkspace.ts';
import type { PaperBracket } from './workspace.ts';
import { workspaceName } from './workspaceKey.ts';

interface WorkspacePanelProps {
  offline: OfflineWorkspaceState;
  collab: Collab;
  /** The active chart's symbol and last close, to prefill the ticket. */
  symbol: string | null;
  lastPrice: number | null;
  drawingCount: number;
  alertCount: number;
}

const SYNC_TEXT = {
  local: 'kept in this browser',
  connecting: 'connecting to the OMS…',
  synced: 'synced with the OMS',
  offline: 'offline: this browser keeps your changes and merges them on reconnect',
  full: 'full: the OMS takes no more changes, and this browser keeps them. Delete drawings, layouts or indicators you do not need and reload the page',
} as const;

const OFFLINE_TEXT: Record<OfflineState, string> = {
  unavailable: 'no service worker here (development server or insecure origin)',
  installing: 'caching the workstation for offline use…',
  ready: 'cached: opens and backtests with the network off',
  failed: 'not cached (private window or full storage); works online only',
  bundled: 'desktop app: every asset ships with it, so it opens and backtests with the network off',
};

/** Rounds to the price's own precision. */
const tidy = (x: number) => Number(x.toPrecision(8));

export function WorkspacePanel({ offline, collab, symbol, lastPrice, drawingCount, alertCount }: WorkspacePanelProps) {
  const [pwa, setPwa] = useState<OfflineState>(initialOfflineState);
  useEffect(() => watchOffline(setPwa), []);
  const me = collab.me;
  const [ticket, setTicket] = useState({
    account: '',
    venue: 'paper',
    side: 'BUY' as 'BUY' | 'SELL',
    entryType: 'LIMIT' as 'MARKET' | 'LIMIT',
    qty: '1',
    entry: '',
    stop: '',
    target: '',
  });
  const [note, setNote] = useState<string | null>(null);

  // Defaults follow the chart and the signed-in user until edited.
  useEffect(() => {
    if (lastPrice === null) return;
    setTicket((t) =>
      t.entry !== ''
        ? t
        : { ...t, entry: String(tidy(lastPrice)), stop: String(tidy(lastPrice * 0.98)), target: String(tidy(lastPrice * 1.04)) },
    );
  }, [lastPrice]);
  useEffect(() => {
    const first = me?.accounts[0];
    if (first !== undefined) setTicket((t) => (t.account === '' ? { ...t, account: first } : t));
  }, [me]);

  function queue() {
    setNote(null);
    const workspace = offline.workspace;
    const qty = Number(ticket.qty);
    const entry = Number(ticket.entry);
    const stop = Number(ticket.stop);
    const target = Number(ticket.target);
    if (workspace === null || !offline.loaded) return setNote('the workspace is still opening');
    if (symbol === null) return setNote('open a chart first');
    if (ticket.account.trim() === '') return setNote('name the paper account');
    if (!(qty > 0) || ![entry, stop, target].every(Number.isFinite)) return setNote('quantity, entry, stop and target must be numbers');
    const long = ticket.side === 'BUY';
    if (long ? !(stop < entry && target > entry) : !(stop > entry && target < entry)) {
      return setNote(long ? 'a long needs stop < entry < target' : 'a short needs target < entry < stop');
    }
    const order: PaperBracket = {
      account_id: ticket.account.trim(),
      venue: ticket.venue.trim(),
      symbol,
      side: ticket.side,
      entry_type: ticket.entryType,
      entry_price: entry,
      qty,
      take_profit_legs: [{ target_price: target, qty_fraction: 1 }],
      stop_loss_leg: { stop_price: stop },
    };
    workspace.queueOrder(order);
    setNote(offline.sync === 'synced' ? 'sent to the OMS' : 'queued: the OMS places it when this workspace syncs');
  }

  return (
    <div data-testid="workspace-panel" className="@container h-full overflow-y-auto text-xs">
      <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)] gap-2 p-2 phone:grid-cols-1 @6xl:h-full @6xl:grid-cols-[minmax(16rem,1fr)_minmax(18rem,1.2fr)_minmax(20rem,1.6fr)] @6xl:overflow-hidden">
        <div className={`${card} @6xl:overflow-auto`}>
          <span className="font-semibold">Offline</span>
          <span data-testid="pwa-state" data-state={pwa}>
            App: {OFFLINE_TEXT[pwa]}
          </span>
          <span data-testid="network-state" data-online={offline.online} className={offline.online ? 'text-up' : 'text-down'}>
            Network: {offline.online ? 'online' : 'offline'}
          </span>
          <span data-testid="workspace-sync" data-state={offline.sync} data-loaded={offline.loaded} className={offline.sync === 'full' ? 'text-down' : ''}>
            Workspace{offline.workspace === null ? '' : ` (${workspaceName(offline.workspace.key)})`}: {offline.loaded ? SYNC_TEXT[offline.sync] : 'opening…'}
          </span>
          <span className="text-ink-muted">
            The workspace keeps {drawingCount} drawings and {alertCount} browser alerts, and queues the orders below.
          </span>
          <div className="border-t border-panel-edge pt-1.5">
            {me === null ? (
              <ConnectOms panel="workspace">Sign in to the OMS to sync this workspace with your account.</ConnectOms>
            ) : (
              <span data-testid="workspace-me">Signed in as {me.name}; the workspace syncs with your account.</span>
            )}
          </div>
          {collab.error !== null && <span className="text-down">{collab.error}</span>}
        </div>

        <form
          className={`${card} @6xl:overflow-auto`}
          onSubmit={(e) => {
            e.preventDefault();
            queue();
          }}
        >
          <span className="font-semibold">Paper ticket {symbol === null ? '' : `· ${symbol}`}</span>
          <label className="flex items-center gap-1">
            <span className="w-16 text-ink-muted">Account</span>
            <input
              data-testid="ticket-account"
              className={`${input} min-w-0 flex-1`}
              value={ticket.account}
              onChange={(e) => setTicket({ ...ticket, account: e.target.value })}
              list="ticket-accounts"
            />
            <datalist id="ticket-accounts">
              {me?.accounts.map((a) => (
                <option key={a} value={a} />
              ))}
            </datalist>
          </label>
          <label className="flex items-center gap-1">
            <span className="w-16 text-ink-muted">Venue</span>
            <input data-testid="ticket-venue" className={`${input} min-w-0 flex-1`} value={ticket.venue} onChange={(e) => setTicket({ ...ticket, venue: e.target.value })} />
          </label>
          <span className="flex gap-1">
            {(['BUY', 'SELL'] as const).map((side) => (
              <button
                key={side}
                type="button"
                data-testid={`ticket-${side.toLowerCase()}`}
                aria-pressed={ticket.side === side}
                className={`${button} flex-1 ${ticket.side === side ? (side === 'BUY' ? 'border-up text-up' : 'border-down text-down') : ''}`}
                onClick={() => setTicket({ ...ticket, side })}
              >
                {side === 'BUY' ? 'Buy' : 'Sell'}
              </button>
            ))}
            <select
              aria-label="Entry type"
              data-testid="ticket-type"
              className={input}
              value={ticket.entryType}
              onChange={(e) => setTicket({ ...ticket, entryType: e.target.value as 'MARKET' | 'LIMIT' })}
            >
              <option value="LIMIT">Limit</option>
              <option value="MARKET">Market</option>
            </select>
          </span>
          {(
            [
              ['qty', 'Quantity'],
              ['entry', 'Entry'],
              ['stop', 'Stop'],
              ['target', 'Target'],
            ] as const
          ).map(([field, label]) => (
            <label key={field} className="flex items-center gap-1">
              <span className="w-16 text-ink-muted">{label}</span>
              <input
                data-testid={`ticket-${field}`}
                inputMode="decimal"
                className={`${input} min-w-0 flex-1 tabular-nums`}
                value={ticket[field]}
                onChange={(e) => setTicket({ ...ticket, [field]: e.target.value })}
              />
            </label>
          ))}
          <button type="submit" className={button} data-testid="ticket-queue" disabled={!offline.loaded}>
            {offline.sync === 'synced' ? 'Place paper bracket' : 'Queue paper bracket'}
          </button>
          {note !== null && (
            <span data-testid="ticket-note" className="text-ink-muted">
              {note}
            </span>
          )}
          <span className="text-ink-muted">Orders you queue offline go to simulated venues. On reconnect the OMS refuses orders for a live venue.</span>
        </form>

        <div className={`${card} col-span-2 phone:col-span-1 @6xl:col-span-1 @6xl:overflow-auto`}>
          <span className="font-semibold">Queued orders</span>
          <table className="w-full">
            <thead>
              <tr className="text-ink-muted">
                <th className="text-left font-normal">Queued</th>
                <th className="text-left font-normal">Order</th>
                <th className="text-left font-normal">Status</th>
              </tr>
            </thead>
            <tbody data-testid="queued-orders">
              {offline.orders.map((o) => (
                <tr key={o.id} data-testid="queued-order" data-status={o.result?.status ?? 'queued'} data-order-id={o.result?.order_id ?? ''} className="align-top">
                  <td className="pr-2 tabular-nums">{formatTime(o.queuedAt)}</td>
                  <td className="pr-2">
                    {o.order.side} {o.order.qty} {o.order.symbol} @ {o.order.entry_type === 'MARKET' ? 'market' : o.order.entry_price} · {o.order.venue}/{o.order.account_id}
                  </td>
                  <td className={o.result === null ? 'text-ink-muted' : o.result.status === 'placed' ? 'text-up' : 'text-down'}>
                    {o.result === null ? 'queued' : o.result.status}
                    {o.result?.order_id != null ? ` · ${o.result.order_id}` : ''}
                    {o.result?.reason != null ? ` · ${o.result.reason}` : ''}
                  </td>
                </tr>
              ))}
              {offline.orders.length === 0 && (
                <tr>
                  <td colSpan={3} className="text-ink-muted">
                    No orders queued.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
