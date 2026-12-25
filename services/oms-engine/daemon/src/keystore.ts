/**
 * Encrypted store of trading keys.
 *
 * One file, AES-256-GCM, written atomically with mode 0600. The encryption key is either 32 raw
 * bytes (e.g. from the OS keychain or a secrets manager, passed in an environment variable) or
 * derived from a passphrase with scrypt. The store holds delegated trading keys only: a record
 * whose key is the owner's own key is refused, so a master key can never be saved here.
 *
 * The daemon and the `keys` commands share the file. Every change is made under a lock file to what
 * the file holds at that moment, and `reload` brings in what another process changed, so a key that
 * was forgotten there is neither used nor written back here.
 */
import { createCipheriv, createDecipheriv, randomBytes, scrypt as scryptCallback } from 'node:crypto';
import { chmod, mkdir, open, rename, rm, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { Secret } from './secret.ts';

export interface TradingKeyRecord {
  /** The dYdX account that authorized the key. */
  owner: string;
  subaccount: number;
  /** Address of the trading key itself. */
  address: string;
  publicKey: string;
  privateKey: Secret;
  /** Id of the owner's authenticator for this key; `null` until the owner has added it. */
  authenticatorId: string | null;
  /** Markets the authenticator is restricted to (empty: all markets). */
  markets: string[];
  createdAt: number;
}

/** A record without its private key: what RPC callers and logs see. */
export interface TradingKeyView {
  owner: string;
  subaccount: number;
  address: string;
  publicKey: string;
  authenticatorId: string | null;
  markets: string[];
  createdAt: number;
  status: 'pending' | 'active';
}

export type KeystoreSecret =
  | { kind: 'key'; key: Secret }
  | { kind: 'passphrase'; passphrase: Secret };

export class KeystoreError extends Error {
  override name = 'KeystoreError';
}

const FORMAT = 'quantterminal-oms-daemon/trading-keys';
const VERSION = 1;
const AAD = Buffer.from(`${FORMAT}/v${VERSION}`);
/** A new store takes no passphrase shorter than this; one that exists keeps the one it has. */
const MIN_PASSPHRASE = 12;
/** A change takes milliseconds: a lock file older than this was left by a process that died. */
const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 15_000;
const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 } as const;

interface Envelope {
  format: string;
  version: number;
  kdf: { name: 'none' } | { name: 'scrypt'; salt: string; N: number; r: number; p: number };
  iv: string;
  tag: string;
  data: string;
}

interface StoredRecord {
  owner: string;
  subaccount: number;
  address: string;
  publicKey: string;
  privateKey: string;
  authenticatorId: string | null;
  markets: string[];
  createdAt: number;
}

export function viewOf(record: TradingKeyRecord): TradingKeyView {
  return {
    owner: record.owner,
    subaccount: record.subaccount,
    address: record.address,
    publicKey: record.publicKey,
    authenticatorId: record.authenticatorId,
    markets: [...record.markets],
    createdAt: record.createdAt,
    status: record.authenticatorId === null ? 'pending' : 'active',
  };
}

function scrypt(passphrase: string, salt: Buffer, params: { N: number; r: number; p: number }): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(passphrase, salt, 32, { ...params, maxmem: SCRYPT.maxmem }, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

function rawKey(secret: Secret): Buffer {
  const key = Buffer.from(secret.reveal(), 'base64');
  if (key.length !== 32) {
    throw new KeystoreError('the key store key must be 32 bytes, base64-encoded');
  }
  return key;
}

function stampOf(info: { ino: bigint; mtimeNs: bigint; size: bigint }): string {
  return `${info.ino}:${info.mtimeNs}:${info.size}`;
}

/** Holds `path` (created exclusively) while `work` runs. */
async function locked<T>(path: string, work: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      await (await open(path, 'wx', 0o600)).close();
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const held = await stat(path).catch(() => undefined);
    if (held !== undefined && Date.now() - held.mtimeMs > LOCK_STALE_MS) await rm(path, { force: true });
    else if (Date.now() > deadline) throw new KeystoreError(`another process keeps ${path}`);
    else await sleep(10);
  }
  try {
    return await work();
  } finally {
    await rm(path, { force: true });
  }
}

