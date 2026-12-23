/** What the page and the script worker say to each other. */

import type { ScriptBars, ScriptOptions, ScriptRun } from '@quantterminal/quant-wasm';

export interface RunRequest {
  id: number;
  source: string;
  bars: ScriptBars;
  options: ScriptOptions;
}

/** `ms`: how long the run took. */
export type RunResponse = { id: number; ok: true; run: ScriptRun; ms: number } | { id: number; ok: false; error: string };
