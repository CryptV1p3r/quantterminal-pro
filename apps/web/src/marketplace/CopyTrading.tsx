/**
 * Copy subscriptions on the OMS router: a strategy listing's live brackets are copied into the
 * follower's account, sized in proportion to equity and capped, skipped past the slippage
 * guard, and halted by the drawdown circuit breaker (cancel, or flatten, on a trip).
 */

import { useCallback, useEffect, useState } from 'react';

import { button, input } from '../ui/panelStyles.ts';
import { copyEvents, copyResume, copyStop, copySubscribe, copySubscriptions, type CopyEvent, type CopySettings, type CopySubscription } from './api.ts';
import { fmt, Labeled, pct, when, type MarketContext } from './shared.tsx';

const REFRESH_MS = 4_000;

export function CopyTrading({ ctx }: { ctx: MarketContext }) {
  const { oms, me, run, busy } = ctx;
  const strategies = ctx.listings.filter((l) => l.kind === 'strategy' && l.leader_account !== null && l.creator_id !== me.user_id);
  const [listingId, setListingId] = useState('');
  const [account, setAccount] = useState(me.accounts[0] ?? '');
  const [venue, setVenue] = useState('paper');
  const [settings, setSettings] = useState<CopySettings>({
    follower_equity: 10_000,
    multiplier: 1,
    max_fraction: 0.25,
    max_qty: null,
    lot: 0.001,
    max_slippage_bps: 50,
    max_drawdown: 0.2,
    on_trip: 'flatten',
  });
  const [subs, setSubs] = useState<CopySubscription[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [events, setEvents] = useState<CopyEvent[]>([]);

  const load = useCallback(async () => {
    setSubs(await copySubscriptions(oms));
    if (open !== null) setEvents(await copyEvents(oms, open));
  }, [oms, open]);

  useEffect(() => {
    void load().catch(() => undefined);
    const timer = window.setInterval(() => void load().catch(() => undefined), REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [load]);

  const num = (key: keyof CopySettings, label: string, step = 'any') => (
    <Labeled label={label}>
      <input
        type="number"
        step={step}
        data-testid={`copy-${key}`}
        className={`${input} w-24`}
        value={settings[key] === null ? '' : String(settings[key])}
        onChange={(e) => setSettings({ ...settings, [key]: e.target.value === '' && key === 'max_qty' ? null : Number(e.target.value) })}
      />
    </Labeled>
  );

  return (
    <div className="grid h-full grid-cols-[minmax(16rem,1fr)_minmax(24rem,2fr)] gap-3 overflow-hidden">
      <div className="flex flex-col gap-1 overflow-auto">
        <span className="font-semibold">Follow a strategy</span>
        <select aria-label="Strategy" data-testid="copy-listing" className={input} value={listingId} onChange={(e) => setListingId(e.target.value)}>
          <option value="">Choose a strategy listing…</option>
          {strategies.map((l) => (
            <option key={l.listing_id} value={l.listing_id}>
              {l.title} by {l.creator_name} ({l.stage})
            </option>
          ))}
        </select>
        <Labeled label="Account">
          <select aria-label="Follower account" data-testid="copy-account" className={input} value={account} onChange={(e) => setAccount(e.target.value)}>
            {me.accounts.map((a) => (
              <option key={a} value={a}>
                {a}
              </option>
            ))}
          </select>
        </Labeled>
        <Labeled label="Venue">
          <input aria-label="Follower venue" data-testid="copy-venue" className={`${input} w-24`} value={venue} onChange={(e) => setVenue(e.target.value)} />
        </Labeled>
        {num('follower_equity', 'Equity')}
        {num('multiplier', 'Size multiplier')}
        {num('max_fraction', 'Max notional / equity')}
        {num('max_qty', 'Max quantity (blank: none)')}
        {num('lot', 'Lot size')}
        {num('max_slippage_bps', 'Slippage guard (bps)')}
        {num('max_drawdown', 'Drawdown breaker (0–1)')}
        <Labeled label="On trip">
          <select aria-label="On trip" data-testid="copy-on-trip" className={input} value={settings.on_trip} onChange={(e) => setSettings({ ...settings, on_trip: e.target.value as 'flatten' | 'cancel' })}>
            <option value="flatten">Flatten copies</option>
            <option value="cancel">Cancel unfilled copies</option>
          </select>
        </Labeled>
        <button
          type="button"
          className={button}
          data-testid="copy-subscribe"
          disabled={busy || listingId === '' || account === '' || venue === ''}
          onClick={() =>
            void run(async () => {
              await copySubscribe(oms, { ...settings, listing_id: listingId, account_id: account, venue });
              await load();
            })
          }
        >
          Start copying
        </button>
        <span className="text-ink-muted">
          Only orders that the strategy signalled itself are copied; the OMS checks each one on its own bars. Into a live venue you can copy live strategies only (paper → six checks → live). Subscribe to the listing first. A performance fee applies to copy profit above your high-water mark.
        </span>
      </div>
      <div data-testid="copy-subscriptions" className="flex flex-col gap-1.5 overflow-auto">
        {subs.length === 0 && <span className="text-ink-muted">No copy subscriptions.</span>}
        {subs.map((s) => {
          const listing = ctx.listings.find((l) => l.listing_id === s.listing_id);
          return (
            <div key={s.sub_id} data-testid="copy-subscription" data-sub={s.sub_id} data-status={s.status} data-copies={s.copies.length} className="rounded-md bg-panel-raised p-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold">{listing?.title ?? s.listing_id}</span>
                <span className={s.status === 'active' ? 'text-up' : 'text-down'}>{s.status}</span>
                <span className="text-ink-muted">
                  {s.account_id} on {s.venue}
                </span>
                {s.status === 'active' ? (
                  <button type="button" className={button} data-testid="copy-stop" disabled={busy} onClick={() =>
                      void run(async () => {
                        await copyStop(oms, s.sub_id);
                        await load();
                      })
                    }>
                    Stop
                  </button>
                ) : (
                  <button type="button" className={button} data-testid="copy-resume" disabled={busy} onClick={() =>
                      void run(async () => {
                        await copyResume(oms, s.sub_id);
                        await load();
                      })
                    }>
                    Resume
                  </button>
                )}
                <button type="button" className={button} onClick={() => setOpen(open === s.sub_id ? null : s.sub_id)}>
                  {open === s.sub_id ? 'Hide events' : 'Events'}
                </button>
              </div>
              <div className="text-ink-muted">
                equity {fmt(s.equity)} (peak {fmt(s.peak_equity)}) · drawdown {pct(s.drawdown)} of {pct(s.settings.max_drawdown, 0)} · net {fmt(s.net_pnl)} · {s.open_copies} open
                {s.trip_reason !== null && ` · tripped: ${s.trip_reason}`}
              </div>
              {s.copies.length > 0 && (
                <table className="w-full text-left">
                  <tbody>
                    {s.copies.slice(-8).map((c) => (
                      <tr key={`${c.leader_order_id}-${c.ts}`} data-testid="copy-order" data-status={c.status}>
                        <td>{when(c.ts)}</td>
                        <td>{c.leader_order_id.slice(0, 10)}</td>
                        <td>{c.status}</td>
                        <td>{fmt(c.qty, 4)}</td>
                        <td className="text-ink-muted">{c.reason ?? ''}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              {open === s.sub_id && (
                <div data-testid="copy-events" className="flex flex-col text-ink-muted">
                  {events.map((e) => (
                    <span key={e.seq}>
                      {when(e.ts)} {e.kind} {JSON.stringify(e.detail)}
                    </span>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