export class KeyStore {
  readonly path: string;
  readonly #secret: KeystoreSecret;
  readonly #records = new Map<string, TradingKeyRecord>();
  #key: Buffer;
  #kdf: Envelope['kdf'];
  /** Which file the records are from: every write puts a new one in place. */
  #stamp = '';
  #changes: Promise<unknown> = Promise.resolve();

  private constructor(path: string, secret: KeystoreSecret, key: Buffer, kdf: Envelope['kdf']) {
    this.path = path;
    this.#secret = secret;
    this.#key = key;
    this.#kdf = kdf;
  }

  /** Opens the store at `path`, creating an empty one in memory if the file does not exist. */
  static async open(path: string, secret: KeystoreSecret): Promise<KeyStore> {
    const found = await KeyStore.#read(path);
    if (found !== undefined) {
      const store = new KeyStore(path, secret, await KeyStore.#keyOf(found.envelope.kdf, secret), found.envelope.kdf);
      store.#take(found.envelope, found.stamp);
      return store;
    }
    if (secret.kind === 'key') {
      return new KeyStore(path, secret, rawKey(secret.key), { name: 'none' });
    }
    if (secret.passphrase.reveal().length < MIN_PASSPHRASE) {
      throw new KeystoreError(`the passphrase of a new key store must have at least ${MIN_PASSPHRASE} characters`);
    }
    const kdf = { name: 'scrypt' as const, salt: randomBytes(16).toString('base64'), N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p };
    return new KeyStore(path, secret, await KeyStore.#keyOf(kdf, secret), kdf);
  }

  static async #keyOf(kdf: Envelope['kdf'], secret: KeystoreSecret): Promise<Buffer> {
    if (kdf.name === 'scrypt') {
      if (secret.kind !== 'passphrase') {
        throw new KeystoreError('this key store is protected by a passphrase, not a raw key');
      }
      const { salt, N, r, p } = kdf;
      return scrypt(secret.passphrase.reveal(), Buffer.from(salt, 'base64'), { N, r, p });
    }
    if (secret.kind !== 'key') {
      throw new KeystoreError('this key store is protected by a raw key, not a passphrase');
    }
    return rawKey(secret.key);
  }

  static async #read(path: string): Promise<{ envelope: Envelope; stamp: string } | undefined> {
    let file;
    try {
      file = await open(path, 'r');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    try {
      const info = await file.stat({ bigint: true });
      if (process.platform !== 'win32' && (info.mode & 0o077n) !== 0n) {
        throw new KeystoreError(`${path} is readable by other users; run chmod 600 on it`);
      }
      let envelope: Envelope;
      try {
        envelope = JSON.parse(await file.readFile('utf8')) as Envelope;
      } catch {
        throw new KeystoreError(`${path} is not a key store`);
      }
      if (envelope.format !== FORMAT || envelope.version !== VERSION) {
        throw new KeystoreError(`${path} is not a version ${VERSION} key store`);
      }
      return { envelope, stamp: stampOf(info) };
    } finally {
      await file.close();
    }
  }

  #take(envelope: Envelope, stamp: string): void {
    const stored = this.#decrypt(envelope);
    this.#records.clear();
    for (const one of stored) {
      this.#records.set(KeyStore.#id(one.owner, one.subaccount), { ...one, privateKey: new Secret(one.privateKey) });
    }
    this.#stamp = stamp;
  }

