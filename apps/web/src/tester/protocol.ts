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
