/**
 * Marketplace listings: each badge verified in this browser against the pinned attestation key,
 * subscriptions, server-side runs (outputs and backtests, never code), the graduation pipeline
 * (paper → validated → live, suspension) and the creator's verified track records.
 */

import { useEffect, useMemo, useState } from 'react';

import { verifyEnvelope } from '../oms/attest.ts';
import { button, input } from '../ui/panelStyles.ts';
import {
  delist,
  entitlements as fetchEntitlements,
  linkRecord,
  listingRecords,
  paperRecord,
  promote,
  runListing,
  settle,
  stages as fetchStages,
  subscribe,
  suspend,
  trackRecords,
  unsubscribe,
  type BadgePayload,
  type Entitlement,
  type Listing,
  type PaperRecord,
  type RunResult,
  type StageEntry,
  type TrackRecordPayload,
  type TrackRecordView,
} from './api.ts';
import { fmt, Labeled, pct, pricingText, when, type MarketContext } from './shared.tsx';

export type BadgeState = { status: 'pending' } | { status: 'verified'; payload: BadgePayload } | { status: 'invalid'; problem: string };

/** Verifies every listing's badge (and that it names this listing and module). */
export function useBadges(listings: Listing[], trusted: ReadonlyMap<string, string>): Map<string, BadgeState> {
  const [badges, setBadges] = useState<Map<string, BadgeState>>(new Map());
  useEffect(() => {
    let live = true;
    void (async () => {
      const out = new Map<string, BadgeState>();
      for (const l of listings) {
        if (trusted.size === 0) {
          out.set(l.listing_id, { status: 'pending' });
          continue;
        }
        const v = await verifyEnvelope<BadgePayload>(l.badge, trusted);
        if (!v.ok) out.set(l.listing_id, { status: 'invalid', problem: v.problem });
        else if (v.value.type !== 'quantterminal.marketplace-badge' || v.value.listing_id !== l.listing_id || v.value.module_hash !== l.module_hash) {
          out.set(l.listing_id, { status: 'invalid', problem: 'the badge belongs to another listing or module' });
        } else out.set(l.listing_id, { status: 'verified', payload: v.value });
      }
      if (live) setBadges(out);
    })();
    return () => {
      live = false;
    };
  }, [listings, trusted]);
  return badges;
}

function BadgeView({ state }: { state: BadgeState | undefined }) {
  if (state === undefined || state.status === 'pending') return <span className="text-ink-muted">badge not verified yet</span>;
  if (state.status === 'invalid')
    return (
      <span data-testid="badge-invalid" className="text-down">
        badge invalid: {state.problem}
      </span>
    );
  const b = state.payload;
  return (
    <div data-testid="badge-verified" data-passed={b.passed} className="flex flex-col gap-0.5">
      <span>
        <span className={b.passed ? 'text-up' : 'text-down'}>{b.audit === 'six-checks' ? `Six checks ${b.passed ? 'passed' : 'failed'}` : 'Indicator audit passed'}</span>{' '}
        <span className="text-ink-muted">✓ signature verified in this browser</span>
      </span>
      {b.checks !== undefined && (
        <span className="flex flex-wrap gap-1">
          {Object.entries(b.checks).map(([name, ok]) => (
            <span key={name} data-testid="badge-check" data-check={name} data-passed={ok} className={`rounded px-1 ${ok ? 'bg-up/20 text-up' : 'bg-down/20 text-down'}`}>
              {name}
            </span>
          ))}
        </span>
      )}
      {b.metrics !== undefined && (
        <span className="text-ink-muted">
          Sharpe {fmt(b.metrics.sharpe)} · Sortino {fmt(b.metrics.sortino)} · max DD {pct(b.metrics.max_drawdown)} · return {pct(b.metrics.total_return)} · {b.metrics.trade_count ?? 0} trades
        </span>
      )}
      {b.audit === 'indicator' && (
        <span className="text-ink-muted">
          deterministic {String(b.deterministic)} · repaints {String(b.repaints)} · {fmt(b.fuel_per_bar, 0)} fuel per bar
        </span>
      )}
      <span className="text-ink-muted">
        on {b.data.bars} {b.data.timeframe} bars of {b.data.symbol}@{b.data.venue} ({when(b.data.first_ts)} → {when(b.data.last_ts)}), issued {when(b.issued_at)}
      </span>
    </div>
  );
}