  static #id(owner: string, subaccount: number): string {
    return `${owner}/${subaccount}`;
  }

  /** Brings in what another process changed; whether anything did. */
  async reload(): Promise<boolean> {
    return this.#change(() => this.#refresh());
  }

  async #refresh(): Promise<boolean> {
    const info = await stat(this.path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (info !== undefined && stampOf(info) === this.#stamp) return false;
    const found = info === undefined ? undefined : await KeyStore.#read(this.path);
    if (found === undefined) {
      const had = this.#stamp !== '';
      this.#records.clear();
      this.#stamp = '';
      return had;
    }
    if (JSON.stringify(found.envelope.kdf) !== JSON.stringify(this.#kdf)) {
      this.#key = await KeyStore.#keyOf(found.envelope.kdf, this.#secret);
      this.#kdf = found.envelope.kdf;
    }
    this.#take(found.envelope, found.stamp);
    return true;
  }

  /** One change or reload at a time in this process. */
  #change<T>(work: () => Promise<T>): Promise<T> {
    const done = this.#changes.then(work);
    this.#changes = done.catch(() => undefined);
    return done;
  }

  /** One change at a time in every process, made to what the file holds now. */
  #update<T>(work: () => Promise<T>): Promise<T> {
    return this.#change(async () => {
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
      return locked(`${this.path}.lock`, async () => {
        await this.#refresh();
        return work();
      });
    });
  }

  get(owner: string, subaccount: number): TradingKeyRecord | undefined {
    return this.#records.get(KeyStore.#id(owner, subaccount));
  }

  all(): TradingKeyRecord[] {
    return [...this.#records.values()];
  }

  /** Saves `record`, replacing the key of the same owner and subaccount. */
  async put(record: TradingKeyRecord): Promise<void> {
    if (record.address === record.owner) {
      throw new KeystoreError(
        'refusing to store the account owner key: only delegated trading keys are kept',
      );
    }
    const id = KeyStore.#id(record.owner, record.subaccount);
    await this.#update(async () => {
      const previous = this.#records.get(id);
      this.#records.set(id, record);
      try {
        await this.#write();
      } catch (error) {
        if (previous === undefined) this.#records.delete(id);
        else this.#records.set(id, previous);
        throw error;
      }
    });
  }

  async remove(owner: string, subaccount: number): Promise<boolean> {
    const id = KeyStore.#id(owner, subaccount);
    return this.#update(async () => {
      const previous = this.#records.get(id);
      if (previous === undefined) return false;
      this.#records.delete(id);
      try {
        await this.#write();
      } catch (error) {
        this.#records.set(id, previous);
        throw error;
      }
      return true;
    });
  }

  #decrypt(envelope: Envelope): StoredRecord[] {
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.#key, Buffer.from(envelope.iv, 'base64'));
      decipher.setAAD(AAD);
      decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
      const plain = Buffer.concat([
        decipher.update(Buffer.from(envelope.data, 'base64')),
        decipher.final(),
      ]);
      return JSON.parse(plain.toString('utf8')) as StoredRecord[];
    } catch {
      throw new KeystoreError(
        'cannot decrypt the key store: wrong key or passphrase, or the file was modified',
      );
    }
  }

  async #write(): Promise<void> {
    const stored: StoredRecord[] = this.all().map((r) => ({
      owner: r.owner,
      subaccount: r.subaccount,
      address: r.address,
      publicKey: r.publicKey,
      privateKey: r.privateKey.reveal(),
      authenticatorId: r.authenticatorId,
      markets: r.markets,
      createdAt: r.createdAt,
    }));
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#key, iv);
    cipher.setAAD(AAD);
    const data = Buffer.concat([cipher.update(JSON.stringify(stored), 'utf8'), cipher.final()]);
    const envelope: Envelope = {
      format: FORMAT,
      version: VERSION,
      kdf: this.#kdf,
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: data.toString('base64'),
    };
    const temporary = `${this.path}.${process.pid}.tmp`;
    const handle = await open(temporary, 'w', 0o600);
    try {
      await handle.writeFile(JSON.stringify(envelope));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(temporary, 0o600);
    await rename(temporary, this.path);
    const info = await stat(this.path, { bigint: true });
    this.#stamp = stampOf(info);
  }
}
