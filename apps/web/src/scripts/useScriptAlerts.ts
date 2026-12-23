/** Rings the alerts of the scripts on the charts, each time one of them has run. */

import type { NormalizedBar } from '@quantterminal/sdk';
import { useEffect, useRef } from 'react';

import { chime } from '../alerts/chime.ts';
import { notify } from '../alerts/usePriceAlerts.ts';
import type { PaneIndicators } from '../indicators/compute.ts';
import type { IndicatorInstance } from '../indicators/instance.ts';
import { ALERT_CALLS, alertMessage, lookAt, type AlertLook } from './alerts.ts';
import type { ScriptPane } from './charted.ts';
import type { ScriptResult } from './runner.ts';

/** What makes an alert another alert: the chart it is on, the series, the inputs and when it rings. */
const question = (pane: ScriptPane, instance: IndicatorInstance, name: string): string => JSON.stringify([pane.id, instance.key, pane.key, instance.id, instance.params, name, instance.alerts?.[name]]);

/** `onRing` shows what the alerts said that rang at once. */
export function useScriptAlerts(panes: readonly (ScriptPane | null)[], indicators: readonly PaneIndicators[], onRing: (texts: readonly string[]) => void): void {
  const seen = useRef(new Map<string, { result: ScriptResult; source: string; look: AlertLook }>());
  const report = useRef(onRing);
  report.current = onRing;
  useEffect(() => {
    const asked = new Set<string>();
    const rung: { title: string; text: string }[] = [];
    panes.forEach((pane, p) => {
      // A replay shows the past.
      if (pane === null || pane.replayed) return;
      for (const instance of pane.instances) {
        for (const [name, moment] of Object.entries(instance.alerts ?? {})) {
          const key = question(pane, instance, name);
          asked.add(key);
          const shown = indicators[p]?.indicators.find((i) => i.key === instance.key);
          const script = shown?.script;
          // While other code or inputs run, the chart still shows the ones before.
          if (shown === undefined || script === undefined || script.result === null || script.pending || script.shift < 0) continue;
          const { result } = script;
          const before = seen.current.get(key);
          if (before?.result === result) continue;
          const bars: readonly NormalizedBar[] = pane.bars.slice(script.shift, script.shift + result.run.bars);
          const { look, hits } = lookAt(name, moment, { run: result.run, bars, now: Date.now() }, before === undefined || before.source !== result.source ? null : before.look);
          seen.current.set(key, { result, source: result.source, look });
          const title = name === ALERT_CALLS ? shown.title.short : name;
          for (const hit of hits) rung.push({ title, text: `${hit.bar.symbol} ${hit.bar.timeframe}: ${alertMessage(name, hit, result.run)}` });
        }
      }
    });
    for (const key of seen.current.keys()) if (!asked.has(key)) seen.current.delete(key);
    if (rung.length === 0) return;
    report.current(rung.map((r) => r.text));
    for (const { title, text } of rung) notify(title, text);
    chime();
  }, [panes, indicators]);
}