function RunOutput({ result }: { result: RunResult }) {
  if ('outputs' in result) {
    return (
      <div data-testid="market-run-result" data-kind="indicator" data-bars={result.ts_open.length} className="flex flex-col gap-0.5">
        {Object.entries(result.outputs).map(([name, values]) => {
          const last = values.findLast((v) => v !== null && Number.isFinite(v));
          return (
            <span key={name}>
              {name}: last {fmt(last, 4)} ({values.filter((v) => v !== null).length} values)
            </span>
          );
        })}
        <span className="text-ink-muted">
          {result.ts_open.length} bars · {result.fuel.toLocaleString()} fuel{result.charge_id === undefined ? '' : ' · charged per run'}
        </span>
      </div>
    );
  }
  const m = result.metrics;
  return (
    <div data-testid="market-run-result" data-kind="strategy" data-trades={m.trade_count} className="flex flex-col gap-0.5">
      <span>
        {m.trade_count} trades · return {pct(m.total_return)} · Sharpe {fmt(m.sharpe)} · max DD {pct(m.max_drawdown)}
      </span>
      <span className="text-ink-muted">
        {result.ts_open.length} bars · {result.fuel.toLocaleString()} fuel{result.charge_id === undefined ? '' : ' · charged per run'}
      </span>
    </div>
  );
}

function verifiedRecord(view: TrackRecordView, trusted: ReadonlyMap<string, string>) {
  return verifyEnvelope<TrackRecordPayload>(view.envelope, trusted).then((v) => v.ok && v.value.record_id === view.record_id);
}

