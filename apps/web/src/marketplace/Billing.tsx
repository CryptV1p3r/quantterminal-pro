/**
 * Charges and disputes. A buyer disputes a charge; the creator refunds or rejects; a rejected
 * dispute can be escalated, and the administrator refunds or denies it. Refunds are new
 * negative charges: nothing is edited or deleted.
 */

import { useCallback, useEffect, useState } from 'react';

import { button, input } from '../ui/panelStyles.ts';
import { charges as fetchCharges, disputes as fetchDisputes, escalate, openDispute, resolveDispute, respond, type Charge, type Dispute } from './api.ts';
import { fmt, when, type MarketContext } from './shared.tsx';

export function Billing({ ctx }: { ctx: MarketContext }) {
  const { oms, me, run, busy } = ctx;
  const [charges, setCharges] = useState<Charge[]>([]);
  const [disputes, setDisputes] = useState<Dispute[]>([]);
  const [reason, setReason] = useState<Record<string, string>>({});
  const [note, setNote] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    const [c, d] = await Promise.all([fetchCharges(oms), fetchDisputes(oms)]);
    setCharges(c);
    setDisputes(d);
  }, [oms]);

  useEffect(() => {
    void run(load);
  }, [load]); // run only reports errors

  const title = (listingId: string) => ctx.listings.find((l) => l.listing_id === listingId)?.title ?? listingId;
  const act = (task: () => Promise<unknown>) =>
    void run(async () => {
      await task();
      await load();
    });

  return (
    <div className="grid h-full grid-cols-2 gap-3 overflow-hidden">
      <div className="flex flex-col gap-1 overflow-auto">
        <span className="font-semibold">Charges</span>
        <table data-testid="market-charges" className="w-full text-left">
          <thead className="text-ink-muted">
            <tr>
              <th>When</th>
              <th>Listing</th>
              <th>Kind</th>
              <th>Amount</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {charges.map((c) => {
              const disputed = disputes.some((d) => d.charge_id === c.charge_id);
              return (
                <tr key={c.charge_id} data-testid="market-charge" data-charge={c.charge_id} data-kind={c.kind} data-amount={c.amount}>
                  <td>{when(c.ts)}</td>
                  <td>{title(c.listing_id)}</td>
                  <td>{c.kind}</td>
                  <td className={c.amount < 0 ? 'text-up' : ''}>
                    {fmt(c.amount)} {c.currency}
                  </td>
                  <td>
                    {c.buyer_id === me.user_id && c.kind !== 'refund' && !disputed && (
                      <span className="flex gap-1">
                        <input
                          aria-label="Dispute reason"
                          data-testid="dispute-reason"
                          className={`${input} w-32`}
                          placeholder="reason"
                          value={reason[c.charge_id] ?? ''}
                          onChange={(e) => setReason({ ...reason, [c.charge_id]: e.target.value })}
                        />
                        <button
                          type="button"
                          className={button}
                          data-testid="dispute-open"
                          disabled={busy || (reason[c.charge_id] ?? '').trim() === ''}
                          onClick={() => act(() => openDispute(oms, c.charge_id, reason[c.charge_id] ?? ''))}
                        >
                          Dispute
                        </button>
                      </span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <span className="text-ink-muted">Prices are bookkeeping in your OMS: these charges record what is owed; no payment is collected here.</span>
      </div>
      <div data-testid="market-disputes" className="flex flex-col gap-1.5 overflow-auto">
        <span className="font-semibold">Disputes</span>
        {disputes.length === 0 && <span className="text-ink-muted">None.</span>}
        {disputes.map((d) => {
          const creator = d.creator_id === me.user_id;
          const buyer = d.buyer_id === me.user_id;
          return (
            <div key={d.dispute_id} data-testid="market-dispute" data-dispute={d.dispute_id} data-status={d.status} className="rounded border border-panel-edge p-1.5">
              <div className="flex flex-wrap gap-2">
                <span className="font-semibold">{title(d.listing_id)}</span>
                <span>{d.status}</span>
                <span className="text-ink-muted">opened {when(d.opened_at)}</span>
              </div>
              {d.history.map((h) => (
                <div key={`${h.ts}-${h.action}`} className="text-ink-muted">
                  {when(h.ts)} {h.by} {h.action}
                  {h.note !== '' ? `: ${h.note}` : ''}
                </div>
              ))}
              {(d.status === 'open' || d.status === 'rejected' || d.status === 'escalated') && (
                <div className="mt-1 flex flex-wrap gap-1">
                  <input aria-label="Note" className={`${input} w-40`} placeholder="note" value={note[d.dispute_id] ?? ''} onChange={(e) => setNote({ ...note, [d.dispute_id]: e.target.value })} />
                  {creator && d.status === 'open' && (
                    <>
                      <button type="button" className={button} data-testid="dispute-refund" disabled={busy} onClick={() => act(() => respond(oms, d.dispute_id, 'refund', note[d.dispute_id] ?? ''))}>
                        Refund
                      </button>
                      <button type="button" className={button} data-testid="dispute-reject" disabled={busy} onClick={() => act(() => respond(oms, d.dispute_id, 'reject', note[d.dispute_id] ?? ''))}>
                        Reject
                      </button>
                    </>
                  )}
                  {buyer && d.status === 'rejected' && (
                    <button type="button" className={button} data-testid="dispute-escalate" disabled={busy} onClick={() => act(() => escalate(oms, d.dispute_id, note[d.dispute_id] ?? ''))}>
                      Escalate
                    </button>
                  )}
                  {me.admin && (d.status === 'open' || d.status === 'escalated') && (
                    <>
                      <button type="button" className={button} data-testid="dispute-resolve-refund" disabled={busy} onClick={() => act(() => resolveDispute(oms, d.dispute_id, 'refund', note[d.dispute_id] ?? ''))}>
                        Resolve: refund
                      </button>
                      <button type="button" className={button} data-testid="dispute-resolve-deny" disabled={busy} onClick={() => act(() => resolveDispute(oms, d.dispute_id, 'deny', note[d.dispute_id] ?? ''))}>
                        Resolve: deny
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
