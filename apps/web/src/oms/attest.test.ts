import { describe, expect, it } from 'vitest';

import { base64Encode, keyIdOf, sha256Hex } from '@quantterminal/sdk/certificates';
import { checkKey, entryHash, GENESIS, verifyEnvelope, verifyLedger, type Envelope, type LedgerEntry } from './attest.ts';

const enc = (text: string) => new TextEncoder().encode(text);

async function signer() {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const publicKey = base64Encode(raw);
  const keyId = await keyIdOf(raw);
  const sign = async (text: string) => base64Encode(new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, pair.privateKey, enc(text))));
  return { publicKey, keyId, sign, trusted: new Map([[keyId, publicKey]]) };
}

async function envelope(s: Awaited<ReturnType<typeof signer>>, payload: unknown): Promise<Envelope> {
  const text = JSON.stringify(payload);
  return { payload: text, sha256: await sha256Hex(text), signature: await s.sign(text), key_id: s.keyId, public_key: s.publicKey, algorithm: 'Ed25519' };
}

async function chain(s: Awaited<ReturnType<typeof signer>>, payloads: string[]): Promise<LedgerEntry[]> {
  const out: LedgerEntry[] = [];
  let prev = GENESIS;
  for (const [i, payload] of payloads.entries()) {
    const seq = i + 1;
    const kind = i % 2 === 0 ? 'publish' : 'resolve';
    const hash = await entryHash(prev, seq, kind, payload);
    out.push({ seq, ts: 1_700_000_000_000 + seq, kind, signal_id: `s${Math.floor(i / 2)}`, payload, prev_hash: prev, hash, signature: await s.sign(hash), key_id: s.keyId });
    prev = hash;
  }
  return out;
}

describe('attestation checks', () => {
  it('accepts an intact envelope and returns its payload', async () => {
    const s = await signer();
    const env = await envelope(s, { type: 'quantterminal.marketplace-badge', passed: true });
    expect(await verifyEnvelope(env, s.trusted)).toEqual({ ok: true, value: { type: 'quantterminal.marketplace-badge', passed: true } });
    expect(await checkKey({ key_id: s.keyId, public_key: s.publicKey, algorithm: 'Ed25519' })).toMatchObject({ ok: true });
  });

  it('refuses edited payloads, forged signatures and unknown or mismatched keys', async () => {
    const s = await signer();
    const other = await signer();
    const env = await envelope(s, { passed: false });
    const edited = { ...env, payload: JSON.stringify({ passed: true }) };
    expect(await verifyEnvelope(edited, s.trusted)).toEqual({ ok: false, problem: 'the payload digest does not match' });
    const rehashed = { ...edited, sha256: await sha256Hex(edited.payload) };
    expect(await verifyEnvelope(rehashed, s.trusted)).toEqual({ ok: false, problem: 'the signature does not verify' });
    expect(await verifyEnvelope(env, other.trusted)).toMatchObject({ ok: false, problem: expect.stringContaining('unknown key') });
    // A server that swaps in its own key under the pinned id is caught.
    const swapped = { ...(await envelope(other, { passed: true })), key_id: s.keyId };
    expect(await verifyEnvelope(swapped, s.trusted)).toEqual({ ok: false, problem: 'the key does not match the pinned key' });
    expect(await checkKey({ key_id: s.keyId, public_key: other.publicKey, algorithm: 'Ed25519' })).toEqual({ ok: false, problem: 'the key id does not match the key' });
  });

  it('recomputes a ledger chain and finds the first fault', async () => {
    const s = await signer();
    const entries = await chain(s, ['{"a":1}', '{"b":2}', '{"c":3}', '{"d":4}']);
    const good = await verifyLedger(entries, s.trusted);
    expect(good).toEqual({ ok: true, entries: 4, head: entries[3]?.hash, failedSeq: null, problem: null });

    const edited = entries.map((e) => (e.seq === 2 ? { ...e, payload: '{"b":3}' } : e));
    expect(await verifyLedger(edited, s.trusted)).toMatchObject({ ok: false, entries: 1, failedSeq: 2, problem: 'hash mismatch' });

    const dropped = entries.filter((e) => e.seq !== 3);
    expect(await verifyLedger(dropped, s.trusted)).toMatchObject({ ok: false, failedSeq: 4, problem: 'sequence gap' });

    // Re-hashing a rewritten history breaks every later link or its signature.
    const forged = await chain(await signer(), ['{"a":1}', '{"b":99}']);
    expect(await verifyLedger(forged, s.trusted)).toMatchObject({ ok: false, failedSeq: 1, problem: 'bad signature' });
    const relinked = [entries[0], { ...entries[1], prev_hash: '1'.repeat(64) }] as LedgerEntry[];
    expect(await verifyLedger(relinked, s.trusted)).toMatchObject({ ok: false, failedSeq: 2, problem: 'broken link' });
  });

  it('holds a ledger against the entry this browser checked last', async () => {
    const s = await signer();
    const entries = await chain(s, ['{"a":1}', '{"b":2}', '{"c":3}', '{"d":4}']);
    const known = { seq: 3, hash: entries[2]?.hash ?? '' };
    expect(await verifyLedger(entries, s.trusted, known)).toMatchObject({ ok: true, entries: 4 });
    // Every link of a shortened ledger still checks out, and so does one written anew.
    expect(await verifyLedger(entries.slice(0, 2), s.trusted, known)).toMatchObject({ ok: false, failedSeq: 3, problem: 'missing, although this browser checked it before' });
    expect(await verifyLedger([], s.trusted, known)).toMatchObject({ ok: false, failedSeq: 3 });
    const anew = await chain(s, ['{"a":1}', '{"b":2}', '{"c":9}', '{"d":4}']);
    expect(await verifyLedger(anew, s.trusted, known)).toMatchObject({ ok: false, failedSeq: 3, problem: 'not the entry this browser checked before' });
  });
});
