/**
 * What the feed and the server say, held against ledger entries that this browser has verified
 * itself (`verifyLedger`): every call shown is the one its entry signed, no call is left out, and
 * the ledger still has the entry that this browser saw last.
 */

import { GENESIS, type LedgerEntry, type LedgerHead } from '../oms/attest.ts';
import type { ChainReport, SignalView, VerifiedSignal } from './api.ts';

interface PublishPayload {
  signal: VerifiedSignal;
  text: string;
  author_name: string;
  execution: SignalView['execution'];
  screen: SignalView['screen'];
}

interface ResolvePayload {
  resolution_ts: number;
  realized_r_multiple: number;
  sharpe_contribution: number | null;
  reputation_score: number;
  close_reason: string | null;
}

export interface ProvenCall {
  publish: { seq: number; ts: number; hash: string; payload: PublishPayload };
  resolve: { seq: number; hash: string; payload: ResolvePayload } | null;
}

/** The calls of a verified ledger by signal id. */
export function provenCalls(entries: readonly LedgerEntry[]): Map<string, ProvenCall> {
  const calls = new Map<string, ProvenCall>();
  for (const e of entries) {
    if (e.kind === 'publish') {
      const payload = JSON.parse(e.payload) as PublishPayload;
      calls.set(payload.signal.signal_id, { publish: { seq: e.seq, ts: e.ts, hash: e.hash, payload }, resolve: null });
    } else {
      const payload = JSON.parse(e.payload) as ResolvePayload & { signal_id: string };
      const call = calls.get(payload.signal_id);
      if (call !== undefined) call.resolve = { seq: e.seq, hash: e.hash, payload };
    }
  }
  return calls;
}

const same = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return (a ?? null) === (b ?? null);
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].every((k) => same((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
};

/** The first field in which `shown` differs from `signed`. */
function difference(shown: object, signed: object): string | null {
  const keys = new Set([...Object.keys(signed), ...Object.keys(shown)]);
  for (const key of keys) if (!same((shown as Record<string, unknown>)[key], (signed as Record<string, unknown>)[key])) return key;
  return null;
}

/**
 * How a call of the feed differs from its ledger entries: `null` when it does not, `undefined`
 * when it is newer than what was checked. `upTo` is the length of the ledger before the feed was
 * asked for: what came later the feed could not know.
 */
export function callProblem(view: SignalView, proven: ReadonlyMap<string, ProvenCall>, upTo: number): string | null | undefined {
  const call = proven.get(view.signal.signal_id);
  if (call === undefined) return view.ledger.publish_seq > upTo ? undefined : 'no entry of the ledger holds this call';
  const { publish, resolve } = call;
  if (view.ledger.publish_seq !== publish.seq || view.ledger.publish_hash !== publish.hash) return 'the hash is not the one of its entry';
  if (view.text !== publish.payload.text) return 'the text differs from its entry';
  if (view.author_name !== publish.payload.author_name) return 'the author differs from its entry';
  if (view.flagged !== (publish.payload.screen.verdict === 'flag')) return 'the flag of the screen differs from its entry';
  const ticket = Object.keys(view.execution).find((k) => !same(view.execution[k as keyof SignalView['execution']], publish.payload.execution[k as keyof SignalView['execution']]));
  if (ticket !== undefined) return `${ticket} differs from its entry`;

  if (view.resolution === null) {
    if (resolve !== null && resolve.seq <= upTo) return 'the ledger has resolved this call';
    const field = difference(view.signal, publish.payload.signal);
    return field === null ? null : `${field} differs from its entry`;
  }
  if (resolve === null) return view.ledger.resolve_seq !== undefined && view.ledger.resolve_seq > upTo ? undefined : 'the ledger has not resolved this call';
  if (view.ledger.resolve_seq !== resolve.seq || view.ledger.resolve_hash !== resolve.hash) return 'the hash is not the one of its resolution';
  const { resolution_ts, realized_r_multiple, sharpe_contribution, close_reason } = resolve.payload;
  const signed = { ...publish.payload.signal, resolution_ts, realized_r_multiple, ...(sharpe_contribution === null ? {} : { sharpe_contribution }) };
  const field = difference(view.signal, signed);
  if (field !== null) return `${field} differs from its resolution`;
  // Older entries hold the venue's own words after the reason.
  const reason = view.resolution.close_reason;
  if (reason !== 'closed' && !(close_reason === null ? reason === null : reason !== null && close_reason.startsWith(reason))) return 'why it closed differs from its resolution';
  return null;
}

/** How many calls of the ledger a feed should show and does not. */
export function missingCalls(feed: readonly SignalView[], proven: ReadonlyMap<string, ProvenCall>, asked: { upTo: number; limit: number; authorId?: string }): number {
  const shown = new Set(feed.map((s) => s.signal.signal_id));
  const oldest = feed.length < asked.limit ? -Infinity : Math.min(...feed.map((s) => proven.get(s.signal.signal_id)?.publish.ts ?? Infinity));
  let missing = 0;
  for (const [id, { publish }] of proven) {
    if (shown.has(id) || publish.seq > asked.upTo || publish.ts <= oldest) continue;
    if (asked.authorId === undefined || publish.payload.signal.author_id === asked.authorId) missing += 1;
  }
  return missing;
}

/** What is wrong with the server's own check of the ledger, made before `entries` were fetched. */
export function headProblem(server: ChainReport, entries: readonly LedgerEntry[]): string | null {
  if (!server.ok) return `the server finds a fault at entry #${server.failed_seq ?? 0}: ${server.problem ?? 'no reason given'}`;
  if (server.entries > entries.length) return `the server counts ${server.entries} entries and gave ${entries.length}`;
  const hash = server.entries === 0 ? GENESIS : entries[server.entries - 1]?.hash;
  return hash === server.head ? null : `the server ends its ledger with another entry #${server.entries}`;
}

const HEADS_KEY = 'qt.oms.ledger-heads';

/** The remembered heads by OMS address, from what is stored. */
export function readHeads(text: string | null): Record<string, LedgerHead> {
  let raw: unknown;
  try {
    raw = JSON.parse(text ?? '');
  } catch {
    return {};
  }
  if (typeof raw !== 'object' || raw === null) return {};
  const heads: Record<string, LedgerHead> = {};
  for (const [url, head] of Object.entries(raw)) {
    const { seq, hash } = (head ?? {}) as Partial<LedgerHead>;
    if (Number.isInteger(seq) && (seq as number) > 0 && typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash)) heads[url] = { seq: seq as number, hash };
  }
  return heads;
}

function stored(): Record<string, LedgerHead> {
  try {
    return readHeads(window.localStorage.getItem(HEADS_KEY));
  } catch {
    return {};
  }
}

/** The last entry of the ledger at `url` that this browser has checked. */
export const knownHead = (url: string): LedgerHead | undefined => stored()[url];

/** Remembers `head` for `url`; an empty ledger is nothing to remember. */
export function rememberHead(url: string, head: LedgerHead): void {
  const heads = stored();
  if (head.seq > 0) heads[url] = head;
  else delete heads[url];
  try {
    window.localStorage.setItem(HEADS_KEY, JSON.stringify(heads));
  } catch {
    // Without storage every visit starts anew.
  }
}
