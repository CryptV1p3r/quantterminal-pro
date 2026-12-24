/** Rings the alerts of the scripts on the charts, each time one of them has run. */

import type { NormalizedBar } from '@quantterminal/sdk';
import { useCallback, useEffect, useRef } from 'react';

import { chime } from '../alerts/chime.ts';
import { notify } from '../alerts/usePriceAlerts.ts';
import type { PaneIndicators } from '../indicators/compute.ts';
import type { IndicatorInstance } from '../indicators/instance.ts';
import { ALERT_CALLS, ScriptRings, alertMessage, lookAt, type AlertLook } from './alerts.ts';
import type { ScriptPane } from './charted.ts';
import type { ScriptResult } from './runner.ts';

/** What makes an alert another alert: the chart it is on, the series, the inputs and when it rings. */
const question = (pane: ScriptPane, instance: IndicatorInstance, name: string): string => JSON.stringify([pane.id, instance.key, pane.key, instance.id, instance.params, name, instance.alerts?.[name]]);

/** `onRing` shows what the alerts said that rang at once. */
export function useScriptAlerts(panes: readonly (ScriptPane | null)[], indicators: readonly PaneIndicators[], onRing: (texts: readonly string[]) => void): void {
  const seen = useRef(new Map<string, { result: ScriptResult; source: string; look: AlertLook }>());
  const rings = useRef(new Map<string, { title: string; rings: ScriptRings }>());
  const timer = useRef<number | undefined>(undefined);
  const report = useRef(onRing);
  report.current = onRing;

  /** Tells what is due, and comes back for what has to wait. */
  const tell = useCallback(() => {
    window.clearTimeout(timer.current);
    const now = Date.now();
    const told: string[] = [];
    let soonest: number | null = null;
    for (const { title, rings: one } of rings.current.values()) {
      const due = one.due(now);
      if (due !== null) {
        const texts = due.left === 0 ? due.texts : [...due.texts, `${title}: ${due.left} more`];
        told.push(...texts);
        notify(title, texts.join('\n'));
      }
      const wait = one.wait(now);
      if (wait !== null) soonest = Math.min(soonest ?? wait, wait);
    }
    if (soonest !== null) timer.current = window.setTimeout(tell, soonest);
    if (told.length === 0) return;
    report.current(told);
    chime();
  }, []);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  useEffect(() => {
    const asked = new Set<string>();
    const scripts = new Set<string>();
    panes.forEach((pane, p) => {
      // A replay shows the past.
      if (pane === null || pane.replayed) return;
      for (const instance of pane.instances) {
        const alerts = Object.entries(instance.alerts ?? {});
        for (const [name, moment] of alerts) {
          const key = question(pane, instance, name);
          asked.add(key);
          const script = `${pane.id} ${instance.key}`;
          scripts.add(script);
          const shown = indicators[p]?.indicators.find((i) => i.key === instance.key);
          const ran = shown?.script;
          // While other code or inputs run, the chart still shows the ones before.
          if (shown === undefined || ran === undefined || ran.result === null || ran.pending || ran.shift < 0) continue;
          const { result } = ran;
          const before = seen.current.get(key);
          if (before?.result === result) continue;
          const bars: readonly NormalizedBar[] = pane.bars.slice(ran.shift, ran.shift + result.run.bars);
          const { look, hits } = lookAt(name, moment, { run: result.run, bars, now: Date.now() }, before === undefined || before.source !== result.source ? null : before.look);
          seen.current.set(key, { result, source: result.source, look });
          if (hits.length === 0) continue;
          // One notice for all a script says at once: under the name of its condition when it has only that one.
          const title = name === ALERT_CALLS || alerts.length > 1 ? shown.title.short : name;
          const one = rings.current.get(script)?.rings ?? new ScriptRings();
          one.add(hits.map((hit) => `${hit.bar.symbol} ${hit.bar.timeframe}: ${alertMessage(name, hit, result.run)}`));
          rings.current.set(script, { title, rings: one });
        }
      }
    });
    for (const key of seen.current.keys()) if (!asked.has(key)) seen.current.delete(key);
    for (const key of rings.current.keys()) if (!scripts.has(key)) rings.current.delete(key);
    tell();
  }, [panes, indicators, tell]);
}
