/**
 * The creator marketplace on the OMS: listings with badges verified in this browser, listing a
 * module, copy trading, verified track records, and charges and disputes.
 */

import { useCallback, useEffect, useState } from 'react';

import type { Me } from '../collab/api.ts';
import { useAttestationKey } from '../oms/useAttestationKey.ts';
import type { OmsConnection } from '../screener/omsAlerts.ts';
import { button, OmsFields } from '../ui/OmsFields.tsx';
import { listings as fetchListings, type Listing } from './api.ts';
import { Billing } from './Billing.tsx';
import { CopyTrading } from './CopyTrading.tsx';
import { Listings } from './Listings.tsx';
import { Publish, type AuditDefaults } from './Publish.tsx';
import { message, type MarketContext } from './shared.tsx';
import { TrackRecords } from './TrackRecords.tsx';

const TABS = [
  { id: 'listings', label: 'Listings' },
  { id: 'publish', label: 'List a module' },
  { id: 'copy', label: 'Copy trading' },
  { id: 'records', label: 'Track records' },
  { id: 'billing', label: 'Charges & disputes' },
] as const;

type Tab = (typeof TABS)[number]['id'];

interface Props {
  oms: OmsConnection;
  onOms: (oms: OmsConnection) => void;
  me: Me | null;
  onConnect: () => Promise<void>;
  defaults: AuditDefaults | null;
}

export function MarketplacePanel({ oms, onOms, me, onConnect, defaults }: Props) {
  const [tab, setTab] = useState<Tab>('listings');
  const [listings, setListings] = useState<Listing[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { key, problem, trusted } = useAttestationKey(oms, me);

  const run = useCallback(async (task: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await task();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }, []);

  const refresh = useCallback(async () => {
    setListings(await fetchListings(oms));
  }, [oms]);

  useEffect(() => {
    if (me !== null) void run(refresh);
  }, [me, refresh, run]);

  const ctx: MarketContext | null = me === null ? null : { oms, me, trusted, listings, refresh, run, busy };

  return (
    <div data-testid="market-panel" className="flex h-full flex-col gap-2 overflow-hidden p-2 text-xs">
      <div className="flex flex-wrap items-center gap-1">
        <OmsFields oms={oms} onOms={onOms} testId="market" />
        <button type="button" className={button} data-testid="market-connect" onClick={() => void run(async () => (me === null ? onConnect() : refresh()))}>
          {me === null ? 'Sign in' : 'Refresh'}
        </button>
        {me !== null && <span className="text-ink-muted">as {me.name}</span>}
        {key !== null && (
          <span data-testid="market-key" data-key-id={key.key_id} className="text-ink-muted">
            · badges checked against attestation key {key.key_id}
          </span>
        )}
        {problem !== null && <span className="text-down">attestation key refused: {problem}</span>}
        <span className="ml-auto flex gap-1">
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              data-testid={`market-tab-${t.id}`}
              aria-pressed={tab === t.id}
              className={`rounded border px-2 py-0.5 ${tab === t.id ? 'border-accent bg-accent/15 text-accent' : 'border-panel-edge text-ink-muted hover:bg-panel-edge'}`}
              onClick={() => setTab(t.id)}
            >
              {t.label}
            </button>
          ))}
        </span>
      </div>
      {error !== null && (
        <span data-testid="market-error" className="text-down">
          {error}
        </span>
      )}
      <div className="min-h-0 flex-1">
        {ctx === null ? (
          <span className="text-ink-muted">Sign in to the OMS to browse the marketplace.</span>
        ) : (
          <>
            {tab === 'listings' && <Listings ctx={ctx} />}
            {tab === 'publish' && <Publish ctx={ctx} defaults={defaults} />}
            {tab === 'copy' && <CopyTrading ctx={ctx} />}
            {tab === 'records' && <TrackRecords ctx={ctx} />}
            {tab === 'billing' && <Billing ctx={ctx} />}
          </>
        )}
      </div>
    </div>
  );
}
