/** Runs the order flow analysis off the page's thread, so a busy tape never holds up a frame. */

import { loadQuantCore } from '@quantterminal/quant-wasm';

import type { FlowRequest, FlowResponse } from './client.ts';
import { analyse, snapshots } from './flow.ts';

const scope = globalThis as unknown as {
  postMessage(message: FlowResponse): void;
  addEventListener(type: 'message', listener: (event: MessageEvent<FlowRequest>) => void): void;
};

const core = loadQuantCore();

scope.addEventListener('message', (event) => {
  const request = event.data;
  core
    .then(() => (request.type === 'analyse' ? analyse(request.args.tape, request.args.config) : snapshots(request.args.tape)))
    .then(
      (result) => scope.postMessage({ id: request.id, ok: true, result }),
      (error: unknown) => scope.postMessage({ id: request.id, ok: false, error: error instanceof Error ? error.message : String(error) }),
    );
});
