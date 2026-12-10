/**
 * QuantTerminal Pro's Rust core in Node.js as a native addon (napi-rs): the indicator catalog
 * and engine, volume profile, cumulative volume delta and canonical primitive validation.
 *
 * Same API and the same numbers as `@quantterminal/quant-wasm` in the browser, without loading
 * WebAssembly: services, scripts and backtests on the server compute exactly what the chart
 * draws. Build the addon with `pnpm --filter @quantterminal/quant-node build`
 * (`scripts/build-node.sh`); `QUANT_NODE_BINDING` may point at another build of it.
 */

import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import type {
  BarArrays,
  IndicatorParams,
  IndicatorSeries,
  IndicatorSpec,
  VolumeProfile,
} from '@quantterminal/quant-wasm';

export type {
  BarArrays,
  IndicatorCategory,
  IndicatorInput,
  IndicatorParams,
  IndicatorSeries,
  IndicatorSpec,
  ParamSpec,
  VolumeProfile,
} from '@quantterminal/quant-wasm';

/** The functions `crates/quant-node` exports. */
interface NativeCore {
  indicatorCatalog(): string;
  computeIndicator(
    id: string,
    paramsJson: string,
    open: Float64Array,
    high: Float64Array,
    low: Float64Array,
    close: Float64Array,
    volume: Float64Array,
    tsOpenMs?: Float64Array | null,
  ): { name: string; offset: number; values: Float64Array }[];
  volumeProfile(high: Float64Array, low: Float64Array, volume: Float64Array, rows: number, valueArea: number): string;
  cumulativeVolumeDelta(signedSizes: Float64Array): Float64Array;
  validatePrimitiveJson(primitive: string, json: string): string;
  canonicalDdl(): string;
}

/** Where the addon is loaded from. */
export const BINDING_PATH =
  process.env.QUANT_NODE_BINDING ?? fileURLToPath(new URL('../native/quant_core.node', import.meta.url));

let native: NativeCore | null = null;

function core(): NativeCore {
  if (native === null) {
    if (!existsSync(BINDING_PATH)) {
      throw new Error(
        `quant-core native addon not found at ${BINDING_PATH}: run \`pnpm --filter @quantterminal/quant-node build\``,
      );
    }
    native = createRequire(import.meta.url)(BINDING_PATH) as NativeCore;
  }
  return native;
}

let catalogCache: readonly IndicatorSpec[] | null = null;

/** Every chart indicator with its parameters, inputs and outputs. */
export function indicatorCatalog(): readonly IndicatorSpec[] {
  catalogCache ??= Object.freeze(JSON.parse(core().indicatorCatalog()) as IndicatorSpec[]);
  return catalogCache;
}

/** Catalog entry by id. */
export function findIndicator(id: string): IndicatorSpec | undefined {
  return indicatorCatalog().find((spec) => spec.id === id);
}

function f64(values: ArrayLike<number>): Float64Array {
  return values instanceof Float64Array ? values : Float64Array.from(values);
}

/**
 * Computes catalog indicator `id` on `bars`. Throws on an unknown id, unknown or out-of-range
 * parameters, mismatched column lengths or non-finite inputs.
 */
export function computeIndicator(id: string, params: IndicatorParams, bars: BarArrays): IndicatorSeries[] {
  return core().computeIndicator(
    id,
    JSON.stringify(params),
    f64(bars.open),
    f64(bars.high),
    f64(bars.low),
    f64(bars.close),
    f64(bars.volume),
    bars.tsOpenMs === undefined ? null : f64(bars.tsOpenMs),
  );
}

/** Volume profile of bars (or trades with `high = low = price`). */
export function volumeProfile(
  high: ArrayLike<number>,
  low: ArrayLike<number>,
  volume: ArrayLike<number>,
  rows: number,
  valueArea = 0.7,
): VolumeProfile {
  return JSON.parse(core().volumeProfile(f64(high), f64(low), f64(volume), rows, valueArea)) as VolumeProfile;
}

/** Running sum of aggressor-signed trade sizes (`+` buys, `-` sells). */
export function cumulativeVolumeDelta(signedSizes: ArrayLike<number>): Float64Array {
  return core().cumulativeVolumeDelta(f64(signedSizes));
}

/** Validation issues (`{code, field}`) of one primitive given as JSON, from the Rust validator. */
export function validatePrimitiveJson(primitive: string, json: string): { code: string; field: string }[] {
  return JSON.parse(core().validatePrimitiveJson(primitive, json)) as { code: string; field: string }[];
}

/** The canonical DuckDB DDL. */
export function canonicalDdl(): string {
  return core().canonicalDdl();
}
