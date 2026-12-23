/**
 * Checks the price alerts against what the page streams or loads. The price against a number or a
 * drawing is looked at with every price; indicators, several conditions together and alerts that wait
 * for a bar to close are looked at bar by bar, on the bars of the alert's own interval.
 */

import type { NormalizedBar } from '@quantterminal/sdk';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { Drawing } from '../drawings/model.ts';
import { indicatorOutputs } from '../indicators/compute.ts';
import { scriptIdOf } from '../scripts/ids.ts';
import type { UserScript } from '../scripts/model.ts';
import { createRunner } from '../scripts/runner.ts';
import type { QuoteSource } from '../shell/quotes.ts';
import { chime } from './chime.ts';
import { closedIndex, lookAtBars, type BarLook } from './onBars.ts';
import { alertText, barsFor, clausesOf, fired, fires, isExpired, needsBars, seenOf, type Levels, type PriceAlert, type Seen } from './priceAlerts.ts';
import { ScriptValues } from './scriptValues.ts';
import { formatFor, notify, type PriceAlerts } from './usePriceAlerts.ts';
import { drawingsOf, drawnLevels, question, timesOf, valuesOf, type ValueSource } from './values.ts';

/** What alerts read beside the price. */
export interface AlertWorld {
  /** Bars of a market in an interval, `null` while there are none in memory. */
  barsOf: (instrument: string, timeframe: string) => readonly NormalizedBar[] | null;
  drawings: readonly Drawing[];
  /** Whether the drawings that were kept have been read. */
  drawingsLoaded: boolean;
  scripts: ReadonlyMap<string, UserScript>;
  /** The indicators can be computed. */
  coreReady: boolean;
}

/** A market that stands still closes its bars too: this often the clock is asked. */
const CLOCK_MS = 5_000;

/** Why an alert cannot be looked at, in words for its line in the list. */
export function hindrance(alert: PriceAlert, world: AlertWorld): string | null {
  if (!alert.active) return null;
  const wanted = drawingsOf(alert);
  if (wanted.length > 0 && world.drawingsLoaded && wanted.some((id) => !world.drawings.some((d) => d.id === id))) return 'Its drawing is not on a chart';
  const timeframe = barsFor(alert);
  return timeframe !== null && world.barsOf(alert.instrument, timeframe) === null ? `Waiting for ${timeframe} bars` : null;
}

/** Bars up to the newest closed one, the same array until another closes. */
class ClosedBars {
  private readonly kept = new Map<string, readonly NormalizedBar[]>();
  private readonly given = new WeakSet<readonly NormalizedBar[]>();

  /** Whether `bars` came from here: scripts keep runs on closed bars apart from those on a forming one. */
  has(bars: readonly NormalizedBar[]): boolean {
    return this.given.has(bars);
  }

  of(key: string, bars: readonly NormalizedBar[], now: number): readonly NormalizedBar[] {
    const closed = this.take(key, bars, now);
    this.given.add(closed);
    return closed;
  }

  private take(key: string, bars: readonly NormalizedBar[], now: number): readonly NormalizedBar[] {
    const count = closedIndex(bars, now) + 1;
    if (count === bars.length) return bars;
    const known = this.kept.get(key);
    const [last, first] = [bars[count - 1], bars[0]];
    const old = known?.at(-1);
    if (known !== undefined && known.length === count && old !== undefined && last !== undefined && known[0]?.ts_open === first?.ts_open && old.ts_open === last.ts_open && old.close === last.close && old.high === last.high && old.low === last.low && old.volume === last.volume) return known;
    const closed = bars.slice(0, count);
    this.kept.set(key, closed);
    return closed;
  }
}

