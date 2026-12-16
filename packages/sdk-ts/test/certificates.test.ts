/**
 * Signed certificates on WebCrypto: the certificate the Python SDK recorded verifies here, a
 * fresh pipeline run through the native core writes its byte-identical payload, tampering is
 * refused, and a run signed here verifies file by file.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { agentPlan, agentRun, strategyInfo, type AgentBars, type DataSource } from '@quantterminal/quant-node';
import { describe, expect, it } from 'vitest';

import {
  CertificateError,
  base64Decode,
  base64Encode,
  generateSigningKey,
  keyIdOf,
  publicKeyText,
  sha256Hex,
  signCertificate,
  verifyCertificate,
  verifyRun,
  type SignedCertificate,
} from '../src/certificates/certificates.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const recorded = JSON.parse(readFileSync(join(ROOT, 'fixtures/agent/signed-certificate.json'), 'utf8')) as {
  request: string;
  issued_at_ms: number;
  certificate: SignedCertificate;
};
const candles = JSON.parse(readFileSync(join(ROOT, 'fixtures/indicators/candles.json'), 'utf8')) as {
  ts_open: number[];
  open: number[];
  high: number[];
  low: number[];
  close: number[];
  volume: number[];
};
const bars: AgentBars = { ...candles, tsOpenMs: candles.ts_open };

async function refused(certificate: unknown, pattern: RegExp, trustedKeys?: string[]): Promise<void> {
  const options = trustedKeys === undefined ? {} : { trustedKeys };
  await expect(verifyCertificate(certificate, options)).rejects.toThrow(pattern);
  await expect(verifyCertificate(certificate, options)).rejects.toBeInstanceOf(CertificateError);
}

describe('the certificate the Python SDK recorded', () => {
  const cert = recorded.certificate;

  it('verifies with WebCrypto, as text or parsed', async () => {
    const payload = await verifyCertificate(cert, { trustedKeys: [cert.public_key] });
    expect(payload.type).toBe('quantterminal.validation-certificate');
    expect(payload.issued_at).toBe(recorded.issued_at_ms);
    expect(payload.request).toBe(recorded.request);
    expect(payload.data).toMatchObject({ symbol: 'BTCUSDT', venue: 'binance', timeframe: '1h', bars: 3000 });
    expect(payload.failed.length > 0).toBe(!payload.passed);
    expect(await verifyCertificate(JSON.stringify(cert))).toEqual(payload);
  });

  it('is what a fresh run through the native core writes, byte for byte', async () => {
    const payload = await verifyCertificate(cert);
    const plan = agentPlan(recorded.request);
    const source: DataSource = {
      symbol: payload.data.symbol,
      venue: payload.data.venue,
      asset_class: payload.data.asset_class,
      timeframe: payload.data.timeframe,
      snapshot_sha256: payload.data.snapshot_sha256,
      snapshot_file: payload.data.snapshot_file,
    };
    const result = agentRun(plan, bars, source, { issued_at_ms: recorded.issued_at_ms });
    expect(result.artifacts.certificate_payload).toBe(cert.payload);
    expect(await sha256Hex(result.artifacts.validation_json ?? '')).toBe(payload.report_sha256);
    expect(strategyInfo(result.strategy.spec_json).strategy_hash).toBe(payload.strategy.strategy_hash);
  });

  it('refuses every kind of tampering', async () => {
    await refused({ ...cert, payload: cert.payload.replace('"passed":false', '"passed":true') }, /signature does not match/);
    expect(cert.payload.includes('"passed":false')).toBe(true);
    await refused({ ...cert, signature: base64Encode(new Uint8Array(64)) }, /signature does not match/);
    const other = await generateSigningKey();
    const otherKey = await publicKeyText(other.publicKey);
    await refused({ ...cert, public_key: otherKey }, /key_id/);
    await refused(
      { ...cert, public_key: otherKey, key_id: await keyIdOf(base64Decode(otherKey, 'k', 32)) },
      /signature does not match/,
    );
    await refused({ ...cert, key_id: '0'.repeat(16) }, /key_id/);
    await refused(cert, /not a trusted key/, [otherKey]);
    await refused({ ...cert, comment: 'x' }, /unexpected \[comment\]/);
    const { signature: _dropped, ...unsigned } = cert;
    await refused(unsigned, /missing \[signature\]/);
    await refused({ ...cert, algorithm: 'ES256' }, /not an Ed25519/);
    await refused({ ...cert, signature: `${cert.signature.slice(0, -2)}!=` }, /not valid base64/);
    await refused({ ...cert, signature: cert.public_key }, /must be 64 bytes, not 32/);
    await refused('{', /not JSON/);
    await refused([], /JSON object/);
  });
});

describe('signing in TypeScript', () => {
  it('signs with a non-extractable key and verifies a whole run', async () => {
    const keys = await generateSigningKey();
    expect(keys.privateKey.extractable).toBe(false);
    await expect(crypto.subtle.exportKey('pkcs8', keys.privateKey)).rejects.toThrow();

    // Any bytes stand in for the Parquet snapshot: the certificate pins their SHA-256.
    const snapshot = new TextEncoder().encode(JSON.stringify(candles.close));
    const plan = agentPlan('fetch BTC 1h data -> find hammer -> backtest with $5,000');
    const source: DataSource = {
      symbol: 'BTCUSDT',
      venue: 'binance',
      asset_class: 'CRYPTO',
      timeframe: '1h',
      snapshot_sha256: await sha256Hex(snapshot),
      snapshot_file: 'snapshot.parquet',
    };
    const result = agentRun(plan, bars, source, { issued_at_ms: 1_765_000_000_000 });
    const payloadText = result.artifacts.certificate_payload;
    const validation = result.artifacts.validation_json;
    expect(payloadText).not.toBeNull();
    expect(validation).not.toBeNull();
    if (payloadText === null || validation === null) return;

    const certificate = await signCertificate(payloadText, keys);
    expect(certificate.key_id).toMatch(/^[0-9a-f]{16}$/);
    const files = { certificate: JSON.stringify(certificate), snapshot, validation, strategy: result.strategy.spec_json };
    const strategyHash = (spec: string): string => strategyInfo(spec).strategy_hash;
    const verified = await verifyRun(files, { strategyHash, trustedKeys: [certificate.public_key] });
    expect(verified.checks).toEqual(['signature', 'snapshot_sha256', 'report_sha256', 'strategy_hash']);
    expect(verified.keyId).toBe(certificate.key_id);
    expect(verified.passed).toBe(verified.payload.passed);
    expect(verified.payload.strategy.initial_equity).toBe(5000);

    const changed = snapshot.slice();
    changed[0] = (changed[0] ?? 0) ^ 1;
    await expect(verifyRun({ ...files, snapshot: changed }, { strategyHash })).rejects.toThrow(/certified data snapshot/);
    await expect(verifyRun({ ...files, validation: `${validation} ` }, { strategyHash })).rejects.toThrow(
      /certified report/,
    );
    const spec = JSON.parse(result.strategy.spec_json) as { name: string };
    await expect(
      verifyRun({ ...files, strategy: JSON.stringify({ ...spec, name: `${spec.name} v2` }) }, { strategyHash }),
    ).rejects.toThrow(/strategy_hash/);
    await expect(signCertificate('{"type":"other"}', keys)).rejects.toThrow(CertificateError);
  });
});
