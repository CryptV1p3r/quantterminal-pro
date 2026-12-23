/**
 * The creator marketplace on the OMS: listings with badges verified in this browser, listing a
 * module, copy trading, verified track records, and charges and disputes.
 */

import { RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';

import { useOms } from '../oms/session.tsx';
import { useAttestationKey } from '../oms/useAttestationKey.ts';
import { ConnectOms } from '../ui/ConnectOms.tsx';
import { PanelTabs } from '../ui/PanelTabs.tsx';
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
  defaults: AuditDefaults | null;
}

export function MarketplacePanel({ defaults }: Props) {
  const { session } = useOms();
  const oms = session.connection;
  const me = session.me;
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
    <div data-testid="market-panel" className="flex h-full flex-col overflow-hidden text-xs">
      <PanelTabs tabs={TABS} value={tab} onChange={setTab} label="Marketplace" testId="market-tab" />
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-hidden p-2">
        {me === null ? (
          <ConnectOms panel="market">Sign in to the OMS to browse, list and copy modules.</ConnectOms>
        ) : (
          <div className="flex min-w-0 items-center gap-2 text-ink-muted">
            <span className="min-w-0 flex-1 truncate">
              Signed in as <span className="text-ink">{me.name}</span>
              {key !== null && (
                <span data-testid="market-key" data-key-id={key.key_id} title={`Badges are checked in this browser against the OMS attestation key ${key.key_id}`}>
                  {' '}
                  · attestation key <span className="font-mono text-[13px]">{key.key_id}</span>
                </span>
              )}
            </span>
            <button
              type="button"
              aria-label="Refresh listings"
              title="Refresh listings"
              data-testid="market-refresh"
              disabled={busy}
              className="grid size-6 shrink-0 place-items-center rounded hover:bg-panel-hover hover:text-ink disabled:opacity-40"
              onClick={() => void run(refresh)}
            >
              <RefreshCw className="size-3.5" />
            </button>
          </div>
        )}
        {problem !== null && <span className="text-down">Attestation key refused: {problem}</span>}
        {error !== null && (
          <span data-testid="market-error" className="text-down">
            {error}
          </span>
        )}
        {ctx !== null && (
          <div className="min-h-0 flex-1">
            {tab === 'listings' && <Listings ctx={ctx} />}
            {tab === 'publish' && <Publish ctx={ctx} defaults={defaults} />}
            {tab === 'copy' && <CopyTrading ctx={ctx} />}
            {tab === 'records' && <TrackRecords ctx={ctx} />}
            {tab === 'billing' && <Billing ctx={ctx} />}
          </div>
        )}
      </div>
    </div>
  );
}
