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

/** Texts of one script that are told for one bar: past them it is not listened to until the next. */
export const MOST_SAID = 100;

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
  if (before === null) return { look: { time: at.ts_open, said: textsOf(newest).slice(0, MOST_SAID) }, hits: [] };
  for (let i = newest; i >= 0; i--) {
    const bar = bars[i];
    if (bar === undefined || bar.ts_open < before.time) break;
    const texts = textsOf(i);
    const said = bar.ts_open === before.time ? before.said : [];
    // A condition has one text a bar, whatever its placeholders make of it.
    const fresh = name === ALERT_CALLS ? texts.filter((t) => !said.includes(t)).slice(0, Math.max(0, MOST_SAID - said.length)) : said.length > 0 ? [] : texts;
    if (fresh.length > 0) {
      const look = i === newest ? { time: at.ts_open, said: [...said, ...fresh] } : { time: at.ts_open, said: [] };
      return { look, hits: fresh.map((text) => ({ bar, at: i, text })) };
    }
  }
  return { look: { time: at.ts_open, said: at.ts_open === before.time ? before.said : [] }, hits: [] };
}

/** Characters of a message, before and after its placeholders are filled in. */
const LONGEST_TEMPLATE = 4_096;
const LONGEST_MESSAGE = 1_000;

/** The text of an alert with its placeholders filled in; the condition's name when it has none. */
export function alertMessage(name: string, hit: AlertHit, run: ScriptRun): string {
  const { bar, at } = hit;
  if (name === ALERT_CALLS) return hit.text.slice(0, LONGEST_MESSAGE);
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
  const text = hit.text.slice(0, LONGEST_TEMPLATE).replace(/\{\{([^{}]{1,200})\}\}/g, (whole, inside: string) => {
    const key = inside.trim();
    if (Object.hasOwn(plain, key)) return plain[key] ?? whole;
    const numbered = /^plot_(\d+)$/.exec(key);
    if (numbered !== null) return valueOf(run.plots[Number(numbered[1])]);
    const named = /^plot\(["'](.*)["']\)$/.exec(key);
    if (named !== null) return valueOf(run.plots.find((p) => p.title === named[1]));
    return whole;
  });
  return text.trim() === '' ? name : text.slice(0, LONGEST_MESSAGE);
}

/** Texts of one script in one notice; the others are counted. */
export const MOST_AT_ONCE = 3;
/** Time between two notices of one script: what rings sooner is told with the next. */
export const QUIET_MS = 5_000;

/** What one script on one chart has to say. Scripts are other people's, and one that rings without an end must not bury the page or the rest of the alerts. */
export class ScriptRings {
  private last = Number.NEGATIVE_INFINITY;
  private waiting: string[] = [];
  private left = 0;

  add(texts: readonly string[]): void {
    const taken = texts.slice(0, MOST_AT_ONCE - this.waiting.length);
    this.waiting.push(...taken);
    this.left += texts.length - taken.length;
  }

  /** What is to be told now, if anything: the texts, and how many more there were. */
  due(now: number): { texts: string[]; left: number } | null {
    if (this.waiting.length === 0 || now - this.last < QUIET_MS) return null;
    const out = { texts: this.waiting, left: this.left };
    this.last = now;
    this.waiting = [];
    this.left = 0;
    return out;
  }

  /** Milliseconds until something is to be told, `null` when nothing waits. */
  wait(now: number): number | null {
    return this.waiting.length === 0 ? null : Math.max(0, QUIET_MS - (now - this.last));
  }
}
