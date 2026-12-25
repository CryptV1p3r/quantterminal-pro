/**
 * Verified live track records. The OMS reads the account's history through read-only APIs and
 * signs the computed record; this tab verifies each signature in the browser.
 *
 * * Hyperliquid: the wallet signs a challenge (EIP-191 `personal_sign`, which authorizes no
 *   transaction) to prove the address is the user's; the history is public.
 * * Binance: a read-only API key and secret. The OMS refuses keys with trading or withdrawal
 *   permission, and stores neither.
 * * IBKR: a Flex Web Service token and query id, used once and not stored.
 *
 * The credentials stay in this component's state until sent, are sent once, and are cleared.
 */

import { useCallback, useEffect, useState } from 'react';

import { verifyEnvelope } from '../oms/attest.ts';
import { button, input } from '../ui/panelStyles.ts';
import { hyperliquidChallenge, trackRecords, verifyBinance, verifyHyperliquid, verifyIbkr, type Challenge, type TrackRecordPayload, type TrackRecordView } from './api.ts';
import { challengeProblem } from './challenge.ts';
import { fmt, Labeled, pct, when, type MarketContext } from './shared.tsx';

interface Eip1193 {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
}

function wallet(): Eip1193 | null {
  const w = (window as unknown as { ethereum?: Eip1193 }).ethereum;
  return w !== undefined && typeof w.request === 'function' ? w : null;
}

