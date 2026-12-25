/**
 * Listing a creator module: the compiled `.wasm` is read here, its SHA-256 shown before upload
 * (the module hash the badge will carry), then sent once to the OMS, which audits it in its
 * sandbox and signs the badge. The OMS never serves the module back.
 */

import { useState } from 'react';

import { sha256Hex } from '@quantterminal/sdk/certificates';
import { button, input } from '../ui/panelStyles.ts';
import { createListing, moduleBase64, type Listing, type PricingModel } from './api.ts';
import { Labeled, type MarketContext } from './shared.tsx';

export interface AuditDefaults {
  symbol: string;
  venue: string;
  timeframe: string;
}

export function Publish({ ctx, defaults }: { ctx: MarketContext; defaults: AuditDefaults | null }) {
  const { oms, me, run, busy } = ctx;
  const [file, setFile] = useState<{ name: string; bytes: Uint8Array; sha256: string } | null>(null);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [model, setModel] = useState<PricingModel>('free');
  const [price, setPrice] = useState('10');
  const [period, setPeriod] = useState('30');
  const [perRun, setPerRun] = useState('0.5');
  const [feeRate, setFeeRate] = useState('0.2');
  const [currency, setCurrency] = useState('USD');
  const [audit, setAudit] = useState<AuditDefaults>(defaults ?? { symbol: '', venue: '', timeframe: '' });
  const [leaderAccount, setLeaderAccount] = useState(me.accounts[0] ?? '');
  const [leaderEquity, setLeaderEquity] = useState('10000');
  const [listed, setListed] = useState<Listing | null>(null);

  const choose = async (picked: File | undefined) => {
    setListed(null);
    if (picked === undefined) return setFile(null);
    const bytes = new Uint8Array(await picked.arrayBuffer());
    setFile({ name: picked.name, bytes, sha256: await sha256Hex(bytes) });
    if (title === '') setTitle(picked.name.replace(/\.wasm$/i, '').replace(/[_-]+/g, ' '));
  };

  const publish = () =>
    run(async () => {
      if (file === null) return;
      const listing = await createListing(oms, {
        title,
        description,
        module: moduleBase64(file.bytes),
        pricing: {
          model,
          currency,
          ...(model === 'subscription' ? { price: Number(price), period_days: Number(period) } : {}),
          ...(model === 'usage' ? { price_per_run: Number(perRun) } : {}),
          ...(model === 'performance' ? { fee_rate: Number(feeRate) } : {}),
        },
        ...(audit.symbol !== '' && audit.venue !== '' && audit.timeframe !== '' ? { audit } : {}),
        ...(leaderAccount !== '' ? { leader_account: leaderAccount, leader_equity: Number(leaderEquity) } : {}),
      });
      if (listing.module_hash !== file.sha256) throw new Error('the OMS listed a different module than the one uploaded');
      setListed(listing);
      await ctx.refresh();
    });

  return (
    <div className="grid h-full grid-cols-2 gap-3 overflow-auto">
      <div className="flex flex-col gap-1">
        <span className="font-semibold">Module</span>
        <input type="file" accept=".wasm,application/wasm" data-testid="market-module-file" onChange={(e) => void choose(e.target.files?.[0])} />
        {file !== null && (
          <span data-testid="market-module-hash" data-hash={file.sha256} className="text-ink-muted">
            {file.name}: {file.bytes.length.toLocaleString()} bytes, SHA-256 {file.sha256.slice(0, 16)}…
          </span>
        )}
        <span className="text-ink-muted">
          Modules use ABI v1 (no imports; manifest in the `qt.manifest` section; see crates/creator-modules). The OMS runs them in a fuel-metered sandbox without host access and
          does not hand the file out. It puts a strategy through the six checks, and an indicator through a determinism and repaint audit. The signed result is the listing&apos;s badge,
          passed or failed.
        </span>
        <Labeled label="Title">
          <input aria-label="Title" data-testid="market-title" className={`${input} w-56`} value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} />
        </Labeled>
        <textarea aria-label="Description" data-testid="market-description" className={`${input} h-16 resize-none`} maxLength={4000} value={description} onChange={(e) => setDescription(e.target.value)} />
      </div>
      <div className="flex flex-col gap-1">
        <span className="font-semibold">Pricing</span>
        <Labeled label="Model">
          <select aria-label="Pricing model" data-testid="market-pricing" className={input} value={model} onChange={(e) => setModel(e.target.value as PricingModel)}>
            <option value="free">Free</option>
            <option value="subscription">Subscription</option>
            <option value="usage">Per run</option>
            <option value="performance">Performance fee (copy trading)</option>
          </select>
        </Labeled>
        {model === 'subscription' && (
          <>
            <Labeled label="Price">
              <input type="number" data-testid="market-price" className={`${input} w-24`} value={price} onChange={(e) => setPrice(e.target.value)} />
            </Labeled>
            <Labeled label="Period (days)">
              <input type="number" className={`${input} w-24`} value={period} onChange={(e) => setPeriod(e.target.value)} />
            </Labeled>
          </>
        )}
        {model === 'usage' && (
          <Labeled label="Price per run">
            <input type="number" data-testid="market-price-run" className={`${input} w-24`} value={perRun} onChange={(e) => setPerRun(e.target.value)} />
          </Labeled>
        )}
        {model === 'performance' && (
          <Labeled label="Fee rate (0–0.5)">
            <input type="number" step="0.01" data-testid="market-fee-rate" className={`${input} w-24`} value={feeRate} onChange={(e) => setFeeRate(e.target.value)} />
          </Labeled>
        )}
        <Labeled label="Currency">
          <input aria-label="Currency" className={`${input} w-24`} value={currency} onChange={(e) => setCurrency(e.target.value.toUpperCase())} />
        </Labeled>
        <span className="mt-1 font-semibold">Audit data (bars in the OMS lake)</span>
        <div className="grid grid-cols-3 gap-1">
          <input aria-label="Audit symbol" data-testid="market-audit-symbol" className={input} placeholder="symbol" value={audit.symbol} onChange={(e) => setAudit({ ...audit, symbol: e.target.value })} />
          <input aria-label="Audit venue" data-testid="market-audit-venue" className={input} placeholder="venue" value={audit.venue} onChange={(e) => setAudit({ ...audit, venue: e.target.value })} />
          <input aria-label="Audit timeframe" data-testid="market-audit-timeframe" className={input} placeholder="1h" value={audit.timeframe} onChange={(e) => setAudit({ ...audit, timeframe: e.target.value })} />
        </div>
        <span className="mt-1 font-semibold">Copy trading (strategies)</span>
        <Labeled label="Leader account">
          <select aria-label="Leader account" data-testid="market-leader" className={input} value={leaderAccount} onChange={(e) => setLeaderAccount(e.target.value)}>
            <option value="">none</option>
            {me.accounts.map((a) => (
              <option key={a} value={a}>
                {a}
              </option>
            ))}
          </select>
        </Labeled>
        <Labeled label="Leader equity">
          <input type="number" data-testid="market-leader-equity" className={`${input} w-24`} value={leaderEquity} onChange={(e) => setLeaderEquity(e.target.value)} />
        </Labeled>
        <span className="text-ink-muted">
          Send an order with this module's hash within the bar in which the strategy opens a position: followers copy the first one, and your paper record counts it. The equity sizes the copies.
        </span>
        <button type="button" className={button} data-testid="market-publish" disabled={busy || file === null || title.trim() === ''} onClick={() => void publish()}>
          Audit and list
        </button>
        {listed !== null && (
          <span data-testid="market-listed" data-listing={listed.listing_id} className="text-up">
            Listed {listed.title} ({listed.listing_id}); the module hash matches the upload.
          </span>
        )}
      </div>
    </div>
  );
}
