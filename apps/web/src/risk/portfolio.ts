/**
 * The risk cockpit's inputs: holdings edited in the panel (or loaded from the OMS), their daily
 * closes from the loaded series, and the factor series (`SPY`, `QQQ`, `BTC`) mapped to loaded
 * instruments. Everything here is plain data; the numbers come from the Rust risk engine.
 */

import type { Holding, PriceSeries, RiskInput, Scenario } from '@quantterminal/quant-wasm';
import type { NormalizedBar, PortfolioPosition } from '@quantterminal/sdk';

/** The factors of the decomposition, in orthogonalization order. */
export const FACTORS = ['SPY', 'QQQ', 'BTC'] as const;
export type FactorName = (typeof FACTORS)[number];

/** Asset classes a holding can take (bars use the first five; `BOND` enables rate shocks). */
export const ASSET_CLASSES = ['CRYPTO', 'EQUITY', 'FX', 'FUTURES', 'OPTIONS', 'BOND'] as const;

/** A holding as edited in the panel. Optional numbers are `null` when blank. */
export interface HoldingRow {
  id: string;
  /** `symbol@venue` of a loaded instrument. */
  instrument: string;
  quantity: number;
  assetClass: string;
  price: number | null;
  duration: number | null;
  convexity: number | null;
}

/** What the panel needs from the data. */
export interface BarSource {
  instruments: readonly string[];
  /** Daily bars of `instrument` (native or resampled), `null` when it has none or they are still being read. */
  daily(instrument: string): readonly NormalizedBar[] | null;
  /** The newest daily close, known without reading the bars; `null` when `instrument` has no daily bars. */
  last(instrument: string): { close: number; assetClass: string } | null;
  /** Whether the daily bars of `instrument` are being read from the lake. */
  loading(instrument: string): boolean;
}

/** The ticker an instrument tracks: `BTCUSDT@binance` -> BTC, `SPY@arca` -> SPY. */
export function baseTicker(instrument: string): string {
  const symbol = (instrument.split('@')[0] ?? '').toUpperCase();
  const base = symbol.replace(/[-/]?(USDT|USDC|USD|PERP)$/, '');
  return base === '' ? symbol : base;
}

/** The loaded instrument that most plausibly is `factor` (its ticker), or `null`. */
export function guessFactor(factor: string, instruments: readonly string[]): string | null {
  return instruments.find((i) => baseTicker(i) === factor) ?? null;
}

/** The `(ts, close)` series of bars. */
export function closeSeries(name: string, bars: readonly NormalizedBar[]): PriceSeries {
  return { name, ts: bars.map((b) => b.ts_open), close: bars.map((b) => b.close) };
}

/**
 * The name each holding goes by in the report: its symbol, or `symbol@venue` when the same
 * symbol is held at two venues.
 */
export function holdingNames(rows: readonly HoldingRow[]): string[] {
  const counts = new Map<string, number>();
  for (const r of rows) {
    const symbol = r.instrument.split('@')[0] ?? r.instrument;
    counts.set(symbol, (counts.get(symbol) ?? 0) + 1);
  }
  return rows.map((r) => {
    const symbol = r.instrument.split('@')[0] ?? r.instrument;
    return (counts.get(symbol) ?? 0) > 1 ? r.instrument : symbol;
  });
}

/** Why the inputs cannot be assembled. */
export class PortfolioError extends Error {}

/** The risk engine's input from the edited holdings and the factor mapping. */
export function riskInput(rows: readonly HoldingRow[], factors: Partial<Record<FactorName, string | null>>, source: BarSource): RiskInput {
  if (rows.length === 0) throw new PortfolioError('add a holding to compute risk');
  const names = holdingNames(rows);
  const seen = new Set<string>();
  const holdings: Holding[] = [];
  const prices: PriceSeries[] = [];
  rows.forEach((row, i) => {
    const name = names[i] ?? row.instrument;
    if (seen.has(name)) throw new PortfolioError(`${row.instrument} is listed twice`);
    seen.add(name);
    if (!Number.isFinite(row.quantity)) throw new PortfolioError(`${row.instrument}: the quantity must be a number`);
    const bars = source.daily(row.instrument);
    if (bars === null || bars.length === 0) throw new PortfolioError(`${row.instrument} has no daily bars (load daily data, or a timeframe that aggregates into 1d)`);
    holdings.push({
      symbol: name,
      asset_class: row.assetClass,
      quantity: row.quantity,
      ...(row.price === null ? {} : { price: row.price }),
      ...(row.duration === null ? {} : { duration: row.duration }),
      ...(row.convexity === null ? {} : { convexity: row.convexity }),
    });
    prices.push(closeSeries(name, bars));
  });
  const factorSeries: PriceSeries[] = [];
  for (const f of FACTORS) {
    const instrument = factors[f] ?? null;
    if (instrument === null) continue;
    const bars = source.daily(instrument);
    if (bars !== null && bars.length > 0) factorSeries.push(closeSeries(f, bars));
  }
  return { holdings, prices, factors: factorSeries };
}

