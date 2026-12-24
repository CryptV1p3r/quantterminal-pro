/**
 * The accountability feed: publish a call from one of your own live brackets (the screen runs
 * first, and a blocked call is never published), read the feed with each call's execution
 * ticket and outcome, rank authors by risk-adjusted reputation, and re-verify the whole signed
 * ledger in this browser against the pinned attestation key.
 */

import { RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';

import type { ScreenReport } from '@quantterminal/quant-wasm/social';
import { PairMark } from '../coins/PairMark.tsx';
import { verifyLedger, type LedgerCheck } from '../oms/attest.ts';
import { useOms } from '../oms/session.tsx';
import { useAttestationKey } from '../oms/useAttestationKey.ts';
import { ConnectOms } from '../ui/ConnectOms.tsx';
import { button, input } from '../ui/panelStyles.ts';
import { PanelTabs } from '../ui/PanelTabs.tsx';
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

const TABS = [
  { id: 'feed', label: 'Feed' },
  { id: 'publish', label: 'Publish a call' },
  { id: 'reputation', label: 'Reputation' },
  { id: 'ledger', label: 'Ledger' },
] as const;

type Tab = (typeof TABS)[number]['id'];

const REFRESH_MS = 5_000;

const fmt = (v: number | null | undefined, digits = 2) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : v.toFixed(digits));
const short = (hash: string) => `${hash.slice(0, 8)}…`;
const when = (ms: number) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function ScreenSummary({ report, testId }: { report: Pick<ScreenReport, 'score' | 'verdict' | 'findings'>; testId: string }) {
  const tone = report.verdict === 'block' ? 'text-down' : report.verdict === 'flag' ? 'text-warn' : 'text-up';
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

/** The panel of one user of one OMS: another sign-in, or none, starts with an empty one, and late answers of the old session are lost with it. */
export function SocialPanel() {
  const { session } = useOms();
  return <SocialDesk key={`${session.connection.url} ${session.me?.user_id ?? ''}`} />;
}

function SocialDesk() {
  const { session } = useOms();
  const oms = session.connection;
  const me = session.me;
  const [tab, setTab] = useState<Tab>('feed');
  const [published, setPublished] = useState<string | null>(null);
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
    if (orderId !== '' || text !== '') setPublished(null);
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

  // Every tab stays mounted (hidden when not selected) so a half-written call survives a look
  // at the feed.
  const pane = (id: Tab) =>
    ({
      role: 'tabpanel',
      hidden: tab !== id,
      className: 'flex flex-col gap-2',
    }) as const;

  return (
    <div data-testid="social-panel" className="flex h-full flex-col overflow-hidden text-xs">
      <PanelTabs tabs={TABS} value={tab} onChange={setTab} label="Social ledger" testId="social-tab" />
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3">
        {me === null ? (
          <ConnectOms panel="social">Sign in to the OMS to read the feed and publish calls.</ConnectOms>
        ) : (
          <div className="flex min-w-0 items-center gap-2 text-ink-muted">
            <span className="min-w-0 flex-1 truncate">
              <span data-testid="social-me">
                Publishing as <span className="text-ink">{me.name}</span>
              </span>
              {key !== null && (
                <span data-testid="ledger-key" data-key-id={key.key_id} title="This browser checks each entry against this pinned OMS key">
                  {' '}
                  · attestation key <span className="font-mono text-[13px]">{key.key_id}</span> pinned
                </span>
              )}
            </span>
            <button
              type="button"
              aria-label="Refresh"
              title="Refresh feed, reputation and brackets"
              data-testid="social-refresh"
              disabled={busy}
              className="grid size-6 shrink-0 place-items-center rounded hover:bg-panel-hover hover:text-ink disabled:opacity-40"
              onClick={() => void run(refresh)}
            >
              <RefreshCw className="size-3.5" />
            </button>
          </div>
        )}
        {keyProblem !== null && <span className="text-down">Attestation key refused: {keyProblem}</span>}
        {error !== null && (
          <span data-testid="social-error" role="alert" className="rounded-md border border-down/30 bg-down/10 px-2 py-1.5 text-down">
            {error}
          </span>
        )}

        <section {...pane('feed')}>
          <div className="flex items-center gap-2">
            <span className="text-ink-muted">
              {signals.length} {signals.length === 1 ? 'call' : 'calls'}
            </span>
            <label className="ml-auto flex items-center gap-1.5 text-ink-muted">
              <input type="checkbox" data-testid="social-mine" checked={mineOnly} onChange={(e) => setMineOnly(e.target.checked)} /> Mine only
            </label>
          </div>
          <div data-testid="social-feed" className="flex flex-col gap-2">
            {signals.length === 0 && <span className="py-4 text-center text-ink-muted">{me === null ? 'The feed appears once you sign in.' : 'No calls yet.'}</span>}
            {signals.map((s) => {
              const resolved = s.resolution !== null;
              const r = s.signal.realized_r_multiple;
              return (
                <article
                  key={s.signal.signal_id}
                  data-testid="social-signal"
                  data-signal={s.signal.signal_id}
                  data-status={resolved ? 'resolved' : 'open'}
                  data-flagged={s.flagged}
                  data-order={s.execution.order_id}
                  className="flex flex-col gap-1 rounded-lg bg-panel-raised/40 p-2.5"
                >
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <button
                      type="button"
                      className="font-semibold text-ink hover:underline"
                      onClick={() =>
                        void fetchAuthor(oms, s.signal.author_id).then(
                          (a) => {
                            setSelected(a);
                            setTab('reputation');
                          },
                          (e: unknown) => setError(message(e)),
                        )
                      }
                    >
                      {s.author_name}
                    </button>
                    <span className={s.signal.direction === 'LONG' ? 'font-medium text-up' : 'font-medium text-down'}>{s.signal.direction === 'LONG' ? 'Long' : 'Short'}</span>
                    <span className="flex items-center gap-1 text-ink">
                      <PairMark instrument={`${s.signal.symbol}@${s.execution.venue}`} size={16} />
                      {s.signal.symbol}
                    </span>
                    {s.flagged && <span className="rounded bg-warn/15 px-1.5 text-[13px] text-warn">flagged</span>}
                    <span className="rounded bg-panel-hover px-1.5 text-[13px] text-ink-muted">{s.execution.simulated ? 'paper' : 'live'}</span>
                    <span className="tnum ml-auto text-ink-faint">{when(s.signal.entry_ts)}</span>
                  </div>
                  <p className="leading-snug break-words whitespace-pre-wrap text-ink">{s.text}</p>
                  <dl className="tnum grid grid-cols-3 gap-2 rounded bg-canvas/60 px-2 py-1.5">
                    <div>
                      <dt className="text-[12px] text-ink-faint">Entry</dt>
                      <dd className="text-ink">{fmt(s.signal.entry_price, 4)}</dd>
                    </div>
                    <div>
                      <dt className="text-[12px] text-ink-faint">Stop</dt>
                      <dd className="text-down">{fmt(s.signal.stop_price, 4)}</dd>
                    </div>
                    <div>
                      <dt className="text-[12px] text-ink-faint">Target</dt>
                      <dd className="text-up">{fmt(s.signal.target_price, 4)}</dd>
                    </div>
                  </dl>
                  <div className="text-ink-muted">
                    {resolved ? (
                      <span data-testid="signal-outcome" data-r={r ?? ''}>
                        Resolved {s.resolution?.close_reason ?? ''}: <span className={(r ?? 0) >= 0 ? 'text-up' : 'text-down'}>{fmt(r)} R</span>, P&L{' '}
                        {fmt(s.resolution?.realized_pnl)} (fees {fmt(s.resolution?.fees)})
                      </span>
                    ) : (
                      <span>Open</span>
                    )}
                  </div>
                  <div className="truncate text-[13px] text-ink-faint" title={`Ticket ${s.execution.order_id} on ${s.execution.venue}`}>
                    Ticket {s.execution.order_id.slice(0, 12)} on {s.execution.venue} · ledger #{s.ledger.publish_seq} {short(s.ledger.publish_hash)}
                    {s.ledger.resolve_seq !== undefined && ` → #${s.ledger.resolve_seq}`}
                  </div>
                </article>
              );
            })}
          </div>
        </section>

        <section {...pane('publish')}>
          <label className="flex flex-col gap-1 text-ink-muted">
            Bracket
            <select aria-label="Bracket" data-testid="social-bracket" className={`${input} h-8 text-ink`} value={orderId} onChange={(e) => setOrderId(e.target.value)}>
              <option value="">Choose one of your live brackets…</option>
              {brackets.map((b) => (
                <option key={b.order.order_id} value={b.order.order_id}>
                  {b.order.symbol} {b.order.side} {b.order.qty} @ {b.order.entry_price} on {b.order.venue} ({b.state})
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-ink-muted">
            Thesis
            <textarea
              aria-label="Thesis"
              data-testid="social-text"
              className={`${input} h-24 resize-y text-ink`}
              maxLength={2000}
              placeholder="Your reason for the trade, and the price that would prove you wrong"
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
          </label>
          <div className="flex gap-2">
            <button
              type="button"
              className={`${button} h-7`}
              data-testid="social-screen"
              disabled={!canPublish || busy}
              onClick={() => void run(async () => setPreview(await screenCall(oms, orderId, text)))}
            >
              Screen
            </button>
            <button
              type="button"
              className="h-7 rounded bg-accent px-3 font-semibold text-canvas hover:bg-accent-strong disabled:opacity-40"
              data-testid="social-publish"
              disabled={!canPublish || busy}
              onClick={() =>
                void run(async () => {
                  await publishCall(oms, orderId, text);
                  setText('');
                  setOrderId('');
                  await refresh();
                  setPublished('Published to the feed and the ledger.');
                })
              }
            >
              Publish
            </button>
          </div>
          {published !== null && (
            <span data-testid="social-published" className="text-up">
              {published}
            </span>
          )}
          {preview !== null && <ScreenSummary report={preview} testId="social-screen-report" />}
          <p className="leading-snug text-ink-faint">
            The OMS links your call to its bracket when you publish it and resolves it when the bracket closes. You cannot edit, delete or hide a call afterwards. The OMS refuses calls on
            brackets that filled earlier.
          </p>
        </section>

        <section {...pane('reputation')}>
          <div className="overflow-x-auto">
            <table data-testid="social-leaderboard" className="w-full text-left">
              <thead className="text-[13px] text-ink-faint">
                <tr className="[&>th]:px-1.5 [&>th]:py-1 [&>th]:font-normal">
                  <th>Author</th>
                  <th className="text-right">Score</th>
                  <th className="text-right">Calls</th>
                  <th className="text-right">Mean R</th>
                  <th className="text-right">Sortino</th>
                  <th className="text-right">Calmar</th>
                </tr>
              </thead>
              <tbody>
                {board.length === 0 && (
                  <tr>
                    <td colSpan={6} className="px-1.5 py-4 text-center text-ink-muted">
                      No resolved calls yet.
                    </td>
                  </tr>
                )}
                {board.map((a) => (
                  <tr
                    key={a.author_id}
                    data-testid="social-author"
                    data-author={a.author_id}
                    data-score={a.score}
                    aria-selected={selected?.author_id === a.author_id}
                    className="cursor-pointer border-t border-panel-edge hover:bg-panel-hover aria-selected:bg-accent/10 [&>td]:px-1.5 [&>td]:py-1.5"
                    onClick={() => setSelected(a)}
                  >
                    <td className="text-ink">{a.author_name}</td>
                    <td className="text-right font-semibold text-ink">{fmt(a.score, 1)}</td>
                    <td className="text-right">{a.calls}</td>
                    <td className="text-right">{fmt(a.mean_r)}</td>
                    <td className="text-right">{fmt(a.sortino)}</td>
                    <td className="text-right">{fmt(a.calmar)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {selected !== null && (
            <div data-testid="social-reputation" data-author={selected.author_id} className="tnum flex flex-col gap-1 rounded-md bg-panel-raised p-2.5">
              <span className="font-semibold text-ink">{selected.author_name}</span>
              <span>
                Score {fmt(selected.score, 1)} from raw {fmt(selected.raw, 3)} × confidence {fmt(selected.confidence, 3)} × decay {fmt(selected.decay, 3)}
              </span>
              <span className="text-ink-muted">
                {selected.calls} resolved of {selected.published} published · win rate {selected.win_rate === null ? '—' : `${(selected.win_rate * 100).toFixed(0)} %`} · total{' '}
                {fmt(selected.total_r)} R · max drawdown {fmt(selected.max_drawdown_r)} R · inactive {fmt(selected.inactive_days, 1)} days
              </span>
            </div>
          )}
        </section>

        <section {...pane('ledger')}>
          <p className="leading-snug text-ink-muted">
            The OMS signs each call and each resolution, and chains it by hash to the entry before it. Verify checks the links, hashes and signatures in this browser against the pinned
            attestation key.
          </p>
          <button
            type="button"
            className={`${button} h-7 self-start`}
            data-testid="ledger-verify"
            disabled={me === null || key === null || busy}
            onClick={() =>
              void run(async () => {
                const [entries, server] = await Promise.all([ledgerEntries(oms), serverCheck(oms)]);
                setCheck({
                  local: await verifyLedger(entries, trusted),
                  server,
                });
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
        </section>
      </div>
    </div>
  );
}
