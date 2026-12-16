/**
 * Signed validation certificates (Ed25519) on WebCrypto, in the browser and in Node.
 *
 * A chart-to-backtest run that goes through the six quant checks leaves a *certificate
 * payload*: a canonical JSON text written by the Rust core (`crates/quant-core/src/agent`) that
 * pins the data snapshot (SHA-256 of `snapshot.parquet`), the strategy (its canonical hash,
 * parameters, capital and costs), the headline backtest figures, each check's verdict and the
 * SHA-256 of the full report (`validation.json`). The signed certificate carries that text
 * verbatim, so verification never depends on how a JSON library re-serializes numbers:
 *
 * ```json
 * {
 *   "type": "quantterminal.signed-certificate",
 *   "algorithm": "Ed25519",
 *   "key_id": "3f1c9a0b5e7d2c41",
 *   "public_key": "<base64, 32 bytes>",
 *   "payload": "<the payload text, verbatim>",
 *   "signature": "<base64, 64 bytes, over the UTF-8 payload>"
 * }
 * ```
 *
 * This is the format of the Python SDK (`quantterminal.certificates`); certificates signed by
 * either verify in both. Without `trustedKeys` a valid signature proves only that the payload
 * was not changed after signing, not who signed it.
 *
 * Signing keys made here are non-extractable WebCrypto keys: the private half can sign but its
 * bytes can never be read, logged or sent anywhere (a browser keeps such a key in IndexedDB).
 */

/** `type` of a signed certificate. */
export const CERTIFICATE_TYPE = 'quantterminal.signed-certificate';
/** `type` of the payload inside it. */
export const PAYLOAD_TYPE = 'quantterminal.validation-certificate';
/** The only signature algorithm. */
export const CERTIFICATE_ALGORITHM = 'Ed25519';

const FIELDS = ['algorithm', 'key_id', 'payload', 'public_key', 'signature', 'type'] as const;

/** A signed certificate as stored in `certificate.json`. */
export interface SignedCertificate {
  type: typeof CERTIFICATE_TYPE;
  algorithm: typeof CERTIFICATE_ALGORITHM;
  /** First 16 hex digits of the SHA-256 of the raw public key. */
  key_id: string;
  /** Raw 32-byte public key, standard base64. */
  public_key: string;
  /** The payload text, verbatim. */
  payload: string;
  /** 64-byte Ed25519 signature over the UTF-8 payload, standard base64. */
  signature: string;
}

/** One check's verdict in a payload. */
export interface CertifiedCheck {
  passed: boolean;
  metric?: string;
  value?: number | null;
  threshold?: number;
}

/** The parsed payload of a certificate. */
export interface CertifiedPayload {
  type: typeof PAYLOAD_TYPE;
  version: number;
  /** Issue time, epoch ms. */
  issued_at: number;
  request: string;
  data: {
    symbol: string;
    venue: string;
    asset_class: string;
    timeframe: string;
    bars: number;
    first_ts: number;
    last_ts: number;
    snapshot_file: string;
    snapshot_sha256: string;
  };
  strategy: {
    name: string;
    strategy_hash: string;
    params: Record<string, number>;
    initial_equity: number;
    periods_per_year: number;
    costs: Record<string, number>;
  };
  backtest: Record<string, number>;
  checks: Record<string, CertifiedCheck>;
  /** Names of the checks that failed. */
  failed: string[];
  /** SHA-256 (hex) of `validation.json`. */
  report_sha256: string;
  /** Whether every check passed. */
  passed: boolean;
}

/** A certificate that is malformed, tampered with or signed by an untrusted key. */
export class CertificateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CertificateError';
  }
}

function subtle(): SubtleCrypto {
  const api = globalThis.crypto?.subtle;
  if (api === undefined) throw new CertificateError('WebCrypto is not available here (it needs a secure context)');
  return api;
}

/** Copies bytes into a buffer of their own (WebCrypto wants a plain `ArrayBuffer` view). */
function own(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy;
}

