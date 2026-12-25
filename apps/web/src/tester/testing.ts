/** Runs strategy sources in tests the way the sandbox does: the guest's script in a context of its own, asked over a port. */

import vm from 'node:vm';

import type { StrategySpec } from '@quantterminal/quant-wasm/strategy';

import { guestScript, parseJson, transpile } from './compile.ts';
import type { GuestAnswer, GuestTask } from './protocol.ts';

/** What a new guest answers to one task. */
export function askGuest(task: GuestTask): Promise<GuestAnswer> {
  const { port1, port2 } = new MessageChannel();
  let start: ((event: unknown) => void) | undefined;
  vm.runInNewContext(guestScript(), { addEventListener: (_type: string, listener: (event: unknown) => void) => (start = listener) });
  return new Promise((resolve) => {
    port1.onmessage = ({ data }: MessageEvent<GuestAnswer>) => {
      if ('ready' in data) return port1.postMessage(task);
      port1.close();
      resolve(data);
    };
    start?.({ ports: [port2] });
  });
}

/** The specification a TypeScript source exports. */
export async function runTypeScript(source: string): Promise<StrategySpec> {
  const answer = await askGuest({ typescript: transpile(source) });
  if (!('json' in answer)) throw new Error('error' in answer ? answer.error : 'no answer');
  return parseJson(answer.json);
}