function Detail({ ctx, listing, badge, entitled }: { ctx: MarketContext; listing: Listing; badge: BadgeState | undefined; entitled: Entitlement | undefined }) {
  const { oms, me, run, busy } = ctx;
  const mine = listing.creator_id === me.user_id;
  const [history, setHistory] = useState<StageEntry[]>([]);
  const [paper, setPaper] = useState<PaperRecord | null>(null);
  const [linked, setLinked] = useState<{ view: TrackRecordView; ok: boolean }[]>([]);
  const [own, setOwn] = useState<TrackRecordView[]>([]);
  const [recordId, setRecordId] = useState('');
  const defaults = badge?.status === 'verified' ? badge.payload.data : null;
  const [form, setForm] = useState({ symbol: defaults?.symbol ?? '', venue: defaults?.venue ?? '', timeframe: defaults?.timeframe ?? '' });
  const [params, setParams] = useState<Record<string, number>>(() => Object.fromEntries(Object.entries(listing.manifest.params).map(([k, p]) => [k, p.default])));
  const [result, setResult] = useState<RunResult | null>(null);
  const [note, setNote] = useState('');

  useEffect(() => {
    if (defaults !== null) setForm((f) => (f.symbol === '' ? { symbol: defaults.symbol, venue: defaults.venue, timeframe: defaults.timeframe } : f));
  }, [defaults]);

  const load = async () => {
    const [h, records] = await Promise.all([fetchStages(oms, listing.listing_id), listingRecords(oms, listing.listing_id)]);
    setHistory(h);
    setLinked(await Promise.all(records.map(async (view) => ({ view, ok: await verifiedRecord(view, ctx.trusted) }))));
    setPaper(listing.kind === 'strategy' ? await paperRecord(oms, listing.listing_id) : null);
    setOwn(mine ? await trackRecords(oms, me.user_id) : []);
  };

  useEffect(() => {
    setResult(null);
    void run(load);
    // Reloaded when another listing is selected or after an action changes it.
  }, [listing.listing_id, listing.stage, ctx.trusted]); // load reads the current listing

  const canRun = mine || me.admin || entitled?.active === true;

  return (
    <div data-testid="market-detail" data-listing={listing.listing_id} data-stage={listing.stage ?? ''} className="flex flex-col gap-1.5">
      <span className="text-sm font-semibold">{listing.title}</span>
      <span className="text-ink-muted">
        {listing.kind} by {listing.creator_name} · {listing.manifest.name} v{listing.manifest.version} · module {listing.module_hash.slice(0, 16)}… · {pricingText(listing.pricing)} ·{' '}
        {listing.subscribers} subscribers
      </span>
      {listing.description !== '' && <span className="whitespace-pre-wrap">{listing.description}</span>}
      <BadgeView state={badge} />

      {listing.kind === 'strategy' && (
        <div className="flex flex-col gap-0.5 rounded-md bg-panel-raised p-1.5">
          <span className="font-semibold">
            Graduation: <span data-testid="market-stage">{listing.stage}</span>
          </span>
          {history.map((h) => (
            <span key={`${h.stage}-${h.ts}`} className="text-ink-muted">
              {when(h.ts)} {h.stage}: {h.reason}
            </span>
          ))}
          {paper !== null && (
            <span data-testid="market-paper" data-trades={paper.trades}>
              Paper record: {paper.trades} trades over {fmt(paper.days, 1)} days, net {fmt(paper.net_pnl)}
              {paper.track_record !== null && ` · Sharpe ${fmt(paper.track_record.sharpe)} · max DD ${pct(paper.track_record.max_drawdown)}`}
            </span>
          )}
          {(mine || me.admin) && (
            <div className="flex flex-wrap gap-1">
              <button type="button" className={button} data-testid="market-promote" disabled={busy || listing.stage !== 'validated'} onClick={() => void run(async () => {
 await promote(oms, listing.listing_id);
 await ctx.refresh();
})}>
                Promote to live
              </button>
              <input aria-label="Suspension note" className={`${input} w-32`} value={note} placeholder="note" onChange={(e) => setNote(e.target.value)} />
              <button type="button" className={button} data-testid="market-suspend" disabled={busy || listing.stage === 'suspended'} onClick={() => void run(async () => {
 await suspend(oms, listing.listing_id, note);
 await ctx.refresh();
})}>
                Suspend
              </button>
              {listing.pricing.model === 'performance' && (
                <button type="button" className={button} data-testid="market-settle" disabled={busy} onClick={() => void run(async () => {
 await settle(oms, listing.listing_id);
})}>
                  Settle fees
                </button>
              )}
            </div>
          )}
        </div>
      )}

      <div className="flex flex-col gap-0.5 rounded-md bg-panel-raised p-1.5">
        <span className="font-semibold">Verified track records</span>
        {linked.length === 0 && <span className="text-ink-muted">None linked.</span>}
        {linked.map(({ view, ok }) => (
          <span key={view.record_id} data-testid="listing-record" data-verified={ok}>
            {view.provider} {view.account.slice(0, 10)} · return {pct(view.record.metrics.total_return)} · Sharpe {fmt(view.record.metrics.sharpe)} · max DD {pct(view.record.metrics.max_drawdown)}{' '}
            <span className={ok ? 'text-up' : 'text-down'}>{ok ? '✓ verified' : '✗ signature invalid'}</span>
          </span>
        ))}
        {mine && own.length > 0 && (
          <div className="flex gap-1">
            <select aria-label="Track record" data-testid="market-link-record" className={input} value={recordId} onChange={(e) => setRecordId(e.target.value)}>
              <option value="">Link one of my records…</option>
              {own.map((r) => (
                <option key={r.record_id} value={r.record_id}>
                  {r.provider} {r.account.slice(0, 12)} ({when(r.created_at)})
                </option>
              ))}
            </select>
            <button type="button" className={button} disabled={busy || recordId === ''} onClick={() => void run(async () => {
 await linkRecord(oms, listing.listing_id, recordId);
 await load();
})}>
              Link
            </button>
          </div>
        )}
        {mine && own.length > 0 && <span className="text-ink-muted">Linking shows the record's account and balances to everyone who can open this listing.</span>}
      </div>

      <div className="flex flex-col gap-1 rounded-md bg-panel-raised p-1.5">
        <div className="flex items-center gap-1">
          <span className="font-semibold">Run on the server</span>
          {!mine && entitled?.active !== true && (
            <button type="button" className={button} data-testid="market-subscribe" disabled={busy || listing.status !== 'listed'} onClick={() => void run(async () => {
 await subscribe(oms, listing.listing_id);
 await ctx.refresh();
})}>
              Subscribe ({pricingText(listing.pricing)})
            </button>
          )}
          {!mine && entitled?.active === true && (
            <>
              <span data-testid="market-entitled" className="text-up">
                Subscribed{entitled.active_until === null ? '' : ` until ${when(entitled.active_until)}`}
              </span>
              <button type="button" className={button} data-testid="market-unsubscribe" disabled={busy} onClick={() => void run(async () => {
 await unsubscribe(oms, listing.listing_id);
 await ctx.refresh();
})}>
                Unsubscribe
              </button>
            </>
          )}
          {mine && (
            <button type="button" className={button} data-testid="market-delist" disabled={busy || listing.status !== 'listed'} onClick={() => void run(async () => {
 await delist(oms, listing.listing_id);
 await ctx.refresh();
})}>
              Delist
            </button>
          )}
        </div>
        <div className="grid grid-cols-3 gap-1">
          <input aria-label="Symbol" data-testid="market-run-symbol" className={input} value={form.symbol} onChange={(e) => setForm({ ...form, symbol: e.target.value })} />
          <input aria-label="Venue" data-testid="market-run-venue" className={input} value={form.venue} onChange={(e) => setForm({ ...form, venue: e.target.value })} />
          <input aria-label="Timeframe" data-testid="market-run-timeframe" className={input} value={form.timeframe} onChange={(e) => setForm({ ...form, timeframe: e.target.value })} />
        </div>
        {Object.entries(listing.manifest.params).map(([name, p]) => (
          <Labeled key={name} label={`${name} (${p.min}–${p.max})`}>
            <input
              type="number"
              data-testid={`market-param-${name}`}
              className={`${input} w-24`}
              min={p.min}
              max={p.max}
              step={p.step}
              value={params[name] ?? p.default}
              onChange={(e) => setParams({ ...params, [name]: Number(e.target.value) })}
            />
          </Labeled>
        ))}
        <button
          type="button"
          className={button}
          data-testid="market-run"
          disabled={busy || !canRun || form.symbol === '' || form.venue === '' || form.timeframe === ''}
          onClick={() => void run(async () => setResult(await runListing(oms, listing.listing_id, { ...form, params })))}
        >
          Run {listing.kind === 'strategy' ? 'backtest' : 'indicator'}
        </button>
        {result !== null && <RunOutput result={result} />}
      </div>
    </div>
  );
}

export function Listings({ ctx }: { ctx: MarketContext }) {
  const badges = useBadges(ctx.listings, ctx.trusted);
  const [selected, setSelected] = useState<string | null>(null);
  const [held, setHeld] = useState<Entitlement[]>([]);
  const [kind, setKind] = useState<'all' | 'indicator' | 'strategy'>('all');

  useEffect(() => {
    void fetchEntitlements(ctx.oms).then(setHeld, () => setHeld([]));
  }, [ctx.listings, ctx.oms]);

  const shown = useMemo(() => ctx.listings.filter((l) => kind === 'all' || l.kind === kind), [ctx.listings, kind]);
  const listing = ctx.listings.find((l) => l.listing_id === selected) ?? null;

  return (
    <div className="grid h-full grid-cols-[minmax(18rem,1fr)_minmax(24rem,1.6fr)] gap-2 overflow-hidden">
      <div className="flex flex-col gap-1 overflow-auto">
        <select aria-label="Kind" className={input} value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
          <option value="all">All listings</option>
          <option value="strategy">Strategies</option>
          <option value="indicator">Indicators</option>
        </select>
        <div data-testid="market-listings" className="flex flex-col gap-1">
          {shown.length === 0 && <span className="text-ink-muted">No listings yet.</span>}
          {shown.map((l) => {
            const b = badges.get(l.listing_id);
            return (
              <button
                type="button"
                key={l.listing_id}
                data-testid="market-listing"
                data-listing={l.listing_id}
                data-kind={l.kind}
                data-badge={b?.status ?? 'pending'}
                data-passed={b?.status === 'verified' ? b.payload.passed : ''}
                data-stage={l.stage ?? ''}
                className={`flex flex-col items-start rounded-md p-2 text-left ${selected === l.listing_id ? 'bg-edge-strong' : 'bg-panel-raised hover:bg-panel-hover'}`}
                onClick={() => setSelected(l.listing_id)}
              >
                <span className="font-semibold">{l.title}</span>
                <span className="text-ink-muted">
                  {l.kind} · {l.creator_name} · {pricingText(l.pricing)}
                  {l.stage !== null && ` · ${l.stage}`}
                </span>
                <span className={b?.status === 'verified' ? (b.payload.passed ? 'text-up' : 'text-down') : b?.status === 'invalid' ? 'text-down' : 'text-ink-muted'}>
                  {b?.status === 'verified' ? `${b.payload.audit === 'six-checks' ? 'six checks' : 'audit'} ${b.payload.passed ? 'passed' : 'failed'} ✓` : b?.status === 'invalid' ? 'badge invalid' : 'verifying badge…'}
                </span>
              </button>
            );
          })}
        </div>
      </div>
      <div className="overflow-auto">
        {listing === null ? (
          <span className="text-ink-muted">Choose a listing.</span>
        ) : (
          <Detail key={listing.listing_id} ctx={ctx} listing={listing} badge={badges.get(listing.listing_id)} entitled={held.find((e) => e.listing_id === listing.listing_id)} />
        )}
      </div>
    </div>
  );
}
