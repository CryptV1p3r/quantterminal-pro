/**
 * The accountability feed: publish a call from one of your own live brackets (the screen runs
 * first, and a blocked call is never published), read the feed with each call's execution
 * ticket and outcome, rank authors by risk-adjusted reputation, and re-verify the whole signed
 * ledger in this browser against the pinned attestation key.
 */

import { useCallback, useEffect, useState } from 'react';

import type { ScreenReport } from '@quantterminal/quant-wasm/social';
import type { Me } from '../collab/api.ts';
import { verifyLedger, type LedgerCheck } from '../oms/attest.ts';
import { useAttestationKey } from '../oms/useAttestationKey.ts';
import type { OmsConnection } from '../screener/omsAlerts.ts';
import { button, card, input, OmsFields } from '../ui/OmsFields.tsx';
import {
  author as fetchAuthor,
  feed as fetchFeed,
  leaderboard as fetchLeaderboard,
  ledgerEntries,
  liveBrackets,
  publishCall,
  screenCall,
  ScreenBlocked,
  serverCheck,
  type AuthorReputation,
  type BracketSummary,
  type ChainReport,
  type SignalView,
} from './api.ts';

interface Props {
  oms: OmsConnection;
  onOms: (oms: OmsConnection) => void;
  me: Me | null;
  onConnect: () => Promise<void>;
}

const REFRESH_MS = 5_000;

const fmt = (v: number | null | undefined, digits = 2) => (v === null || v === undefined || !Number.isFinite(v) ? '–' : v.toFixed(digits));
const short = (hash: string) => `${hash.slice(0, 8)}…`;
const when = (ms: number) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function ScreenSummary({ report, testId }: { report: Pick<ScreenReport, 'score' | 'verdict' | 'findings'>; testId: string }) {
  const tone = report.verdict === 'block' ? 'text-down' : report.verdict === 'flag' ? 'text-amber-400' : 'text-up';
  return (
    <div data-testid={testId} data-verdict={report.verdict} className="flex flex-col gap-0.5">
      <span>
        Screen: <span className={tone}>{report.verdict}</span> (score {fmt(report.score)})
      </span>
      {report.findings.map((f) => (
        <span key={f.code} data-testid="screen-finding" data-code={f.code} className="text-ink-muted">
          {f.code} +{fmt(f.weight)}: {f.detail}
        </span>
      ))}
    </div>
  );
}