const utf8 = (text: string): Uint8Array<ArrayBuffer> => own(new TextEncoder().encode(text));

/** Standard base64 of `bytes`. */
export function base64Encode(bytes: Uint8Array): string {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(text);
}

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** Strict standard base64 (padding required, no whitespace) of exactly `size` bytes. */
export function base64Decode(text: unknown, name: string, size: number): Uint8Array<ArrayBuffer> {
  if (typeof text !== 'string') throw new CertificateError(`\`${name}\` must be a base64 string`);
  if (!BASE64.test(text)) throw new CertificateError(`\`${name}\` is not valid base64`);
  const raw = atob(text);
  if (raw.length !== size) throw new CertificateError(`\`${name}\` must be ${size} bytes, not ${raw.length}`);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** SHA-256 (lowercase hex) of a text's UTF-8 bytes or of raw bytes. */
export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  return hex(await subtle().digest('SHA-256', typeof data === 'string' ? utf8(data) : own(data)));
}

/** The key id of a raw 32-byte public key: the first 16 hex digits of its SHA-256. */
export async function keyIdOf(rawPublicKey: Uint8Array): Promise<string> {
  return (await sha256Hex(rawPublicKey)).slice(0, 16);
}

/** An Ed25519 key pair (WebCrypto's `CryptoKeyPair`, declared here so Node builds without the DOM lib see it). */
export interface SigningKeyPair {
  privateKey: CryptoKey;
  publicKey: CryptoKey;
}

/** A new signing key pair; the private key cannot be exported. */
export async function generateSigningKey(): Promise<SigningKeyPair> {
  const generated: unknown = await subtle().generateKey({ name: CERTIFICATE_ALGORITHM }, false, ['sign', 'verify']);
  if (typeof generated !== 'object' || generated === null || !('privateKey' in generated) || !('publicKey' in generated)) {
    throw new CertificateError('WebCrypto did not return an Ed25519 key pair');
  }
  return generated as SigningKeyPair;
}

/** The raw public key of a pair, base64: what `trustedKeys` lists. */
export async function publicKeyText(publicKey: CryptoKey): Promise<string> {
  return base64Encode(new Uint8Array(await subtle().exportKey('raw', publicKey)));
}

function parsePayload(text: string, what: string): CertifiedPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new CertificateError(`${what} is not JSON`);
  }
  if (typeof parsed !== 'object' || parsed === null || (parsed as { type?: unknown }).type !== PAYLOAD_TYPE) {
    throw new CertificateError(`${what} is not a ${PAYLOAD_TYPE}`);
  }
  return parsed as CertifiedPayload;
}

/** Signs a certificate payload text (as the Rust core wrote it). */
export async function signCertificate(payload: string, keys: SigningKeyPair): Promise<SignedCertificate> {
  parsePayload(payload, 'the payload');
  const raw = new Uint8Array(await subtle().exportKey('raw', keys.publicKey));
  const signature = await subtle().sign({ name: CERTIFICATE_ALGORITHM }, keys.privateKey, utf8(payload));
  return {
    type: CERTIFICATE_TYPE,
    algorithm: CERTIFICATE_ALGORITHM,
    key_id: await keyIdOf(raw),
    public_key: base64Encode(raw),
    payload,
    signature: base64Encode(new Uint8Array(signature)),
  };
}

/** Options of {@link verifyCertificate}. */
export interface VerifyOptions {
  /** Base64 public keys whose signatures count; any valid signer when absent. */
  trustedKeys?: Iterable<string>;
}

/**
 * Checks a signed certificate (parsed JSON or its text) and returns its parsed payload.
 * Throws a {@link CertificateError} when a field is missing or unknown, the key id does not
 * belong to the key, the signer is not trusted, or the signature does not match the payload.
 */
