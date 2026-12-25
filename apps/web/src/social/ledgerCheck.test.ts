import { describe, expect, it } from 'vitest';

import type { LedgerEntry } from '../oms/attest.ts';
import type { SignalView } from './api.ts';
import { callProblem, headProblem, missingCalls, provenCalls, readHeads } from './ledgerCheck.ts';

const SIGNAL = {
  signal_id: 's1',
  author_id: 'u1',
  strategy_hash: 'a'.repeat(64),
  symbol: 'BTCUSDT',
  direction: 'LONG' as const,
  entry_ts: 1_000,
  entry_price: 100,
  stop_price: 95,
  target_price: 115,
  linked_execution_id: 'b1',
  reputation_score: 50,
};
const EXECUTION = { order_id: 'b1', venue: 'paper', simulated: true, side: 'BUY' as const, entry_type: 'LIMIT', state: 'ENTRY_SUBMITTED' };
const SCREEN = { score: 0.1, verdict: 'publish' as const, findings: [] };

const entry = (seq: number, kind: 'publish' | 'resolve', signalId: string, payload: unknown): LedgerEntry => ({
  seq,
  ts: seq,
  kind,
  signal_id: signalId,
  payload: JSON.stringify(payload),
  prev_hash: '',
  hash: `h${seq}`,
  signature: '',
  key_id: '',
});

const publish = (seq: number, id: string, more: object = {}) =>
  entry(seq, 'publish', id, { signal: { ...SIGNAL, signal_id: id, entry_ts: seq * 1_000, ...more }, text: 'Above the open.', author_name: 'alice', execution: EXECUTION, screen: SCREEN });

const RESOLUTION = {
  signal_id: 's1',
  resolution_ts: 9_000,
  realized_r_multiple: -1,
  sharpe_contribution: null,
  reputation_score: 41,
  close_reason: 'stopped out',
  entry_avg: 100,
  stop_price: 95,
};

const open = (seq: number, id: string): SignalView => ({
  signal: { ...SIGNAL, signal_id: id, entry_ts: seq * 1_000 },
  text: 'Above the open.',
  author_name: 'alice',
  execution: EXECUTION,
  screen: SCREEN,
  flagged: false,
  ledger: { publish_seq: seq, publish_hash: `h${seq}` },
  resolution: null,
});

describe('calls of the feed against the ledger', () => {
  const entries = [publish(1, 's1'), publish(2, 's2'), entry(3, 'resolve', 's1', RESOLUTION), publish(4, 's4', { author_id: 'u2' })];
  const proven = provenCalls(entries);
  const resolved: SignalView = {
    ...open(1, 's1'),
    signal: { ...open(1, 's1').signal, resolution_ts: 9_000, realized_r_multiple: -1 },
    ledger: { publish_seq: 1, publish_hash: 'h1', resolve_seq: 3, resolve_hash: 'h3' },
    resolution: { close_reason: 'stopped out', reputation_score: 41 },
  };

  it('accepts what the ledger says, and leaves later calls open', () => {
    expect(callProblem(resolved, proven, 4)).toBeNull();
    expect(callProblem(open(2, 's2'), proven, 4)).toBeNull();
    expect(callProblem(open(5, 's5'), proven, 4)).toBeUndefined();
    // Resolved after the check of the server: the feed of that moment could not know.
    expect(callProblem(open(1, 's1'), proven, 2)).toBeNull();
  });

  it('finds a call that differs from its entry', () => {
    const differs = (change: Partial<SignalView>) => callProblem({ ...resolved, ...change }, proven, 4);
    expect(differs({ signal: { ...resolved.signal, stop_price: 90 } })).toMatch(/stop_price/);
    expect(differs({ signal: { ...resolved.signal, realized_r_multiple: 2 } })).toMatch(/realized_r_multiple/);
    expect(differs({ execution: { ...EXECUTION, simulated: false } })).toMatch(/simulated/);
    expect(differs({ text: 'Something else.' })).toMatch(/text/);
    expect(differs({ author_name: 'bob' })).toMatch(/author/);
    expect(differs({ flagged: true })).toMatch(/flag/);
    expect(differs({ ledger: { ...resolved.ledger, publish_hash: 'h9' } })).toMatch(/hash/);
    expect(differs({ resolution: { close_reason: 'flattened', reputation_score: 41 } })).toMatch(/close/);
    // A loss that the feed leaves out, and a call that no entry holds.
    expect(callProblem(open(1, 's1'), proven, 4)).toMatch(/resolved/);
    expect(callProblem({ ...open(2, 's2'), signal: { ...open(2, 's2').signal, signal_id: 'other' } }, proven, 4)).toMatch(/no entry/);
  });

  it('reads the longer reasons of older entries', () => {
    const old = provenCalls([publish(1, 's1'), entry(2, 'resolve', 's1', { ...RESOLUTION, close_reason: 'entry rejected: not enough margin' })]);
    const view = (reason: string): SignalView => ({ ...resolved, ledger: { ...resolved.ledger, resolve_seq: 2, resolve_hash: 'h2' }, resolution: { close_reason: reason, reputation_score: 41 } });
    expect(callProblem(view('entry rejected'), old, 2)).toBeNull();
    expect(callProblem(view('closed'), old, 2)).toBeNull();
    expect(callProblem(view('take-profits filled'), old, 2)).toMatch(/close/);
  });

  it('counts the calls that a feed leaves out', () => {
    const feed = [open(4, 's4'), open(2, 's2'), resolved];
    expect(missingCalls(feed, proven, { upTo: 4, limit: 200 })).toBe(0);
    expect(missingCalls(feed.slice(1), proven, { upTo: 4, limit: 200 })).toBe(1);
    expect(missingCalls(feed.slice(1), proven, { upTo: 4, limit: 200, authorId: 'u1' })).toBe(0);
    expect(missingCalls(feed.slice(1), proven, { upTo: 3, limit: 200 })).toBe(0);
    // A full page ends somewhere: what is older than its last call is not missing.
    expect(missingCalls([open(4, 's4')], proven, { upTo: 4, limit: 1 })).toBe(0);
    expect(missingCalls([resolved], proven, { upTo: 4, limit: 1 })).toBe(2);
  });
});

describe('the head that the server gives', () => {
  const entries = [publish(1, 's1'), publish(2, 's2')];

  it('is one of the entries this browser got', () => {
    expect(headProblem({ ok: true, entries: 2, head: 'h2' }, entries)).toBeNull();
    expect(headProblem({ ok: true, entries: 1, head: 'h1' }, entries)).toBeNull();
    expect(headProblem({ ok: true, entries: 0, head: '0'.repeat(64) }, entries)).toBeNull();
    expect(headProblem({ ok: true, entries: 3, head: 'h3' }, entries)).toMatch(/3 entries/);
    expect(headProblem({ ok: true, entries: 2, head: 'h1' }, entries)).toMatch(/another/);
    expect(headProblem({ ok: false, entries: 1, failed_seq: 2, problem: 'broken link' }, entries)).toMatch(/#2: broken link/);
  });
});

describe('remembered heads', () => {
  it('reads only what it wrote', () => {
    const head = { seq: 3, hash: 'a'.repeat(64) };
    expect(readHeads(JSON.stringify({ 'http://127.0.0.1:8710': head }))).toEqual({ 'http://127.0.0.1:8710': head });
    for (const text of [null, '', 'null', '[]', '{"a":1}', '{"a":{"seq":0,"hash":"x"}}', '{"a":{"seq":"3","hash":"' + 'a'.repeat(64) + '"}}']) expect(readHeads(text)).toEqual({});
  });
});
