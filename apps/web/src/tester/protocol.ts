/** Messages between the Strategy Tester and its worker. */

import type {
  BacktestConfigInput,
  BarColumns,
  StrategyBacktest,
  StrategyInfo,
  StrategySample,
  StrategySpec,
  ValidationConfigInput,
  ValidationReport,
} from '@quantterminal/quant-wasm/strategy';

export type StrategyLanguage = 'json' | 'typescript' | 'python';

/** What a compile returns: the specification and what the Rust core says about it. */
export interface Compiled {
  spec: StrategySpec;
  info: StrategyInfo;
}

export interface WorkerRequests {
  samples: { args: Record<string, never>; result: StrategySample[] };
  compile: { args: { language: StrategyLanguage; source: string }; result: Compiled };
  backtest: { args: { spec: StrategySpec; bars: BarColumns; config: BacktestConfigInput; mode: 'bars' | 'vectorized' }; result: StrategyBacktest };
  validate: { args: { spec: StrategySpec; bars: BarColumns; config: ValidationConfigInput }; result: ValidationReport };
}

export type RequestType = keyof WorkerRequests;

export type WorkerRequest = { [K in RequestType]: { id: number; type: K; args: WorkerRequests[K]['args'] } }[RequestType];

export type WorkerResponse = { id: number; ok: true; result: unknown } | { id: number; ok: false; error: string };

/** The files Pyodide starts from, by name. */
export type PyodideFiles = Record<string, ArrayBuffer>;

/** What the tester's worker asks of the guest that runs strategies: a module compiled to JavaScript, a Python source, or to get Python ready. */
export type GuestTask = { typescript: string } | { python: string } | { pyodide: PyodideFiles; helpers: string };
/** What the guest says: that it is there (first of all, and when Python is), the JSON of a specification, or what went wrong. Nothing in it is to be trusted. */
export type GuestAnswer = { ready: true } | { json: string } | { error: string };

/** The tester's worker asks the page for a sandbox, which only a page can open, and to close it again. */
export type RoomRequest = { open: number; script: string } | { close: number };
/** The page hands over a sandbox: the port to its guest comes with the message. */
export interface RoomOpened {
  room: number;
}
