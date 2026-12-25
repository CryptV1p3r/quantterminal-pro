/**
 * Checks what the OMS vouches for without trusting the OMS's word: signed envelopes (marketplace
 * audit badges, verified track records) and the hash-chained signal ledger are verified here,
 * with WebCrypto Ed25519, against the attestation key the user pinned from
 * `GET /v1/social/ledger/key`.
 *
 * An envelope is `{payload, sha256, signature, key_id, public_key, algorithm}`: `payload` is the
 * canonical JSON text the server signed, `sha256` its digest, `signature` the base64 Ed25519
 * signature of the payload's UTF-8 bytes, `public_key` the base64 raw 32-byte key and `key_id`
 * the first 16 hex digits of the key's SHA-256. A ledger entry links to the previous one with
 * `hash = sha256(prev_hash \n seq \n kind \n payload)` and signs that hash text.
 */

import { base64Decode, CertificateError, keyIdOf, sha256Hex } from '@quantterminal/sdk/certificates';

export interface Envelope {
  payload: string;
  sha256: string;
  signature: string;
  key_id: string;
  public_key: string;
  algorithm: string;
}

export interface AttestationKey {
  key_id: string;
  public_key: string;
  algorithm: string;
}

export interface LedgerEntry {
  seq: number;
  ts: number;
  kind: 'publish' | 'resolve';
  signal_id: string;
  payload: string;
  prev_hash: string;
  hash: string;
  signature: string;
  key_id: string;
}

export type Verdict<T> = { ok: true; value: T } | { ok: false; problem: string };

/** The `prev_hash` of the first ledger entry. */
export const GENESIS = '0'.repeat(64);

function subtle(): SubtleCrypto {
  const s = globalThis.crypto?.subtle;
  if (s === undefined) throw new CertificateError('WebCrypto is unavailable (a secure context is required)');
  return s;
}

const utf8 = (text: string): Uint8Array<ArrayBuffer> => {
  const encoded = new TextEncoder().encode(text);
  const copy = new Uint8Array(encoded.length);
  copy.set(encoded);
  return copy;
};

/** Whether `signature` (base64) signs `text` under `publicKey` (base64 raw Ed25519 key). */
export async function verifyText(publicKey: string, text: string, signature: string): Promise<boolean> {
  try {
    const key = await subtle().importKey('raw', base64Decode(publicKey, 'public_key', 32), { name: 'Ed25519' }, false, ['verify']);
    return await subtle().verify({ name: 'Ed25519' }, key, base64Decode(signature, 'signature', 64), utf8(text));
  } catch (error) {
    if (error instanceof CertificateError) return false;
    throw error;
  }
}

/** Checks a pinned key: Ed25519 and a `key_id` that matches its bytes. */
export async function checkKey(key: AttestationKey): Promise<Verdict<AttestationKey>> {
  if (key.algorithm !== 'Ed25519') return { ok: false, problem: `unsupported algorithm ${key.algorithm}` };
  try {
    const id = await keyIdOf(base64Decode(key.public_key, 'public_key', 32));
    return id === key.key_id ? { ok: true, value: key } : { ok: false, problem: 'the key id does not match the key' };
  } catch (error) {
    return { ok: false, problem: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Verifies a signed envelope against the trusted keys (by key id) and returns its parsed
 * payload. Every field is checked: the algorithm, the key, the digest and the signature.
 */
export async function verifyEnvelope<T = unknown>(envelope: Envelope, trusted: ReadonlyMap<string, string>): Promise<Verdict<T>> {
  if (envelope.algorithm !== 'Ed25519') return { ok: false, problem: `unsupported algorithm ${envelope.algorithm}` };
  const pinned = trusted.get(envelope.key_id);
  if (pinned === undefined) return { ok: false, problem: `signed by an unknown key ${envelope.key_id}` };
  if (pinned !== envelope.public_key) return { ok: false, problem: 'the key does not match the pinned key' };
  if ((await sha256Hex(envelope.payload)) !== envelope.sha256) return { ok: false, problem: 'the payload digest does not match' };
  if (!(await verifyText(envelope.public_key, envelope.payload, envelope.signature))) return { ok: false, problem: 'the signature does not verify' };
  try {
    return { ok: true, value: JSON.parse(envelope.payload) as T };
  } catch {
    return { ok: false, problem: 'the payload is not JSON' };
  }
}

/** The chain link of a ledger entry. */
export function entryHash(prevHash: string, seq: number, kind: string, payload: string): Promise<string> {
  return sha256Hex(`${prevHash}\n${seq}\n${kind}\n${payload}`);
}

/** An entry that this browser has checked: later ledgers of the same server must still hold it. */
export interface LedgerHead {
  seq: number;
  hash: string;
}

export const LEDGER_CUT = 'missing, although this browser checked it before';
export const LEDGER_REPLACED = 'not the entry this browser checked before';

export interface LedgerCheck {
  ok: boolean;
  entries: number;
  head: string;
  failedSeq: number | null;
  problem: string | null;
}

/**
 * Recomputes a ledger from its first entry: consecutive sequence numbers, each entry linked to
 * the previous hash, each hash recomputed from its payload and each signature checked against
 * the trusted keys. Stops at the first fault. A ledger cut off at its end has none of these faults,
 * so it is also held against `known`, the last entry that was checked before.
 */
export async function verifyLedger(entries: readonly LedgerEntry[], trusted: ReadonlyMap<string, string>, known?: LedgerHead): Promise<LedgerCheck> {
  let prev = GENESIS;
  let count = 0;
  for (const e of entries) {
    let problem: string | null = null;
    if (e.seq !== count + 1) problem = 'sequence gap';
    else if (e.prev_hash !== prev) problem = 'broken link';
    else if ((await entryHash(e.prev_hash, e.seq, e.kind, e.payload)) !== e.hash) problem = 'hash mismatch';
    else {
      const key = trusted.get(e.key_id);
      if (key === undefined || !(await verifyText(key, e.hash, e.signature))) problem = 'bad signature';
    }
    if (problem !== null) return { ok: false, entries: count, head: prev, failedSeq: e.seq, problem };
    prev = e.hash;
    count += 1;
  }
  if (known !== undefined && entries[known.seq - 1]?.hash !== known.hash) {
    return { ok: false, entries: count, head: prev, failedSeq: known.seq, problem: known.seq > count ? LEDGER_CUT : LEDGER_REPLACED };
  }
  return { ok: true, entries: count, head: prev, failedSeq: null, problem: null };
}
