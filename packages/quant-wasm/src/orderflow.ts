/**
 * Order flow, session analytics and the natural-language screener compiler of the Rust core,
 * typed for TypeScript. Shared by the WebAssembly build (`@quantterminal/quant-wasm`) and the
 * Node addon (`@quantterminal/quant-node`): both pass their raw exports to {@link orderflowApi}
 * and return the same JSON.
 *
 * Times are epoch milliseconds (fractions keep sub-millisecond order). Rust serializes `NaN`
 * as `null`, hence the `number | null` fields.
 */

/** Trades as columns; `side` is `+1` when the buyer was the aggressor, `-1` for the seller. */
export interface TradeArrays {
  tsMs: ArrayLike<number>;
  price: ArrayLike<number>;
  size: ArrayLike<number>;
  side: ArrayLike<number>;
}

/** Order book level updates as columns: `side` `+1` bid, `-1` ask; `size` 0 removes a level;
 * `snapshot` 1 marks rows of a full snapshot (rows sharing a time replace the book). */
export interface BookArrays {
  tsMs: ArrayLike<number>;
  side: ArrayLike<number>;
  price: ArrayLike<number>;
  size: ArrayLike<number>;
  snapshot: ArrayLike<number>;
}

export interface FootprintConfig {
  timeframe_ms: number;
  row_ticks: number;
  imbalance: 'diagonal' | 'horizontal';
  imbalance_ratio: number;
  min_imbalance_volume: number;
  stacked_rows: number;
  value_area: number;
}

/** Volume per price row split by aggressor: `bid` sold into the bid, `ask` bought from the ask. */
export interface PriceProfile {
  prices: number[];
  bid: number[];
  ask: number[];
  poc: number | null;
  value_area_low: number | null;
  value_area_high: number | null;
}

export interface FootprintBar extends PriceProfile {
  ts_open_ms: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  buy_volume: number;
  sell_volume: number;
  delta: number;
  delta_min: number;
  delta_max: number;
  trades: number;
  buy_imbalance: boolean[];
  sell_imbalance: boolean[];
}

export interface ImbalanceZone {
  side: 'buy' | 'sell';
  bar: number;
  ts_open_ms: number;
  low: number;
  high: number;
  rows: number;
  mitigated_bar: number | null;
  mitigated_ts_ms: number | null;
}

export interface Footprint {
  tick_size: number;
  row_size: number;
  bars: FootprintBar[];
  zones: ImbalanceZone[];
}

/** Cumulative volume delta candles. */
export interface DeltaBars {
  ts_open_ms: number[];
  open: number[];
  high: number[];
  low: number[];
  close: number[];
}

export interface BookLevel {
  price: number;
  size: number;
}

export interface BookSnapshot {
  ts_ms: number;
  bids: BookLevel[];
  asks: BookLevel[];
  bid_levels: number;
  ask_levels: number;
}

export interface DomConfig {
  iceberg_ratio: number;
  min_refills: number;
  min_iceberg_volume: number;
  absorption_window_ms: number;
  /** `null`: 20 × the median trade size. */
  absorption_volume: number | null;
}

export interface Iceberg {
  side: 'bid' | 'ask';
  price: number;
  start_ts_ms: number;
  detected_ts_ms: number;
  end_ts_ms: number | null;
  traded: number;
  max_displayed: number;
  refills: number;
}

export interface Absorption {
  side: 'bid' | 'ask';
  price: number;
  ts_ms: number;
  volume: number;
  broken_ts_ms: number | null;
}

export interface SessionWindow {
  start_ms: number;
  end_ms: number;
}

export interface SessionConfig {
  ib_minutes: number;
  bands: number[];
  profile_rows: number;
  value_area: number;
}

export interface SessionSummary extends SessionWindow {
  first_bar: number | null;
  last_bar: number | null;
  high: number | null;
  low: number | null;
  close: number | null;
  volume: number;
  vwap: number | null;
  stdev: number | null;
  ib_high: number | null;
  ib_low: number | null;
  ib_complete: boolean;
  poc: number | null;
  value_area_high: number | null;
  value_area_low: number | null;
  profile: {
    bottom: number | null;
    top: number | null;
    row_volumes: number[];
    poc_row: number;
    value_area_low_row: number;
    value_area_high_row: number;
  };
}

export type SessionEventKind =
  | 'session_open'
  | 'session_close'
  | 'vwap_cross_up'
  | 'vwap_cross_down'
  | 'upper_band_cross_up'
  | 'lower_band_cross_down'
  | 'ib_complete'
  | 'ib_break_up'
  | 'ib_break_down';

export interface SessionEvent {
  bar: number;
  ts_ms: number;
  session: number;
  kind: SessionEventKind;
  band: number | null;
  price: number;
}

export interface SessionAnalytics {
  /** Session index per bar, `-1` outside every session. */
  session: number[];
  vwap: (number | null)[];
  bands: { multiplier: number; upper: (number | null)[]; lower: (number | null)[] }[];
  ib_high: (number | null)[];
  ib_low: (number | null)[];
  sessions: SessionSummary[];
  events: SessionEvent[];
}