/** Watches the active alerts of `book`; `onFire` shows the notice. */
export function useAlertWatch(book: PriceAlerts, quotes: QuoteSource, world: AlertWorld, onFire: (alert: PriceAlert, text: string) => void): void {
  const { alerts, update } = book;
  const latest = useRef(alerts);
  latest.current = alerts;
  const around = useRef(world);
  around.current = world;
  /** The last look at each market, by alert: an alert watches from the moment it is made. */
  const seen = useRef(new Map<string, { asked: string; look: Seen; levels: Levels }>());
  const seenBars = useRef(new Map<string, { asked: string; look: BarLook }>());
  /** Alerts that fired and whose new state React has not rendered yet. */
  const settling = useRef(new Map<string, PriceAlert>());
  const closed = useRef(new ClosedBars());
  const report = useRef(onFire);
  report.current = onFire;
  useEffect(() => {
    settling.current.clear();
    const kept = new Set(alerts.map((a) => a.id));
    for (const looks of [seen.current, seenBars.current]) for (const id of looks.keys()) if (!kept.has(id)) looks.delete(id);
  }, [alerts]);

  const [ran, setRan] = useState(0);
  const scripts = useRef<ScriptValues | null>(null);
  scripts.current ??= new ScriptValues(createRunner, () => setRan((n) => n + 1));
  useEffect(() => () => scripts.current?.dispose(), []);
  const source = useMemo((): ValueSource => {
    const drawings = new Map(world.drawings.map((d) => [d.id, d]));
    return {
      drawing: (id) => drawings.get(id) ?? null,
      outputs: ({ id, params }, bars) => {
        if (!world.coreReady) return null;
        if (scriptIdOf(id) !== null) return scripts.current?.outputs(id, params, bars, closed.current.has(bars), world.scripts) ?? null;
        const outputs = indicatorOutputs(id, params, bars);
        return typeof outputs === 'string' ? null : outputs;
      },
    };
  }, [world.drawings, world.scripts, world.coreReady]);
  const values = useRef(source);
  values.current = source;

  const ring = useCallback(
    (alert: PriceAlert, price: number) => {
      const next = fired(alert, Date.now(), price);
      settling.current.set(alert.id, next);
      update(alert.id, { firedAt: next.firedAt, firedPrice: next.firedPrice, fires: next.fires, active: next.active, price: next.price });
      const text = alertText(alert, formatFor(alert));
      report.current(alert, text);
      notify('Price alert', text);
      if (alert.sound) chime();
    },
    [update],
  );
  /** The active alerts as they are now, the ones that fired a moment ago included. */
  const watching = () => latest.current.map((a) => settling.current.get(a.id) ?? a).filter((a) => a.active && !isExpired(a, Date.now()));

  const check = useCallback(
    (instrument: string, now: Seen) => {
      for (const alert of watching()) {
        if (alert.instrument !== instrument || needsBars(alert)) continue;
        // A drawing stands at the price it has at the newest bar of its interval.
        const bars = alert.against === null || alert.timeframe === null ? null : around.current.barsOf(instrument, alert.timeframe);
        const levels = alert.against === null ? alert : bars === null ? null : drawnLevels(alert, bars, values.current);
        if (levels === null) continue;
        const asked = question(alert, values.current.drawing);
        const known = seen.current.get(alert.id);
        const before = known?.asked === asked ? known : null;
        seen.current.set(alert.id, { asked, look: now, levels: { price: levels.price, price2: levels.price2 } });
        const watch = { condition: alert.condition, percent: alert.percent, price: levels.price, price2: levels.price2 };
        if (fires(watch, before?.look ?? null, now, before?.levels)) ring(alert, now.price);
      }
    },
    [ring],
  );

  // A new or changed alert looks at its market at once, not at the next tick.
  const active = alerts.filter((a) => a.active);
  const watched = JSON.stringify(active.filter((a) => !needsBars(a)).map((a) => [a.instrument, question(a, source.drawing)]));
  /** Alerts on drawings can only look once the bars under the drawing are there. */
  const waiting = active.filter((a) => a.against !== null && a.timeframe !== null && world.barsOf(a.instrument, a.timeframe) === null).length;
  useEffect(() => {
    const instruments = new Set((JSON.parse(watched) as [string][]).map(([instrument]) => instrument));
    const stops = [...instruments].flatMap((instrument) => {
      const key = quotes.liveKeyOf(instrument);
      const look = () => {
        const bar = key === null ? quotes.barsOf(instrument)?.at(-1) : quotes.tap.latest(key);
        if (bar != null) check(instrument, seenOf(bar, `${instrument} ${bar.timeframe}`));
      };
      look();
      return key === null ? [] : [quotes.tap.subscribe(key, look)];
    });
    return () => {
      for (const stop of stops) stop();
    };
  }, [watched, waiting, quotes, check]);

  // Bar by bar. The page takes the live series in about once a second.
  const [clock, setClock] = useState(0);
  const onClose = active.some((a) => a.atClose);
  useEffect(() => {
    if (!onClose) return undefined;
    const timer = window.setInterval(() => setClock((n) => n + 1), CLOCK_MS);
    return () => window.clearInterval(timer);
  }, [onClose]);
  useEffect(() => {
    for (const alert of watching()) {
      if (!needsBars(alert) || alert.timeframe === null) continue;
      const every = world.barsOf(alert.instrument, alert.timeframe);
      if (every === null || every.length === 0) continue;
      const bars = alert.atClose ? closed.current.of(`${alert.instrument} ${alert.timeframe}`, every, Date.now()) : every;
      const clauses = clausesOf(alert).map((clause) => valuesOf(clause, bars, source));
      const ready = clauses.filter((c) => c !== null);
      if (ready.length < clauses.length) continue;
      const asked = question(alert, source.drawing);
      const known = seenBars.current.get(alert.id);
      const looked = lookAtBars(alert, timesOf(bars), ready, bars.length - 1, known?.asked === asked ? known.look : null);
      if (looked === null) continue;
      seenBars.current.set(alert.id, { asked, look: looked.look });
      const bar = looked.firedAt === null ? undefined : bars[looked.firedAt];
      if (bar !== undefined) ring(alert, bar.close);
    }
    scripts.current?.run();
  }, [alerts, world, source, clock, ran, ring]);
}
