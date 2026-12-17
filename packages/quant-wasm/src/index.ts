/**
 * QuantTerminal Pro's Rust core in the browser: the indicator catalog and engine, volume
 * profile, cumulative volume delta and canonical primitive validation, compiled to WebAssembly.
 *
 * Call {@link loadQuantCore} (async, fetches the `.wasm`) or {@link loadQuantCoreSync} (with
 * the bytes in hand, e.g. in tests or workers) once before anything else.
 */

import init, {
  canonicalDdl as rawCanonicalDdl,
  computeIndicator as rawComputeIndicator,
  cumulativeVolumeDelta as rawCumulativeVolumeDelta,
  indicatorCatalog as rawIndicatorCatalog,
  initSync,
  validatePrimitiveJson as rawValidatePrimitiveJson,
  volumeProfile as rawVolumeProfile,
} from '../pkg/quant_core.js';

/** Picker group. */
export type IndicatorCategory =
  | 'overlap'
  | 'trend'
  | 'momentum'
  | 'volatility'
  | 'volume'
  | 'statistic'
  | 'price';

/** A bar field an indicator reads. */
export type IndicatorInput = 'open' | 'high' | 'low' | 'close' | 'volume' | 'timestamp';

/** One parameter with its default and valid range. */
export type ParamSpec =
  | { name: string; type: 'int'; default: number; min: number; max: number }
  | { name: string; type: 'float'; default: number; min: number; max: number }
  | { name: string; type: 'choice'; default: string; options: string[] };

/** Catalog entry for one chart indicator. */
export interface IndicatorSpec {
  id: string;
  name: string;
  category: IndicatorCategory;
  /** Drawn on the price pane (`true`) or in its own pane. */
  overlay: boolean;
  inputs: IndicatorInput[];
  params: ParamSpec[];
  /** Output names, in the order {@link computeIndicator} returns them. */
  outputs: string[];
  /** `talib`: reproduces TA-Lib 0.8.4. `definitional`: follows the published formula. */
  reference: 'talib' | 'definitional';
}

/** Parameter values by name; absent names take their defaults. */
export type IndicatorParams = Readonly<Record<string, number | string>>;

/** Bar columns, all the same length. */
export interface BarArrays {
  open: ArrayLike<number>;
  high: ArrayLike<number>;
  low: ArrayLike<number>;
  close: ArrayLike<number>;
  volume: ArrayLike<number>;
  /** Bar open times in epoch milliseconds; required by anchored indicators (VWAP). */
  tsOpenMs?: ArrayLike<number>;
}

/** One computed series. */
export interface IndicatorSeries {
  name: string;
  /** Bars to shift when drawing: positive to the right, negative to the left. */
  offset: number;
  /** One value per bar; `NaN` during warm-up. */
  values: Float64Array;
}

/** Volume per price row with point of control and value area (rows counted from the bottom). */
export interface VolumeProfile {
  bottom: number;
  top: number;
  row_volumes: number[];
  poc_row: number;
  value_area_low_row: number;
  value_area_high_row: number;
}

/** What `initSync` / `init` accept: the wasm bytes, a compiled module, or (async) a URL. */
export type WasmSource = BufferSource | WebAssembly.Module;

let loading: Promise<void> | null = null;
let loaded = false;

/** Loads the WebAssembly module (once); by default fetched next to the generated bindings. */
export function loadQuantCore(source?: WasmSource | URL | string): Promise<void> {
  loading ??= init(source === undefined ? undefined : { module_or_path: source }).then(() => {
    loaded = true;
  });
  return loading;
}

/** Instantiates the module synchronously from bytes or a compiled module (once). */
export function loadQuantCoreSync(source: WasmSource): void {
  if (loaded) return;
  initSync({ module: source });
  loaded = true;
  loading = Promise.resolve();
}

/** Whether the module is ready. */
export function isQuantCoreLoaded(): boolean {
  return loaded;
}

function requireLoaded(): void {
  if (!loaded) {
    throw new Error('quant-core WebAssembly is not loaded: call loadQuantCore() first');
  }
}

let catalogCache: readonly IndicatorSpec[] | null = null;

/** Every chart indicator with its parameters, inputs and outputs. */
export function indicatorCatalog(): readonly IndicatorSpec[] {
  requireLoaded();
  catalogCache ??= Object.freeze(JSON.parse(rawIndicatorCatalog()) as IndicatorSpec[]);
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
export function computeIndicator(
  id: string,
  params: IndicatorParams,
  bars: BarArrays,
): IndicatorSeries[] {
  requireLoaded();
  const result = rawComputeIndicator(
    id,
    JSON.stringify(params),
    f64(bars.open),
    f64(bars.high),
    f64(bars.low),
    f64(bars.close),
    f64(bars.volume),
    bars.tsOpenMs === undefined ? undefined : f64(bars.tsOpenMs),
  );
  try {
    const series: IndicatorSeries[] = [];
    for (let i = 0; i < result.count; i += 1) {
      const name = result.name(i);
      const offset = result.offset(i);
      const values = result.values(i);
      if (name === undefined || offset === undefined || values === undefined) {
        throw new Error(`indicator ${id}: output ${i} is missing`);
      }
      series.push({ name, offset, values });
    }
    return series;
  } finally {
    result.free();
  }
}

/** Volume profile of bars (or trades with `high = low = price`). */
export function volumeProfile(
  high: ArrayLike<number>,
  low: ArrayLike<number>,
  volume: ArrayLike<number>,
  rows: number,
  valueArea = 0.7,
): VolumeProfile {
  requireLoaded();
  return JSON.parse(rawVolumeProfile(f64(high), f64(low), f64(volume), rows, valueArea)) as VolumeProfile;
}

/** Running sum of aggressor-signed trade sizes (`+` buys, `-` sells). */
export function cumulativeVolumeDelta(signedSizes: ArrayLike<number>): Float64Array {
  requireLoaded();
  return rawCumulativeVolumeDelta(f64(signedSizes));
}

/** Validation issues (`{code, field}`) of one primitive given as JSON, from the Rust validator. */
export function validatePrimitiveJson(
  primitive: string,
  json: string,
): { code: string; field: string }[] {
  requireLoaded();
  return JSON.parse(rawValidatePrimitiveJson(primitive, json)) as { code: string; field: string }[];
}

/** The canonical DuckDB DDL for DuckDB-WASM. */
export function canonicalDdl(): string {
  requireLoaded();
  return rawCanonicalDdl();
}
