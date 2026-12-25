/**
 * The OMS's accountability ledger: calls published from the caller's own brackets (each one
 * linked to its execution ticket when published, resolved by the OMS when the bracket closes),
 * the pre-publication screen, author reputation and the hash-chained, signed ledger itself.
 * There is no route to edit, delete or hide a call: the ledger only grows.
 */

import type { ScreenReport } from '@quantterminal/quant-wasm/social';
import type { AttestationKey, LedgerEntry } from '../oms/attest.ts';
import { OmsError, omsRequest, type OmsConnection } from '../screener/omsAlerts.ts';

/** The canonical `VerifiedSignal` as the ledger stores it. */
export interface VerifiedSignal {
  signal_id: string;
  author_id: string;
  strategy_hash: string;
  symbol: string;
  direction: 'LONG' | 'SHORT';
  entry_ts: number;
  entry_price: number;
  stop_price: number;
  target_price: number;
  linked_execution_id?: string;
  resolution_ts?: number;
  realized_r_multiple?: number;
  sharpe_contribution?: number;
  reputation_score: number;
}

/** The ticket of a call. Its account, size and P&L stay with the author. */
export interface Execution {
  order_id: string;
  venue: string;
  simulated: boolean;
  side: 'BUY' | 'SELL';
  entry_type: string;
  state: string;
}

export interface SignalView {
  signal: VerifiedSignal;
  text: string;
  author_name: string;
  execution: Execution;
  screen: Pick<ScreenReport, 'score' | 'verdict' | 'findings'>;
  flagged: boolean;
  ledger: { publish_seq: number; publish_hash: string; resolve_seq?: number; resolve_hash?: string };
  resolution: { close_reason: string | null; reputation_score: number } | null;
}

export interface AuthorReputation {
  author_id: string;
  author_name: string;
  /** Counts the calls on simulated venues; the live ones have a record of their own. */
  simulated: boolean;
  published: number;
  score: number;
  calls: number;
  mean_r: number | null;
  total_r: number;
  win_rate: number | null;
  sortino: number | null;
  calmar: number | null;
  max_drawdown_r: number;
  raw: number;
  confidence: number;
  inactive_days: number;
  decay: number;
}

export interface ChainReport {
  ok: boolean;
  entries: number;
  head?: string;
  failed_seq?: number;
  problem?: string;
  keys?: { key_id: string; public_key: string }[];
}

/** A bracket as `GET /v1/brackets` lists it (the fields the publisher needs). */
export interface BracketSummary {
  order: {
    order_id: string;
    account_id: string;
    venue: string;
    symbol: string;
    side: 'BUY' | 'SELL';
    entry_price: number;
    qty: number;
    created_at: number;
  };
  state: string;
  terminal: boolean;
  position: number;
  realized_pnl: number;
  updated_at: number;
  strategy_hash: string | null;
}

/** A publication the screen blocked: the report says why. */
export class ScreenBlocked extends Error {
  readonly report: ScreenReport;

  constructor(message: string, report: ScreenReport) {
    super(message);
    this.name = 'ScreenBlocked';
    this.report = report;
  }
}

const query = (params: Record<string, string | number | undefined>) => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) q.set(k, String(v));
  const text = q.toString();
  return text === '' ? '' : `?${text}`;
};

export const liveBrackets = (conn: OmsConnection) => omsRequest<BracketSummary[]>(conn, 'GET', '/v1/brackets?active=true&limit=200');
export const screenCall = (conn: OmsConnection, orderId: string, text: string) =>
  omsRequest<ScreenReport>(conn, 'POST', '/v1/social/screen', { order_id: orderId, text });

/** Publishes a call; a blocked screen comes back as `ScreenBlocked` with its report. */
export async function publishCall(conn: OmsConnection, orderId: string, text: string): Promise<SignalView> {
  try {
    return await omsRequest<SignalView>(conn, 'POST', '/v1/social/signals', { order_id: orderId, text });
  } catch (error) {
    // The OMS answers a blocked screen with 422 and the report next to the detail.
    const screen = error instanceof OmsError && typeof error.body === 'object' && error.body !== null ? (error.body as { screen?: unknown }).screen : undefined;
    if (error instanceof OmsError && error.status === 422 && typeof screen === 'object' && screen !== null) {
      throw new ScreenBlocked(error.message, screen as ScreenReport);
    }
    throw error;
  }
}

export const feed = (conn: OmsConnection, filter: { author_id?: string; symbol?: string; before?: number; limit?: number } = {}) =>
  omsRequest<SignalView[]>(conn, 'GET', `/v1/social/signals${query(filter)}`);
export const signal = (conn: OmsConnection, id: string) => omsRequest<SignalView>(conn, 'GET', `/v1/social/signals/${encodeURIComponent(id)}`);
export const author = (conn: OmsConnection, id: string, simulated: boolean) =>
  omsRequest<AuthorReputation>(conn, 'GET', `/v1/social/authors/${encodeURIComponent(id)}${query({ simulated: String(simulated) })}`);
export const leaderboard = (conn: OmsConnection, limit = 50) => omsRequest<AuthorReputation[]>(conn, 'GET', `/v1/social/leaderboard${query({ limit })}`);
export const ledgerKey = (conn: OmsConnection) => omsRequest<AttestationKey>(conn, 'GET', '/v1/social/ledger/key');
export const serverCheck = (conn: OmsConnection) => omsRequest<ChainReport>(conn, 'GET', '/v1/social/ledger/verify');

/** Every ledger entry, in pages of 1,000. */
export async function ledgerEntries(conn: OmsConnection): Promise<LedgerEntry[]> {
  const out: LedgerEntry[] = [];
  for (;;) {
    const page = await omsRequest<LedgerEntry[]>(conn, 'GET', `/v1/social/ledger${query({ after: out.at(-1)?.seq ?? 0, limit: 1000 })}`);
    if (page.length === 1000 && (page.at(-1)?.seq ?? 0) <= (out.at(-1)?.seq ?? 0)) throw new Error('the OMS sent the same ledger entries twice');
    out.push(...page);
    if (page.length < 1000) return out;
  }
}
