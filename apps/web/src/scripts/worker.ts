/** Runs scripts off the page's thread, so a slow one never holds up a frame. */

import { loadQuantCore, scriptRun } from '@quantterminal/quant-wasm';

import type { RunRequest, RunResponse } from './protocol.ts';

const scope = globalThis as unknown as {
  postMessage(message: RunResponse, transfer: Transferable[]): void;
  addEventListener(type: 'message', listener: (event: MessageEvent<RunRequest>) => void): void;
};

const core = loadQuantCore();

scope.addEventListener('message', (event) => {
  const { id, source, bars, options } = event.data;
  core
    .then(() => {
      const started = performance.now();
      const run = scriptRun(source, bars, options);
      const buffers = new Set(run.plots.flatMap((plot) => [...plot.numbers, ...plot.colors.filter((c) => typeof c !== 'number')].map((column) => column.buffer as ArrayBuffer)));
      scope.postMessage({ id, ok: true, run, ms: performance.now() - started }, [...buffers]);
    })
    .catch((error: unknown) => scope.postMessage({ id, ok: false, error: error instanceof Error ? error.message : String(error) }, []));
});