export interface OrderflowDefaults {
  footprint: FootprintConfig;
  dom: DomConfig;
  session: SessionConfig;
}

export type ScreenerUnit = 'price' | 'percent' | 'fraction' | 'quantity' | 'money' | 'multiple' | 'index';

export type ScreenerParam =
  | { kind: 'text'; name: string; value: string }
  | { kind: 'integer'; name: string; value: number }
  | { kind: 'session_start'; session: string }
  | { kind: 'session_end'; session: string }
  | { kind: 'previous_close'; session: string };

export interface ScreenerSessionRef {
  id: string;
  time_zone: string;
  start: string;
  end: string;
  previous_close: string;
  weekdays: number[];
  anchor_sql: string;
  anchor_params: ScreenerParam[];
}

export interface ScreenerColumn {
  name: string;
  label: string;
  unit: ScreenerUnit;
}

export interface ScreenerUniverse {
  asset_classes: string[];
  venues: string[];
  dex: boolean;
  us: boolean;
  perpetual: boolean;
  market_cap: [number, number | null] | null;
}

/** A compiled screener query: parameterized DuckDB SQL plus what the host must resolve. */
export interface ScreenerPlan {
  query: string;
  timeframe: string;
  universe: ScreenerUniverse;
  explain: string[];
  sql: string;
  params: ScreenerParam[];
  columns: ScreenerColumn[];
  tables: string[];
  sessions: ScreenerSessionRef[];
  sort_column: string;
  descending: boolean;
  limit: number | null;
  lookback_bars: number | null;
}

export interface ScreenerOptions {
  timeframe?: string;
  intraday_timeframe?: string;
  dex_venues?: string[];
  us_venues?: string[];
}

/** A query the compiler rejected, with the character span to highlight. */
export class ScreenerCompileError extends Error {
  readonly start: number;
  readonly end: number;

  constructor(message: string, start: number, end: number) {
    super(message);
    this.name = 'ScreenerCompileError';
    this.start = start;
    this.end = end;
  }
}

const SPAN = /^(.*) \(at (\d+)\.\.(\d+)\)$/s;

/** Splits the core's `"message (at a..b)"` error text. */
export function screenerError(error: unknown): ScreenerCompileError | Error {
  const text = error instanceof Error ? error.message : String(error);
  const match = SPAN.exec(text);
  if (match === null) return error instanceof Error ? error : new Error(text);
  return new ScreenerCompileError(match[1] ?? text, Number(match[2]), Number(match[3]));
}

/** The raw exports both builds provide. */
export interface RawOrderflowCore {
  classifyTrades(price: Float64Array, bid: Float64Array, ask: Float64Array): string;
  prevailingQuotes(
    bookTs: Float64Array,
    bookSide: Float64Array,
    bookPrice: Float64Array,
    bookSize: Float64Array,
    bookSnapshot: Float64Array,
    tickSize: number,
    tradeTs: Float64Array,
  ): string;
  bookSnapshots(
    bookTs: Float64Array,
    bookSide: Float64Array,
    bookPrice: Float64Array,
    bookSize: Float64Array,
    bookSnapshot: Float64Array,
    tickSize: number,
    atMs: Float64Array,
    depth: number,
  ): string;
  footprint(
    ts: Float64Array,
    price: Float64Array,
    size: Float64Array,
    side: Float64Array,
    tickSize: number,
    config: string,
  ): string;
  tradeProfile(
    ts: Float64Array,
    price: Float64Array,
    size: Float64Array,
    side: Float64Array,
    tickSize: number,
    rowTicks: number,
    valueArea: number,
  ): string;
  deltaBars(
    ts: Float64Array,
    price: Float64Array,
    size: Float64Array,
    side: Float64Array,
    timeframeMs: number,
    resetMs: Float64Array,
  ): string;
  icebergs(
    bookTs: Float64Array,
    bookSide: Float64Array,
    bookPrice: Float64Array,
    bookSize: Float64Array,
    bookSnapshot: Float64Array,
    ts: Float64Array,
    price: Float64Array,
    size: Float64Array,
    side: Float64Array,
    tickSize: number,
    config: string,
  ): string;
  absorption(
    ts: Float64Array,
    price: Float64Array,
    size: Float64Array,
    side: Float64Array,
    tickSize: number,
    config: string,
  ): string;
  orderflowDefaults(): string;
  sessionAnalytics(
    tsOpenMs: Float64Array,
    high: Float64Array,
    low: Float64Array,
    close: Float64Array,
    volume: Float64Array,
    windows: string,
    config: string,
  ): string;
  screenerCompile(query: string, options: string): string;
}

function f64(values: ArrayLike<number>): Float64Array {
  return values instanceof Float64Array ? values : Float64Array.from(values);
}

