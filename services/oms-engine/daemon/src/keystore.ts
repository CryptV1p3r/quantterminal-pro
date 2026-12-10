/**
 * Encrypted store of trading keys.
 *
 * One file, AES-256-GCM, written atomically with mode 0600. The encryption key is either 32 raw
 * bytes (e.g. from the OS keychain or a secrets manager, passed in an environment variable) or
 * derived from a passphrase with scrypt. The store holds delegated trading keys only: a record
 * whose key is the owner's own key is refused, so a master key can never be saved here.
 */
import { createCipheriv, createDecipheriv, randomBytes, scrypt as scryptCallback } from 'node:crypto';
import { chmod, mkdir, open, readFile, rename, stat } from 'node:fs/promises';
import { dirname } from 'node:path';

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

export class KeyStore {
  readonly path: string;
  readonly #records = new Map<string, TradingKeyRecord>();
  #key: Buffer;
  #kdf: Envelope['kdf'];

  private constructor(path: string, key: Buffer, kdf: Envelope['kdf']) {
    this.path = path;
    this.#key = key;
    this.#kdf = kdf;
  }

  /** Opens the store at `path`, creating an empty one in memory if the file does not exist. */
  static async open(path: string, secret: KeystoreSecret): Promise<KeyStore> {
    let text: string | undefined;
    try {
      text = await readFile(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (text === undefined) {
      if (secret.kind === 'key') {
        return new KeyStore(path, rawKey(secret.key), { name: 'none' });
      }
      const salt = randomBytes(16);
      const params = { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p };
      const key = await scrypt(secret.passphrase.reveal(), salt, params);
      return new KeyStore(path, key, { name: 'scrypt', salt: salt.toString('base64'), ...params });
    }
    await KeyStore.#checkMode(path);
    let envelope: Envelope;
    try {
      envelope = JSON.parse(text) as Envelope;
    } catch {
      throw new KeystoreError(`${path} is not a key store`);
    }
    if (envelope.format !== FORMAT || envelope.version !== VERSION) {
      throw new KeystoreError(`${path} is not a version ${VERSION} key store`);
    }
    let key: Buffer;
    if (envelope.kdf.name === 'scrypt') {
      if (secret.kind !== 'passphrase') {
        throw new KeystoreError('this key store is protected by a passphrase, not a raw key');
      }
      const { salt, N, r, p } = envelope.kdf;
      key = await scrypt(secret.passphrase.reveal(), Buffer.from(salt, 'base64'), { N, r, p });
    } else {
      if (secret.kind !== 'key') {
        throw new KeystoreError('this key store is protected by a raw key, not a passphrase');
      }
      key = rawKey(secret.key);
    }
    const store = new KeyStore(path, key, envelope.kdf);
    for (const stored of store.#decrypt(envelope)) {
      const record: TradingKeyRecord = { ...stored, privateKey: new Secret(stored.privateKey) };
      store.#records.set(KeyStore.#id(record.owner, record.subaccount), record);
    }
    return store;
  }

  static #id(owner: string, subaccount: number): string {
    return `${owner}/${subaccount}`;
  }

  static async #checkMode(path: string): Promise<void> {
    if (process.platform === 'win32') return;
    const info = await stat(path);
    if ((info.mode & 0o077) !== 0) {
      throw new KeystoreError(`${path} is readable by other users; run chmod 600 on it`);
    }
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
    const previous = this.#records.get(id);
    this.#records.set(id, record);
    try {
      await this.#write();
    } catch (error) {
      if (previous === undefined) this.#records.delete(id);
      else this.#records.set(id, previous);
      throw error;
    }
  }

  async remove(owner: string, subaccount: number): Promise<boolean> {
    const id = KeyStore.#id(owner, subaccount);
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
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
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
  }
}
