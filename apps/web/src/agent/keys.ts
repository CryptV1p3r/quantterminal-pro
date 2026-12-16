/**
 * This browser's certificate signing key: an Ed25519 WebCrypto key pair kept in IndexedDB. The
 * private key is created non-extractable, so its bytes can never be read, logged or sent; the
 * browser can only use it to sign. Where IndexedDB is unavailable the key lasts for the page.
 */

import { generateSigningKey, keyIdOf, publicKeyText, base64Decode } from '@quantterminal/sdk/certificates';

const DB = 'quantterminal-keys';
const STORE = 'keys';
const ID = 'certificate-ed25519';

export interface SigningKey {
  keys: CryptoKeyPair;
  keyId: string;
  publicKey: string;
  /** Whether the key survives a reload (stored in IndexedDB). */
  persistent: boolean;
}

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB refused to open'));
  });
}

function call<T>(db: IDBDatabase, mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const request = run(db.transaction(STORE, mode).objectStore(STORE));
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

async function describe(keys: CryptoKeyPair, persistent: boolean): Promise<SigningKey> {
  const publicKey = await publicKeyText(keys.publicKey);
  return { keys, publicKey, keyId: await keyIdOf(base64Decode(publicKey, 'public_key', 32)), persistent };
}

let pending: Promise<SigningKey> | null = null;

/** The stored key, created on first use. */
export function certificateKey(): Promise<SigningKey> {
  pending ??= (async () => {
    let db: IDBDatabase;
    try {
      db = await open();
    } catch {
      return describe(await generateSigningKey(), false);
    }
    try {
      const stored = (await call(db, 'readonly', (s) => s.get(ID))) as CryptoKeyPair | undefined;
      if (stored !== undefined) return await describe(stored, true);
      const keys = await generateSigningKey();
      await call(db, 'readwrite', (s) => s.put(keys, ID));
      return await describe(keys, true);
    } finally {
      db.close();
    }
  })();
  return pending;
}
