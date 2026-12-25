import { randomBytes } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { keystoreSecret, rpcToken } from '../src/config.ts';
import { authorizeTradingKey, authorizedKeys, addressOfKey, newTradingKey } from '../src/keys.ts';
import { KeyStore, KeystoreError, type TradingKeyRecord, viewOf } from '../src/keystore.ts';
import { Secret } from '../src/secret.ts';
import Long from 'long';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'qt-keystore-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function record(owner: string): Promise<TradingKeyRecord> {
  const key = await newTradingKey();
  return {
    owner,
    subaccount: 0,
    address: key.address,
    publicKey: key.publicKey,
    privateKey: key.privateKey,
    authenticatorId: '7',
    markets: ['BTC-USD'],
    createdAt: 1_700_000_000_000,
  };
}

describe('Secret', () => {
  it('never prints its value', () => {
    const secret = new Secret('0xdeadbeef');
    expect(String(secret)).toBe('[redacted]');
    expect(JSON.stringify({ secret })).toBe('{"secret":"[redacted]"}');
    expect(inspect({ secret })).not.toContain('deadbeef');
    expect(secret.reveal()).toBe('0xdeadbeef');
  });
});

describe('KeyStore', () => {
  it('encrypts records at rest with a raw key, mode 0600', async () => {
    const path = join(dir, 'keys.json');
    const key = new Secret(randomBytes(32).toString('base64'));
    const owner = (await newTradingKey()).address;
    const r = await record(owner);
    const store = await KeyStore.open(path, { kind: 'key', key });
    await store.put(r);

    const text = await readFile(path, 'utf8');
    expect(text).not.toContain(r.privateKey.reveal().slice(2));
    expect(text).not.toContain(r.address);
    if (process.platform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(0o600);

    const reopened = await KeyStore.open(path, { kind: 'key', key });
    const loaded = reopened.get(owner, 0);
    expect(loaded?.privateKey.reveal()).toBe(r.privateKey.reveal());
    expect(loaded?.authenticatorId).toBe('7');
    expect(JSON.stringify(reopened.all())).not.toContain(r.privateKey.reveal());
    expect(viewOf(r)).not.toHaveProperty('privateKey');
    expect(viewOf(r).status).toBe('active');
  });

  it('works with a passphrase and refuses the wrong one', async () => {
    const path = join(dir, 'keys.json');
    const owner = (await newTradingKey()).address;
    const store = await KeyStore.open(path, { kind: 'passphrase', passphrase: new Secret('correct horse battery') });
    await store.put(await record(owner));
    const again = await KeyStore.open(path, { kind: 'passphrase', passphrase: new Secret('correct horse battery') });
    expect(again.all()).toHaveLength(1);
    await expect(
      KeyStore.open(path, { kind: 'passphrase', passphrase: new Secret('wrong') }),
    ).rejects.toThrow(KeystoreError);
    await expect(
      KeyStore.open(path, { kind: 'key', key: new Secret(randomBytes(32).toString('base64')) }),
    ).rejects.toThrow(/passphrase/);
  });

  it('detects tampering and loose permissions', async () => {
    const path = join(dir, 'keys.json');
    const key = new Secret(randomBytes(32).toString('base64'));
    const store = await KeyStore.open(path, { kind: 'key', key });
    await store.put(await record((await newTradingKey()).address));
    const envelope = JSON.parse(await readFile(path, 'utf8')) as { data: string };
    const data = Buffer.from(envelope.data, 'base64');
    data[0] = (data[0] ?? 0) ^ 1;
    envelope.data = data.toString('base64');
    await writeFile(path, JSON.stringify(envelope), { mode: 0o600 });
    await expect(KeyStore.open(path, { kind: 'key', key })).rejects.toThrow(/modified/);
    if (process.platform !== 'win32') {
      await chmod(path, 0o644);
      await expect(KeyStore.open(path, { kind: 'key', key })).rejects.toThrow(/chmod 600/);
    }
  });

  it('refuses to store an account owner key', async () => {
    const store = await KeyStore.open(join(dir, 'keys.json'), {
      kind: 'key',
      key: new Secret(randomBytes(32).toString('base64')),
    });
    const r = await record('ignored');
    await expect(store.put({ ...r, owner: r.address })).rejects.toThrow(/owner key/);
    expect(store.all()).toHaveLength(0);
  });

  it('does not bring back a key that another process removed', async () => {
    const path = join(dir, 'keys.json');
    const key = new Secret(randomBytes(32).toString('base64'));
    const first = (await newTradingKey()).address;
    const second = (await newTradingKey()).address;
    const daemon = await KeyStore.open(path, { kind: 'key', key });
    await daemon.put(await record(first));
    const cli = await KeyStore.open(path, { kind: 'key', key });
    expect(await cli.remove(first, 0)).toBe(true);

    await daemon.put(await record(second));
    expect(daemon.get(first, 0)).toBeUndefined();
    expect((await KeyStore.open(path, { kind: 'key', key })).all().map((r) => r.owner)).toEqual([second]);
    // Nothing is lost when two processes write at the same time.
    const owners = await Promise.all(Array.from({ length: 6 }, async () => (await newTradingKey()).address));
    await cli.reload();
    await Promise.all(owners.map(async (owner, i) => (i % 2 === 0 ? daemon : cli).put(await record(owner))));
    const after = await KeyStore.open(path, { kind: 'key', key });
    expect(after.all().map((r) => r.owner).sort()).toEqual([second, ...owners].sort());
    await expect(stat(`${path}.lock`)).rejects.toThrow(/ENOENT/);
  });

  it('does not start a store with an empty or a short passphrase', async () => {
    const path = join(dir, 'keys.json');
    for (const passphrase of ['', 'short']) {
      await expect(
        KeyStore.open(path, { kind: 'passphrase', passphrase: new Secret(passphrase) }),
      ).rejects.toThrow(/passphrase/);
    }
  });

  it('refuses a key that is not 32 bytes', async () => {
    await expect(
      KeyStore.open(join(dir, 'keys.json'), { kind: 'key', key: new Secret('c2hvcnQ=') }),
    ).rejects.toThrow(/32 bytes/);
  });
});

describe('secrets from files', () => {
  it('refuses an empty file', async () => {
    const path = join(dir, 'passphrase');
    await writeFile(path, ' \n', { mode: 0o600 });
    expect(() => keystoreSecret({ QT_DAEMON_KEYSTORE_PASSPHRASE_FILE: path })).toThrow(/is empty/);
    expect(() => rpcToken({ QT_DAEMON_TOKEN_FILE: path })).toThrow(/is empty/);
  });
});

describe('trading keys', () => {
  it('generates keys whose address matches the private key', async () => {
    const key = await newTradingKey();
    expect(key.address).toMatch(/^dydx1/);
    expect(await addressOfKey(key.privateKey)).toEqual({ address: key.address, publicKey: key.publicKey });
  });

  it('authorizes only order placement and cancellation, on one subaccount and listed markets', async () => {
    const key = await newTradingKey();
    const args = authorizeTradingKey(key.publicKey, 3, [1, 0, 1]);
    expect(args.type).toBe('AllOf');
    const decode = (b64: string) => Buffer.from(b64, 'base64').toString('utf8');
    const nodes = JSON.parse(Buffer.from(args.data).toString('utf8')) as { type: string; config: string }[];
    expect(nodes.map((n) => n.type)).toEqual([
      'SignatureVerification',
      'AnyOf',
      'SubaccountFilter',
      'ClobPairIdFilter',
    ]);
    expect(nodes[0]?.config).toBe(key.publicKey);
    const filters = JSON.parse(decode(nodes[1]?.config ?? '')) as { type: string; config: string }[];
    expect(filters.map((f) => [f.type, decode(f.config)])).toEqual([
      ['MessageFilter', '/dydxprotocol.clob.MsgPlaceOrder'],
      ['MessageFilter', '/dydxprotocol.clob.MsgCancelOrder'],
    ]);
    expect(decode(nodes[2]?.config ?? '')).toBe('3');
    expect(decode(nodes[3]?.config ?? '')).toBe('0,1');

    // The SDK's own parser finds the key in an account's authenticators.
    const parsed = authorizedKeys([{ id: Long.fromNumber(12, true), type: 'AllOf', config: args.data }]);
    expect(parsed).toEqual([{ id: '12', address: key.address, publicKey: key.publicKey }]);
  });
});
