/**
 * The user's own indicators: scripts in the Pine language, kept with the workspace. A chart holds
 * one like any indicator, under the id `script_<id>` with the inputs the user changed.
 */

import { scriptCheck, type ScriptInfo, type ScriptInput, type ScriptValue } from '@quantterminal/quant-wasm';

import bands from '../../../../schemas/scripts/bands.pine?raw';
import divergence from '../../../../schemas/scripts/divergence.pine?raw';
import ribbon from '../../../../schemas/scripts/ribbon.pine?raw';
import sessions from '../../../../schemas/scripts/sessions.pine?raw';
import volume from '../../../../schemas/scripts/volume.pine?raw';
import type { ParamValue } from '../indicators/instance.ts';

export interface UserScript {
  id: string;
  /** What the script calls itself, or what it did when that could last be read. */
  name: string;
  /** The code on the charts: what was saved last. */
  source: string;
  savedAt: number;
}

/** Longest script that is kept: about ten times the longest ones people share. */
export const MAX_SOURCE = 1_000_000;
export const UNTITLED = 'Untitled script';

/** What a new script starts with: something to see on the chart, and the parts most scripts have. */
export const STARTER = `//@version=6
indicator("My indicator", overlay = true)

length = input.int(20, "Length", minval = 1)

average = ta.ema(close, length)
rising = average > average[1]

plot(average, "Average", rising ? color.teal : color.red, 2)
`;

export interface Sample {
  id: string;
  name: string;
  /** What it shows, in a few words. */
  about: string;
  source: string;
}
export const SAMPLES: readonly Sample[] = [
  { id: 'bands', name: 'Volatility bands', about: 'An average with bands around it, filled, and marks where the price leaves them', source: bands },
  { id: 'ribbon', name: 'Trend ribbon', about: 'Eight averages, and candles in the color of the trend', source: ribbon },
  { id: 'divergence', name: 'RSI with divergences', about: 'An oscillator in its own pane with lines between its turns', source: divergence },
  { id: 'sessions', name: 'Session boxes', about: 'London, New York and Tokyo as boxes, and a table', source: sessions },
  { id: 'volume', name: 'Volume spikes', about: 'Volume against its average, with an alert', source: volume },
];

const checked = new Map<string, ScriptInfo>();
/** What a script declares and what is wrong with it, remembered for the last few texts. */
export function checkScript(source: string): ScriptInfo {
  let info = checked.get(source);
  if (info === undefined) {
    info = scriptCheck(source);
    checked.set(source, info);
    if (checked.size > 24) checked.delete(checked.keys().next().value as string);
  }
  return info;
}

/** The name of a script's code; `otherwise` while it cannot be read. */
export function nameOf(source: string, otherwise = UNTITLED): string {
  const { title } = checkScript(source);
  return title.trim().slice(0, 80) || otherwise;
}

/** `source` under a name of its own: `My indicator 2` while there is a `My indicator`. The name is the title in the code, so that is what changes. */
export function namedApart(source: string, scripts: readonly Pick<UserScript, 'name'>[]): string {
  const { title } = checkScript(source);
  const taken = new Set(scripts.map((s) => s.name.toLowerCase()));
  if (title.trim() === '' || !taken.has(nameOf(source).toLowerCase())) return source;
  const stem = title.trim().replace(/ \d+$/, '');
  let n = 2;
  while (taken.has(`${stem} ${n}`.toLowerCase())) n++;
  const at = [`"${title}"`, `'${title}'`].map((text) => source.indexOf(text)).filter((i) => i >= 0);
  const from = Math.min(...at) + 1;
  return at.length === 0 ? source : `${source.slice(0, from)}${stem} ${n}${source.slice(from + title.length)}`;
}

/** The value an input starts from. */
export const inputDefault = (input: ScriptInput): ScriptValue => input.default;

/** `value` as an input accepts it, or `null` when it does not. */
export function readInput(input: ScriptInput, value: unknown): ParamValue | null {
  if (input.options !== undefined && input.options.length > 0) {
    const same = input.options.find((o) => o.value === value) ?? input.options.find((o) => String(o.value) === String(value));
    return same === undefined || same.value === null ? null : same.value;
  }
  switch (input.kind) {
    case 'bool':
      return typeof value === 'boolean' ? value : null;
    case 'int':
    case 'float':
    case 'price':
    case 'time': {
      const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN;
      if (!Number.isFinite(n)) return null;
      const held = Math.min(input.max ?? Number.POSITIVE_INFINITY, Math.max(input.min ?? Number.NEGATIVE_INFINITY, n));
      return input.kind === 'int' || input.kind === 'time' ? Math.round(held) : held;
    }
    default:
      return typeof value === 'string' && value.length <= 4096 ? value : null;
  }
}

/** Every input with the user's value or the script's own. */
export function inputValues(info: Pick<ScriptInfo, 'inputs'>, params: Record<string, ParamValue>): Record<string, ScriptValue> {
  return Object.fromEntries(info.inputs.map((input) => [input.id, (input.id in params ? readInput(input, params[input.id]) : null) ?? input.default]));
}

/** The inputs worth storing: those that differ from the script's own values. */
export function changedInputs(info: Pick<ScriptInfo, 'inputs'>, values: Record<string, ScriptValue>): Record<string, ParamValue> {
  return Object.fromEntries(
    info.inputs.flatMap((input) => {
      const raw = values[input.id];
      const value = raw === undefined || raw === null ? null : readInput(input, raw);
      return value === null || value === input.default ? [] : [[input.id, value] as const];
    }),
  );
}
