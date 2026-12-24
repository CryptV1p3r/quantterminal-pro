/**
 * Alerts of the scripts on the charts: which of a run's conditions are new, and what they say. A
 * condition counts once per bar, either when that bar has closed or as soon as it holds, and only
 * on bars newer than the last look: what a script finds in the past never rings.
 */

import type { ScriptRun } from '@quantterminal/quant-wasm';
import type { NormalizedBar } from '@quantterminal/sdk';

import type { AlertMoment } from '../indicators/instance.ts';
import { barEnd } from '../workspace/barSpan.ts';

/** Stands for every `alert()` call of a script, next to the titles of its conditions. */
export const ALERT_CALLS = '$alert()';

/** Whether a script calls `alert()`, comments and texts left out. */
export const callsAlert = (source: string): boolean => /(?:^|[^\w.])alert\s*\(/m.test(source.replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\/\/[^\n]*/g, ' '));

/** What an alert was told about so far: the newest bar it has decided on, and the last text of `alert()` on it. */
export interface AlertLook {
  /** Open time of that bar. */
  time: number;
  /** Texts already sent for it: a script may send more than one a bar. */
  said: readonly string[];
}

export interface AlertHit {
  bar: NormalizedBar;
  /** Place of the bar in the run. */
  at: number;
  text: string;
}

export interface AlertRound {
  run: ScriptRun;
  /** The bars it ran on, oldest first. */
  bars: readonly NormalizedBar[];
  /** The clock, which says whether the newest bar has closed. */
  now: number;
}

/** The newest bar an alert may decide on: the one still trading only when it is not to wait for the close. */
function newestFor({ bars, now }: Pick<AlertRound, 'bars' | 'now'>, moment: AlertMoment): number {
  const last = bars.length - 1;
  const bar = bars[last];
  if (bar === undefined || moment === 'now') return last;
  return now >= barEnd(bar.ts_open, bar.timeframe) ? last : last - 1;
}

/**
 * Looks at one alert of a run. `before` is what the last look left, `null` for the first, which
 * never rings. Of several bars that came at once only the newest hit does.
 */
export function lookAt(name: string, moment: AlertMoment, round: AlertRound, before: AlertLook | null): { look: AlertLook; hits: AlertHit[] } {
  const { run, bars } = round;
  const newest = newestFor(round, moment);
  const at = bars[newest];
  if (at === undefined) return { look: before ?? { time: 0, said: [] }, hits: [] };
  const textsOf = (i: number): string[] =>
    name === ALERT_CALLS
      ? run.messages.filter((m) => m.level === 'alert' && m.bar === i).map((m) => m.text)
      : run.alerts.filter((a) => a.title === name && a.bars.includes(i)).map((a) => a.message);
  if (before === null) return { look: { time: at.ts_open, said: textsOf(newest) }, hits: [] };
  for (let i = newest; i >= 0; i--) {
    const bar = bars[i];
    if (bar === undefined || bar.ts_open < before.time) break;
    const texts = textsOf(i);
    const said = bar.ts_open === before.time ? before.said : [];
    // A condition has one text a bar, whatever its placeholders make of it.
    const fresh = name === ALERT_CALLS ? texts.filter((t) => !said.includes(t)) : said.length > 0 ? [] : texts;
    if (fresh.length > 0) {
      const look = i === newest ? { time: at.ts_open, said: [...said, ...fresh] } : { time: at.ts_open, said: [] };
      return { look, hits: fresh.map((text) => ({ bar, at: i, text })) };
    }
  }
  return { look: { time: at.ts_open, said: at.ts_open === before.time ? before.said : [] }, hits: [] };
}

/** The text of an alert with its placeholders filled in; the condition's name when it has none. */
export function alertMessage(name: string, hit: AlertHit, run: ScriptRun): string {
  const { bar, at } = hit;
  if (name === ALERT_CALLS) return hit.text;
  const iso = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');
  const plain: Record<string, string> = {
    open: String(bar.open),
    high: String(bar.high),
    low: String(bar.low),
    close: String(bar.close),
    volume: String(bar.volume),
    time: iso(bar.ts_open),
    timenow: iso(Date.now()),
    ticker: bar.symbol,
    exchange: bar.venue.toUpperCase(),
    interval: bar.timeframe,
  };
  const valueOf = (plot: ScriptRun['plots'][number] | undefined): string => {
    const value = plot?.numbers[0]?.[at];
    return value === undefined || Number.isNaN(value) ? 'na' : String(Number(value.toPrecision(12)));
  };
  const text = hit.text.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (whole, key: string) => {
    if (key in plain) return plain[key] ?? whole;
    const numbered = /^plot_(\d+)$/.exec(key);
    if (numbered !== null) return valueOf(run.plots[Number(numbered[1])]);
    const named = /^plot\(["'](.*)["']\)$/.exec(key);
    if (named !== null) return valueOf(run.plots.find((p) => p.title === named[1]));
    return whole;
  });
  return text.trim() === '' ? name : text;
}