function hexUtf8(text: string): string {
  return `0x${Array.from(new TextEncoder().encode(text), (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

export function TrackRecords({ ctx }: { ctx: MarketContext }) {
  const { oms, run, busy } = ctx;
  const [records, setRecords] = useState<{ view: TrackRecordView; ok: boolean }[]>([]);
  const [address, setAddress] = useState('');
  const [challenge, setChallenge] = useState<Challenge | null>(null);
  /** The account the challenge was asked for. */
  const [challengeAddress, setChallengeAddress] = useState('');
  const [signature, setSignature] = useState('');
  const [window_, setWindow] = useState('allTime');
  const [apiKey, setApiKey] = useState('');
  const [apiSecret, setApiSecret] = useState('');
  const [snapshot, setSnapshot] = useState<'SPOT' | 'FUTURES'>('SPOT');
  const [flexToken, setFlexToken] = useState('');
  const [queryId, setQueryId] = useState('');

  const load = useCallback(async () => {
    const views = await trackRecords(oms);
    setRecords(
      await Promise.all(
        views.map(async (view) => {
          const v = await verifyEnvelope<TrackRecordPayload>(view.envelope, ctx.trusted);
          return { view, ok: v.ok && v.value.record_id === view.record_id && v.value.type === 'quantterminal.track-record' };
        }),
      ),
    );
  }, [oms, ctx.trusted]);

  useEffect(() => {
    void run(load);
  }, [load]); // run only reports errors

  const problem = challenge === null ? null : challengeProblem(challenge.message, { address: challengeAddress, userId: ctx.me.user_id, serverKeys: [...ctx.trusted.keys()] });

  const sign = async () => {
    const w = wallet();
    if (w === null || challenge === null || problem !== null) return;
    const accounts = (await w.request({ method: 'eth_requestAccounts' })) as string[];
    const from = accounts.find((a) => a.toLowerCase() === challengeAddress.toLowerCase());
    if (from === undefined) throw new Error(`the wallet did not offer ${challengeAddress}`);
    setSignature(String(await w.request({ method: 'personal_sign', params: [hexUtf8(challenge.message), from] })));
  };

  return (
    <div className="grid h-full grid-cols-[minmax(18rem,1fr)_minmax(24rem,1.6fr)] gap-3 overflow-hidden">
      <div className="flex flex-col gap-1 overflow-auto">
        <span className="font-semibold">Hyperliquid (wallet signature)</span>
        <input aria-label="Hyperliquid address" data-testid="tr-hl-address" className={input} placeholder="0x…" value={address} onChange={(e) => setAddress(e.target.value.trim())} />
        <button
          type="button"
          className={button}
          disabled={busy || !/^0x[0-9a-fA-F]{40}$/.test(address)}
          onClick={() =>
            void run(async () => {
              setChallenge(await hyperliquidChallenge(oms, address));
              setChallengeAddress(address);
            })
          }
        >
          Get challenge
        </button>
        {problem !== null && (
          <span data-testid="tr-hl-problem" role="alert" className="text-down">
            {problem}
          </span>
        )}
        {challenge !== null && problem === null && (
          <>
            <pre data-testid="tr-hl-message" className="whitespace-pre-wrap rounded bg-panel-edge p-1">
              {challenge.message}
            </pre>
            {wallet() !== null ? (
              <button type="button" className={button} disabled={busy} onClick={() => void run(sign)}>
                Sign with wallet
              </button>
            ) : (
              <span className="text-ink-muted">No browser wallet: sign this message elsewhere and paste the signature.</span>
            )}
            <input aria-label="Signature" className={input} placeholder="0x… signature" value={signature} onChange={(e) => setSignature(e.target.value.trim())} />
            <Labeled label="Window">
              <select aria-label="Window" className={input} value={window_} onChange={(e) => setWindow(e.target.value)}>
                {['day', 'week', 'month', 'allTime', 'perpDay', 'perpWeek', 'perpMonth', 'perpAllTime'].map((w) => (
                  <option key={w}>{w}</option>
                ))}
              </select>
            </Labeled>
            <button
              type="button"
              className={button}
              disabled={busy || signature === ''}
              onClick={() =>
                void run(async () => {
                  await verifyHyperliquid(oms, challenge.challenge_id, signature, window_);
                  setChallenge(null);
                  setSignature('');
                  await load();
                })
              }
            >
              Verify
            </button>
          </>
        )}

        <span className="mt-2 font-semibold">Binance (read-only API key)</span>
        <input aria-label="Binance API key" type="password" autoComplete="off" className={input} placeholder="API key" value={apiKey} onChange={(e) => setApiKey(e.target.value)} />
        <input aria-label="Binance API secret" type="password" autoComplete="off" className={input} placeholder="API secret" value={apiSecret} onChange={(e) => setApiSecret(e.target.value)} />
        <Labeled label="Wallet">
          <select aria-label="Binance wallet" className={input} value={snapshot} onChange={(e) => setSnapshot(e.target.value as 'SPOT' | 'FUTURES')}>
            <option value="SPOT">Spot</option>
            <option value="FUTURES">USD-M futures</option>
          </select>
        </Labeled>
        <button
          type="button"
          className={button}
          disabled={busy || apiKey === '' || apiSecret === ''}
          onClick={() =>
            void run(async () => {
              try {
                await verifyBinance(oms, apiKey, apiSecret, snapshot);
              } finally {
                setApiKey('');
                setApiSecret('');
              }
              await load();
            })
          }
        >
          Verify
        </button>

        <span className="mt-2 font-semibold">IBKR (Flex Web Service)</span>
        <input aria-label="Flex token" type="password" autoComplete="off" className={input} placeholder="Flex token" value={flexToken} onChange={(e) => setFlexToken(e.target.value)} />
        <input aria-label="Flex query id" className={input} placeholder="query id" value={queryId} onChange={(e) => setQueryId(e.target.value.trim())} />
        <button
          type="button"
          className={button}
          disabled={busy || flexToken === '' || queryId === ''}
          onClick={() =>
            void run(async () => {
              try {
                await verifyIbkr(oms, flexToken, queryId);
              } finally {
                setFlexToken('');
              }
              await load();
            })
          }
        >
          Verify
        </button>
        <span className="text-ink-muted">This page sends your credentials once over your OMS connection, then clears them. The OMS does not store or log them, and it refuses keys that can trade or withdraw.</span>
      </div>
      <div data-testid="track-records" className="flex flex-col gap-1.5 overflow-auto">
        <span className="text-ink-muted">Only you and the server's administrator see your records. Linking one to a listing shows its account and balances to everyone who can open the listing.</span>
        {records.length === 0 && <span className="text-ink-muted">No verified track records yet.</span>}
        {records.map(({ view, ok }) => {
          const m = view.record.metrics;
          return (
            <div key={view.record_id} data-testid="track-record" data-record={view.record_id} data-verified={ok} className="rounded-md bg-panel-raised p-1.5">
              <div className="flex flex-wrap gap-2">
                <span className="font-semibold">{view.user_name}</span>
                <span>
                  {view.provider} {view.account}
                </span>
                <span className={ok ? 'text-up' : 'text-down'}>{ok ? '✓ signature verified' : '✗ signature invalid'}</span>
              </div>
              <div className="text-ink-muted">
                {when(m.start_ts)} → {when(m.end_ts)} ({m.points} points, {view.record.window}) · return {pct(m.total_return)} · CAGR {pct(m.cagr)} · Sharpe {fmt(m.sharpe)} · Sortino{' '}
                {fmt(m.sortino)} · max DD {pct(m.max_drawdown)} · net {fmt(view.record.net_pnl)} {view.record.currency}
                {view.record.flows_adjusted ? ' (deposits and withdrawals excluded)' : ''}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
