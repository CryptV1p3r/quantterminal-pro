/** The user's own sound for a filled order: a file that stays in this browser (IndexedDB) and is never sent anywhere. */

import { useSyncExternalStore } from 'react';

export interface OwnSound {
  name: string;
  bytes: ArrayBuffer;
  audio: AudioBuffer;
  /** Seconds of silence before the sound begins. They are skipped, or a fill would be heard late. */
  start: number;
}

export const MAX_SOUND_BYTES = 2 * 1024 * 1024;
export const MAX_SOUND_SECONDS = 10;
/** About -46 dB: below it a recording counts as silent. */
const SILENCE = 0.005;

/** The first sample that can be heard in any channel, or `null` when none can. */
export function firstHeard(channels: readonly Float32Array[]): number | null {
  const starts = channels.map((samples) => samples.findIndex((x) => Math.abs(x) >= SILENCE)).filter((i) => i >= 0);
  return starts.length === 0 ? null : Math.min(...starts);
}

/** Reads a sound. An error says in plain words what is wrong with the file. */
async function decode(name: string, bytes: ArrayBuffer): Promise<OwnSound> {
  let audio: AudioBuffer;
  try {
    // Decoding takes the buffer it is given, and an offline context needs no click on the page.
    audio = await new OfflineAudioContext(1, 1, 48_000).decodeAudioData(bytes.slice(0));
  } catch {
    throw new Error('This browser cannot play that file. Try an MP3 or WAV file.');
  }
  if (audio.duration > MAX_SOUND_SECONDS) throw new Error(`That sound is longer than ${MAX_SOUND_SECONDS} seconds.`);
  const first = firstHeard(Array.from({ length: audio.numberOfChannels }, (_, i) => audio.getChannelData(i)));
  if (first === null) throw new Error('That file is silent.');
  return { name, bytes, audio, start: first / audio.sampleRate };
}

const [DB_NAME, STORE, KEY] = ['quantterminal-sounds', 'sounds', 'fill'];

async function withStore<T>(mode: IDBTransactionMode, ask: (store: IDBObjectStore) => { readonly result: T }): Promise<T> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open(DB_NAME, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error ?? new Error('IndexedDB did not open'));
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const request = ask(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB refused'));
    });
  } finally {
    db.close();
  }
}

let current: OwnSound | null = null;
/** Set once the user has chosen something, which a slow first read must not undo. */
let chosen = false;
const listeners = new Set<() => void>();

function show(sound: OwnSound | null): void {
  current = sound;
  for (const listener of listeners) listener();
}

/** The user's sound, ready to play, or `null` for the built-in one. */
export const ownFillSound = (): OwnSound | null => current;

/** Reads the kept sound when the app starts, so that the first fill already has it. */
export async function loadFillSound(): Promise<void> {
  try {
    const kept = await withStore<unknown>('readonly', (store) => store.get(KEY));
    if (typeof kept !== 'object' || kept === null) return;
    const { name, bytes } = kept as Partial<OwnSound>;
    if (typeof name !== 'string' || !(bytes instanceof ArrayBuffer)) return;
    const sound = await decode(name, bytes);
    if (!chosen) show(sound);
  } catch {
    // Storage unavailable or the file unreadable: the built-in sound plays.
  }
}

/** Uses a sound from now on, or the built-in one for `null`. */
export async function keepFillSound(sound: OwnSound | null): Promise<void> {
  chosen = true;
  show(sound);
  try {
    await withStore<unknown>('readwrite', (store) => (sound === null ? store.delete(KEY) : store.put({ name: sound.name, bytes: sound.bytes }, KEY)));
  } catch {
    // Storage unavailable: the choice lasts for this page.
  }
}

/** Uses the sound in a file. Throws with a message for the user when it cannot be used. */
export async function chooseFillSound(file: File): Promise<OwnSound> {
  if (file.size > MAX_SOUND_BYTES) throw new Error('That file is larger than 2 MB.');
  const sound = await decode(file.name, await file.arrayBuffer());
  await keepFillSound(sound);
  return sound;
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
export const useOwnFillSound = (): OwnSound | null => useSyncExternalStore(subscribe, ownFillSound);
