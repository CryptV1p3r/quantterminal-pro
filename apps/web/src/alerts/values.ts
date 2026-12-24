/** Turns what an alert compares, the price, lines of indicators, lines of drawings and numbers, into values by bar. */

import type { IndicatorSeries } from '@quantterminal/quant-wasm';
import type { NormalizedBar } from '@quantterminal/sdk';

import { drawnKey, levelAt, type LevelWorld } from '../drawings/levels.ts';
import { TimeIndex, type Drawing } from '../drawings/model.ts';
import { spanOf } from '../workspace/barSpan.ts';
import type { AtBar, ClauseValues } from './onBars.ts';
import { clausesOf, isChannel, type Clause, type DrawingRef, type IndicatorRef, type Levels, type PriceAlert } from './priceAlerts.ts';

/** Where the values come from. */
export interface ValueSource {
  drawing: (id: string) => Drawing | null;
  /** Every output of an indicator over `bars`; `null` while there is none, or none yet. */
  outputs: (ref: IndicatorRef, bars: readonly NormalizedBar[]) => readonly IndicatorSeries[] | null;
}

interface Placed {
  barTimes: readonly number[];
  index: TimeIndex;
}
const placed = new WeakMap<readonly NormalizedBar[], Placed>();
/** The bars as drawings see them, worked out once per array. */
function worldOf(bars: readonly NormalizedBar[], log: boolean): LevelWorld {
  let known = placed.get(bars);
  if (known === undefined) {
    const barTimes = bars.map((b) => b.ts_open);
    known = { barTimes, index: new TimeIndex(barTimes, spanOf(bars[0]?.timeframe ?? '')) };
    placed.set(bars, known);
  }
  return { bars, log, ...known };
}
export const timesOf = (bars: readonly NormalizedBar[]): readonly number[] => worldOf(bars, false).barTimes;

/** An output as the chart shows it: what is drawn ahead belongs to the later bar, what is drawn back is only known now. */
function shown({ values, offset }: IndicatorSeries): AtBar {
  const ahead = Math.max(0, offset);
  return (i) => values[i - ahead] ?? Number.NaN;
}

function lineOf(ref: DrawingRef, line: string, bars: readonly NormalizedBar[], source: ValueSource): AtBar | null {
  const drawing = source.drawing(ref.drawing);
  if (drawing === null) return null;
  const world = worldOf(bars, ref.log);
  return (i) => levelAt(drawing, line, world.barTimes[i] ?? Number.NaN, world) ?? Number.NaN;
}

function indicatorOf(ref: IndicatorRef, bars: readonly NormalizedBar[], source: ValueSource): AtBar | null {
  const output = source.outputs(ref, bars)?.find((o) => o.name === ref.output);
  return output === undefined ? null : shown(output);
}

/** What `clause` compares at every bar of `bars`, or `null` while something of it is missing. */
export function valuesOf(clause: Clause, bars: readonly NormalizedBar[], source: ValueSource): ClauseValues | null {
  const { against } = clause;
  const a: AtBar | null = clause.source === null ? (i) => bars[i]?.close ?? Number.NaN : indicatorOf(clause.source, bars, source);
  const b: AtBar | null = against === null ? () => clause.price : against.kind === 'drawing' ? lineOf(against, against.line, bars, source) : indicatorOf(against, bars, source);
  if (a === null || b === null) return null;
  if (!isChannel(clause.condition)) return { a, b, b2: null };
  const b2 = against === null ? () => clause.price2 ?? Number.NaN : against.kind === 'drawing' && against.line2 !== null ? lineOf(against, against.line2, bars, source) : null;
  return b2 === null ? null : { a, b, b2 };
}

/** The prices a clause that follows a drawing stands for at the newest bar, or `null` when the drawing has none there. */
export function drawnLevels(clause: Pick<Clause, 'condition' | 'against'>, bars: readonly NormalizedBar[], source: ValueSource): Levels | null {
  const { against } = clause;
  if (against?.kind !== 'drawing') return null;
  const last = bars.length - 1;
  const price = lineOf(against, against.line, bars, source)?.(last) ?? Number.NaN;
  if (last < 0 || Number.isNaN(price)) return null;
  if (!isChannel(clause.condition)) return { price, price2: null };
  const price2 = against.line2 === null ? Number.NaN : (lineOf(against, against.line2, bars, source)?.(last) ?? Number.NaN);
  return Number.isNaN(price2) ? null : { price, price2 };
}

/** Where the drawings an alert follows are now, for the chart's price scale. */
export const drawnLines = (alert: PriceAlert, bars: readonly NormalizedBar[], source: ValueSource): { id: string; price: number }[] =>
  clausesOf(alert).flatMap((clause, i) => {
    const levels = drawnLevels(clause, bars, source);
    if (levels === null) return [];
    return [levels.price, levels.price2].flatMap((price, k) => (price === null ? [] : [{ id: `${alert.id}/d${i}${k === 0 ? '' : '/2'}`, price }]));
  });

/** The drawings an alert follows. */
export const drawingsOf = (alert: PriceAlert): string[] => clausesOf(alert).flatMap((c) => (c.against?.kind === 'drawing' ? [c.against.drawing] : []));

/** What an alert asks now; when it changes, what was seen before no longer counts. */
export function question(alert: PriceAlert, drawing: ValueSource['drawing']): string {
  const { instrument, timeframe, atClose, active } = alert;
  const drawn = drawingsOf(alert).map((id) => {
    const d = drawing(id);
    return d === null ? null : drawnKey(d);
  });
  return JSON.stringify([instrument, timeframe, atClose, active, clausesOf(alert).map(({ source, condition, against, price, price2, percent }) => [source, condition, against, price, price2, percent]), drawn]);
}