function tape(t: TradeArrays): [Float64Array, Float64Array, Float64Array, Float64Array] {
  return [f64(t.tsMs), f64(t.price), f64(t.size), f64(t.side)];
}

function book(b: BookArrays): [Float64Array, Float64Array, Float64Array, Float64Array, Float64Array] {
  return [f64(b.tsMs), f64(b.side), f64(b.price), f64(b.size), f64(b.snapshot)];
}

function json(settings: object | undefined): string {
  return settings === undefined ? '' : JSON.stringify(settings);
}

/** Session bar columns. */
export interface SessionBarArrays {
  tsOpenMs: ArrayLike<number>;
  high: ArrayLike<number>;
  low: ArrayLike<number>;
  close: ArrayLike<number>;
  volume: ArrayLike<number>;
}

/** The typed order flow, session and screener API over a build's raw exports. */
export function orderflowApi(core: () => RawOrderflowCore) {
  return {
    /** Signs trades: Lee-Ready quote rule against `bid`/`ask`, tick test otherwise. */
    classifyTrades(
      price: ArrayLike<number>,
      quotes?: { bid: ArrayLike<number>; ask: ArrayLike<number> },
    ): { side: number[]; rule: ('quote' | 'tick' | 'none')[] } {
      const empty = new Float64Array(0);
      return JSON.parse(
        core().classifyTrades(f64(price), quotes ? f64(quotes.bid) : empty, quotes ? f64(quotes.ask) : empty),
      ) as { side: number[]; rule: ('quote' | 'tick' | 'none')[] };
    },

    /** Best bid and ask prevailing just before each trade time (`null` when a side is empty). */
    prevailingQuotes(
      updates: BookArrays,
      tickSize: number,
      tradeTsMs: ArrayLike<number>,
    ): { bid: (number | null)[]; ask: (number | null)[] } {
      return JSON.parse(core().prevailingQuotes(...book(updates), tickSize, f64(tradeTsMs))) as {
        bid: (number | null)[];
        ask: (number | null)[];
      };
    },

    /** The best `depth` levels at each time in `atMs` (non-decreasing), replayed in one pass. */
    bookSnapshots(updates: BookArrays, tickSize: number, atMs: ArrayLike<number>, depth: number): BookSnapshot[] {
      return JSON.parse(core().bookSnapshots(...book(updates), tickSize, f64(atMs), depth)) as BookSnapshot[];
    },

    /** Footprint bars with imbalances and stacked imbalance zones. */
    footprint(trades: TradeArrays, tickSize: number, config?: Partial<FootprintConfig>): Footprint {
      return JSON.parse(core().footprint(...tape(trades), tickSize, json(config))) as Footprint;
    },

    /** Volume profile of trades on the tick grid with the bid/ask split. */
    tradeProfile(trades: TradeArrays, tickSize: number, rowTicks = 1, valueArea = 0.7): PriceProfile {
      return JSON.parse(core().tradeProfile(...tape(trades), tickSize, rowTicks, valueArea)) as PriceProfile;
    },

    /** CVD candles; the running total restarts at each time in `resetMs`. */
    deltaBars(trades: TradeArrays, timeframeMs: number, resetMs: ArrayLike<number> = []): DeltaBars {
      return JSON.parse(core().deltaBars(...tape(trades), timeframeMs, f64(resetMs))) as DeltaBars;
    },

    /** Iceberg orders: levels that traded far more than they displayed, refilling as hit. */
    icebergs(updates: BookArrays, trades: TradeArrays, tickSize: number, config?: Partial<DomConfig>): Iceberg[] {
      return JSON.parse(core().icebergs(...book(updates), ...tape(trades), tickSize, json(config))) as Iceberg[];
    },

    /** Absorption: heavy aggressive volume at one price that did not give way. */
    absorption(trades: TradeArrays, tickSize: number, config?: Partial<DomConfig>): Absorption[] {
      return JSON.parse(core().absorption(...tape(trades), tickSize, json(config))) as Absorption[];
    },

    orderflowDefaults(): OrderflowDefaults {
      return JSON.parse(core().orderflowDefaults()) as OrderflowDefaults;
    },

    /** Session VWAP with σ bands, initial balance, session profiles and session events. */
    sessionAnalytics(
      bars: SessionBarArrays,
      windows: readonly SessionWindow[],
      config?: Partial<SessionConfig>,
    ): SessionAnalytics {
      return JSON.parse(
        core().sessionAnalytics(
          f64(bars.tsOpenMs),
          f64(bars.high),
          f64(bars.low),
          f64(bars.close),
          f64(bars.volume),
          JSON.stringify(windows),
          json(config),
        ),
      ) as SessionAnalytics;
    },

    /** Compiles an English query; throws {@link ScreenerCompileError} with the span to mark. */
    screenerCompile(query: string, options?: ScreenerOptions): ScreenerPlan {
      try {
        return JSON.parse(core().screenerCompile(query, json(options))) as ScreenerPlan;
      } catch (error) {
        throw screenerError(error);
      }
    },
  };
}