let nextId = 0;
/** A fresh row id. */
export function rowId(): string {
  nextId += 1;
  return `h${nextId}`;
}

/** The instruments whose bars the report needs: the holdings and the mapped factors. */
export function neededInstruments(rows: readonly HoldingRow[], factors: Partial<Record<FactorName, string | null>>): string[] {
  if (rows.length === 0) return [];
  const mapped = FACTORS.flatMap((f) => factors[f] ?? []);
  return [...new Set([...rows.map((r) => r.instrument), ...mapped])].sort();
}

/** A holding row for `instrument`, its class taken from its bars. */
export function holdingRow(instrument: string, quantity: number, source: BarSource): HoldingRow {
  return {
    id: rowId(),
    instrument,
    quantity,
    assetClass: source.last(instrument)?.assetClass ?? 'EQUITY',
    price: null,
    duration: null,
    convexity: null,
  };
}

/**
 * Holdings sized to `notional` each at their last daily close, one per loaded instrument other
 * than the SPY and QQQ benchmarks (instruments without daily bars are skipped).
 */
export function equalWeight(source: BarSource, factors: Partial<Record<FactorName, string | null>>, notional: number): HoldingRow[] {
  const benchmarks = new Set([factors.SPY, factors.QQQ].filter((v): v is string => v !== null && v !== undefined));
  const rows: HoldingRow[] = [];
  for (const instrument of source.instruments) {
    const last = source.last(instrument);
    if (last === null || last.close === 0 || benchmarks.has(instrument)) continue;
    rows.push(holdingRow(instrument, Number((notional / Math.abs(last.close)).toPrecision(6)), source));
  }
  return rows;
}

/** Result of mapping OMS positions to holdings. */
export interface PositionImport {
  rows: HoldingRow[];
  /** Positions with no loaded instrument to price them. */
  unmatched: string[];
}

/**
 * Holdings from the OMS's open positions: each is matched to a loaded instrument at its venue
 * (or by symbol alone when that venue is not loaded) and marked at the OMS mark price.
 * Flat positions are skipped.
 */
export function holdingsFromPositions(positions: readonly PortfolioPosition[], source: BarSource): PositionImport {
  const rows: HoldingRow[] = [];
  const unmatched: string[] = [];
  for (const p of positions) {
    if (p.net_qty === 0) continue;
    const exact = `${p.symbol}@${p.venue}`;
    const instrument = source.instruments.includes(exact) ? exact : (source.instruments.find((i) => i.split('@')[0] === p.symbol) ?? null);
    if (instrument === null) {
      unmatched.push(exact);
      continue;
    }
    const existing = rows.find((r) => r.instrument === instrument);
    if (existing !== undefined) {
      existing.quantity += p.net_qty;
      continue;
    }
    rows.push({
      id: rowId(),
      instrument,
      quantity: p.net_qty,
      assetClass: p.asset_class,
      price: Number.isFinite(p.mark_price) && p.mark_price !== 0 ? p.mark_price : null,
      duration: null,
      convexity: null,
    });
  }
  // A long and a short of the same size add up to nothing held (but for rounding in the last digit).
  return { rows: rows.filter((r) => Math.abs(r.quantity) > 1e-12), unmatched };
}

/** A custom scenario from percentages (blank = not shocked) and a yield change in bp. */
export function customScenario(
  index: number,
  name: string,
  shocksPct: Partial<Record<FactorName, number | null>>,
  ratesBp: number | null,
): Scenario {
  const shocks: Record<string, number> = {};
  for (const f of FACTORS) {
    const v = shocksPct[f];
    if (v !== null && v !== undefined && Number.isFinite(v)) shocks[f] = v / 100;
  }
  if (Object.keys(shocks).length === 0 && (ratesBp === null || ratesBp === 0)) {
    throw new PortfolioError('give at least one factor shock or a yield change');
  }
  const parts = [
    ...Object.entries(shocks).map(([f, v]) => `${f} ${v > 0 ? '+' : ''}${(v * 100).toFixed(1)}%`),
    ...(ratesBp === null || ratesBp === 0 ? [] : [`yields ${ratesBp > 0 ? '+' : ''}${ratesBp} bp`]),
  ];
  return {
    id: `custom_${index}`,
    name: name.trim() === '' ? `Custom: ${parts.join(', ')}` : name.trim(),
    kind: 'custom',
    shocks,
    rates_bp: ratesBp === null || ratesBp === 0 ? null : ratesBp,
    description: `${parts.join(', ')}; unshocked factors are implied from these through the factor covariance.`,
    source: 'Custom',
  };
}

/** A number typed in a field: `null` for blank, `NaN` for text that is not a number. */
export function parseField(text: string): number | null {
  const t = text.trim().replace(/,/g, '');
  if (t === '') return null;
  return Number(t);
}