export async function verifyCertificate(
  certificate: unknown,
  options: VerifyOptions = {},
): Promise<CertifiedPayload> {
  let value = certificate;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      throw new CertificateError('the certificate is not JSON');
    }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new CertificateError('the certificate must be a JSON object');
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  const missing = FIELDS.filter((f) => !keys.includes(f));
  const extra = keys.filter((k) => !(FIELDS as readonly string[]).includes(k)).sort();
  if (missing.length > 0 || extra.length > 0) {
    throw new CertificateError(
      `certificate fields: missing [${missing.join(', ')}], unexpected [${extra.join(', ')}]`,
    );
  }
  if (record.type !== CERTIFICATE_TYPE || record.algorithm !== CERTIFICATE_ALGORITHM) {
    throw new CertificateError(`not an ${CERTIFICATE_ALGORITHM} ${CERTIFICATE_TYPE}`);
  }
  const rawKey = base64Decode(record.public_key, 'public_key', 32);
  const signature = base64Decode(record.signature, 'signature', 64);
  const payload = record.payload;
  if (typeof payload !== 'string') throw new CertificateError('`payload` must be the payload text');
  if (record.key_id !== (await keyIdOf(rawKey))) {
    throw new CertificateError('`key_id` does not belong to `public_key`');
  }
  if (options.trustedKeys !== undefined && !new Set(options.trustedKeys).has(record.public_key as string)) {
    throw new CertificateError(`signer ${String(record.key_id)} is not a trusted key`);
  }
  let key: CryptoKey;
  try {
    key = await subtle().importKey('raw', rawKey, { name: CERTIFICATE_ALGORITHM }, false, ['verify']);
  } catch {
    throw new CertificateError('`public_key` is not an Ed25519 public key');
  }
  const valid = await subtle().verify({ name: CERTIFICATE_ALGORITHM }, key, signature, utf8(payload));
  if (!valid) throw new CertificateError('the signature does not match the payload');
  return parsePayload(payload, 'the signed payload');
}

/** The files of a run directory that a certificate covers. */
export interface RunFiles {
  /** `certificate.json` (text or parsed). */
  certificate: unknown;
  /** The bytes of the snapshot file the payload names (`snapshot.parquet`). */
  snapshot: Uint8Array;
  /** The text of `validation.json`. */
  validation: string;
  /** The text of `strategy.json`. */
  strategy: string;
}

/** Options of {@link verifyRun}. */
export interface VerifyRunOptions extends VerifyOptions {
  /** The canonical strategy hash of a `strategy.json` text (the core's `strategyInfo`). */
  strategyHash: (specJson: string) => string;
}

/** What {@link verifyRun} established. */
export interface RunVerification {
  payload: CertifiedPayload;
  keyId: string;
  /** What held, in order: `signature`, `snapshot_sha256`, `report_sha256`, `strategy_hash`. */
  checks: string[];
  /** The certified verdict: did every quant check pass? */
  passed: boolean;
}

/**
 * Verifies the files of a chart-to-backtest run against its certificate: the signature, the
 * snapshot's and the report's SHA-256 and the strategy's canonical hash. Throws a
 * {@link CertificateError} on the first mismatch.
 */
export async function verifyRun(files: RunFiles, options: VerifyRunOptions): Promise<RunVerification> {
  const payload = await verifyCertificate(files.certificate, options);
  const checks = ['signature'];
  if ((await sha256Hex(files.snapshot)) !== payload.data.snapshot_sha256) {
    throw new CertificateError(`${payload.data.snapshot_file} is not the certified data snapshot`);
  }
  checks.push('snapshot_sha256');
  if ((await sha256Hex(files.validation)) !== payload.report_sha256) {
    throw new CertificateError('validation.json is not the certified report');
  }
  checks.push('report_sha256');
  if (options.strategyHash(files.strategy) !== payload.strategy.strategy_hash) {
    throw new CertificateError('strategy.json does not hash to the certified strategy_hash');
  }
  checks.push('strategy_hash');
  const certificate =
    typeof files.certificate === 'string' ? (JSON.parse(files.certificate) as SignedCertificate) : (files.certificate as SignedCertificate);
  return { payload, keyId: certificate.key_id, checks, passed: payload.passed };
}