export function SocialPanel({ oms, onOms, me, onConnect }: Props) {
  const [error, setError] = useState<string | null>(null);
  const { key, problem: keyProblem, trusted } = useAttestationKey(oms, me);
  const [brackets, setBrackets] = useState<BracketSummary[]>([]);
  const [orderId, setOrderId] = useState('');
  const [text, setText] = useState('');
  const [preview, setPreview] = useState<ScreenReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [signals, setSignals] = useState<SignalView[]>([]);
  const [mineOnly, setMineOnly] = useState(false);
  const [board, setBoard] = useState<AuthorReputation[]>([]);
  const [selected, setSelected] = useState<AuthorReputation | null>(null);
  const [check, setCheck] = useState<{ local: LedgerCheck; server: ChainReport } | null>(null);

  const refresh = useCallback(async () => {
    if (me === null) return;
    try {
      const [list, top, live] = await Promise.all([
        fetchFeed(oms, mineOnly ? { author_id: me.user_id, limit: 200 } : { limit: 200 }),
        fetchLeaderboard(oms, 50),
        liveBrackets(oms),
      ]);
      setSignals(list);
      setBoard(top);
      setBrackets(live.filter((b) => !b.terminal));
      setError(null);
    } catch (e) {
      setError(message(e));
    }
  }, [me, oms, mineOnly]);

  useEffect(() => {
    if (me === null) return;
    void refresh();
    const timer = window.setInterval(() => void refresh(), REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [me, refresh]);

  useEffect(() => {
    setPreview(null);
  }, [orderId, text]);

  const run = async (task: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await task();
    } catch (e) {
      if (e instanceof ScreenBlocked) setPreview(e.report);
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };

  const canPublish = me !== null && orderId !== '' && text.trim() !== '';

  return (
    <div data-testid="social-panel" className="grid h-full grid-cols-[minmax(17rem,1fr)_minmax(22rem,1.6fr)_minmax(17rem,1fr)] gap-2 overflow-hidden p-2 text-xs">
      <div className={`${card} overflow-auto`}>
        <div className="flex flex-wrap items-center gap-1">
          <OmsFields oms={oms} onOms={onOms} testId="social" />
          <button type="button" className={button} data-testid="social-connect" onClick={() => void run(onConnect)}>
            {me === null ? 'Sign in' : 'Refresh'}
          </button>
        </div>
        {me !== null && (
          <span data-testid="social-me" className="text-ink-muted">
            Publishing as <span className="text-ink">{me.name}</span>
          </span>
        )}
        {key !== null && (
          <span data-testid="ledger-key" data-key-id={key.key_id} className="text-ink-muted">
            Attestation key {key.key_id} (pinned)
          </span>
        )}
        {keyProblem !== null && <span className="text-down">Attestation key refused: {keyProblem}</span>}
        <span className="font-semibold">Publish a call</span>
        <select aria-label="Bracket" data-testid="social-bracket" className={input} value={orderId} onChange={(e) => setOrderId(e.target.value)}>
          <option value="">Choose one of your live brackets…</option>
          {brackets.map((b) => (
            <option key={b.order.order_id} value={b.order.order_id}>
              {b.order.symbol} {b.order.side} {b.order.qty} @ {b.order.entry_price} on {b.order.venue} ({b.state})
            </option>
          ))}
        </select>
        <textarea
          aria-label="Thesis"
          data-testid="social-text"
          className={`${input} h-20 resize-none`}
          maxLength={2000}
          placeholder="Why this trade: the setup, the invalidation, the target."
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <div className="flex gap-1">
          <button type="button" className={button} data-testid="social-screen" disabled={!canPublish || busy} onClick={() => void run(async () => setPreview(await screenCall(oms, orderId, text)))}>
            Screen
          </button>
          <button
            type="button"
            className={button}
            data-testid="social-publish"
            disabled={!canPublish || busy}
            onClick={() =>
              void run(async () => {
                await publishCall(oms, orderId, text);
                setText('');
                setOrderId('');
                await refresh();
              })
            }
          >
            Publish
          </button>
        </div>
        {preview !== null && <ScreenSummary report={preview} testId="social-screen-report" />}
        <span className="text-ink-muted">
          A call is linked to its bracket when published, resolved by the OMS when the bracket closes, and can never be edited, deleted or hidden. Calls on brackets that
          filled earlier are refused.
        </span>
        {error !== null && (
          <span data-testid="social-error" className="text-down">
            {error}
          </span>
        )}
      </div>

      <div className={`${card} overflow-auto`}>
        <div className="flex items-center gap-2">
          <span className="font-semibold">Feed</span>
          <label className="flex items-center gap-1 text-ink-muted">
            <input type="checkbox" data-testid="social-mine" checked={mineOnly} onChange={(e) => setMineOnly(e.target.checked)} /> mine only
          </label>
        </div>
        <div data-testid="social-feed" className="flex flex-col gap-1.5">
          {signals.length === 0 && <span className="text-ink-muted">{me === null ? 'Sign in to read the feed.' : 'No calls yet.'}</span>}
          {signals.map((s) => {
            const resolved = s.resolution !== null;
            const r = s.signal.realized_r_multiple;
            return (
              <div
                key={s.signal.signal_id}
                data-testid="social-signal"
                data-signal={s.signal.signal_id}
                data-status={resolved ? 'resolved' : 'open'}
                data-flagged={s.flagged}
                data-order={s.execution.order_id}
                className="rounded border border-panel-edge p-1.5"
              >
                <div className="flex flex-wrap items-center gap-x-2">
                  <button type="button" className="font-semibold hover:underline" onClick={() => void fetchAuthor(oms, s.signal.author_id).then(setSelected, (e: unknown) => setError(message(e)))}>
                    {s.author_name}
                  </button>
                  <span className={s.signal.direction === 'LONG' ? 'text-up' : 'text-down'}>{s.signal.direction}</span>
                  <span>{s.signal.symbol}</span>
                  <span className="text-ink-muted">{when(s.signal.entry_ts)}</span>
                  {s.flagged && <span className="rounded bg-amber-500/20 px-1 text-amber-400">flagged</span>}
                  <span className="rounded bg-panel-edge px-1">{s.execution.simulated ? 'paper' : 'live'}</span>
                </div>
                <div className="whitespace-pre-wrap">{s.text}</div>
                <div className="text-ink-muted">
                  entry {fmt(s.signal.entry_price, 4)} · stop {fmt(s.signal.stop_price, 4)} · target {fmt(s.signal.target_price, 4)} · ticket {s.execution.order_id.slice(0, 12)} on{' '}
                  {s.execution.venue}
                </div>
                <div className="text-ink-muted">
                  {resolved ? (
                    <span data-testid="signal-outcome" data-r={r ?? ''}>
                      Resolved {s.resolution?.close_reason ?? ''}: {fmt(r)} R, P&L {fmt(s.resolution?.realized_pnl)} (fees {fmt(s.resolution?.fees)})
                    </span>
                  ) : (
                    <span>Open</span>
                  )}{' '}
                  · ledger #{s.ledger.publish_seq} {short(s.ledger.publish_hash)}
                  {s.ledger.resolve_seq !== undefined && ` → #${s.ledger.resolve_seq}`}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <div className={`${card} overflow-auto`}>
        <span className="font-semibold">Reputation</span>
        <table data-testid="social-leaderboard" className="w-full text-left">
          <thead className="text-ink-muted">
            <tr>
              <th>Author</th>
              <th>Score</th>
              <th>Calls</th>
              <th>Mean R</th>
              <th>Sortino</th>
              <th>Calmar</th>
            </tr>
          </thead>
          <tbody>
            {board.map((a) => (
              <tr key={a.author_id} data-testid="social-author" data-author={a.author_id} data-score={a.score} className="cursor-pointer hover:bg-panel-edge" onClick={() => setSelected(a)}>
                <td>{a.author_name}</td>
                <td>{fmt(a.score, 1)}</td>
                <td>{a.calls}</td>
                <td>{fmt(a.mean_r)}</td>
                <td>{fmt(a.sortino)}</td>
                <td>{fmt(a.calmar)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {selected !== null && (
          <div data-testid="social-reputation" data-author={selected.author_id} className="flex flex-col gap-0.5 rounded border border-panel-edge p-1.5">
            <span className="font-semibold">{selected.author_name}</span>
            <span>
              Score {fmt(selected.score, 1)} from raw {fmt(selected.raw, 3)} × confidence {fmt(selected.confidence, 3)} × decay {fmt(selected.decay, 3)}
            </span>
            <span className="text-ink-muted">
              {selected.calls} resolved of {selected.published} published · win rate {selected.win_rate === null ? '–' : `${(selected.win_rate * 100).toFixed(0)} %`} · total{' '}
              {fmt(selected.total_r)} R · max drawdown {fmt(selected.max_drawdown_r)} R · inactive {fmt(selected.inactive_days, 1)} days
            </span>
          </div>
        )}
        <span className="mt-2 font-semibold">Ledger</span>
        <button
          type="button"
          className={button}
          data-testid="ledger-verify"
          disabled={me === null || key === null || busy}
          onClick={() =>
            void run(async () => {
              const [entries, server] = await Promise.all([ledgerEntries(oms), serverCheck(oms)]);
              setCheck({ local: await verifyLedger(entries, trusted), server });
            })
          }
        >
          Verify the whole ledger here
        </button>
        {check !== null && (
          <span data-testid="ledger-check" data-ok={check.local.ok && check.server.ok} data-entries={check.local.entries} className={check.local.ok ? 'text-up' : 'text-down'}>
            {check.local.ok
              ? `${check.local.entries} entries: every link, hash and signature checks out in this browser (head ${short(check.local.head)}); the server agrees: ${check.server.ok ? 'yes' : 'no'}.`
              : `Entry #${check.local.failedSeq}: ${check.local.problem}.`}
          </span>
        )}
      </div>
    </div>
  );
}
