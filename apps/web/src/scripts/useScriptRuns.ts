/** Keeps the scripts on the charts run, and gives every pane its indicators with the scripts among them. */

import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';

import type { PaneIndicators } from '../indicators/compute.ts';
import { ScriptCharts, scriptWants, withScripts, type ScriptPane } from './charted.ts';
import { scriptIdOf } from './ids.ts';
import { createRunner, type ScriptRunner } from './runner.ts';
import type { ScriptBook } from './useScripts.ts';

const NEVER = () => () => undefined;
const NOTHING = () => 0;

/** `panes[i]` is `null` while pane `i` has no bars; `base` holds the built-in indicators. */
export function useScriptRuns(panes: readonly (ScriptPane | null)[], base: readonly PaneIndicators[], book: ScriptBook, coreReady: boolean): readonly PaneIndicators[] {
  const runner = useRef<ScriptRunner | null>(null);
  const charts = useRef<ScriptCharts | null>(null);
  charts.current ??= new ScriptCharts();
  // Without a script on a chart there is no worker and nothing to work out.
  const used = coreReady && panes.some((p) => p !== null && p.instances.some((i) => scriptIdOf(i.id) !== null));
  if (used) runner.current ??= createRunner();
  const active = runner.current;
  useEffect(
    () => () => {
      runner.current?.dispose();
      runner.current = null;
    },
    [],
  );

  const wants = useMemo(() => (used ? scriptWants(panes.filter((p) => p !== null), book.byId) : []), [used, panes, book.byId]);
  useEffect(() => active?.want(wants), [active, wants]);
  const version = useSyncExternalStore(active?.subscribe ?? NEVER, active?.version ?? NOTHING);

  return useMemo(() => {
    const [found, now] = [charts.current, active];
    if (!used || found === null || now === null) return base;
    found.retain(new Set(panes.flatMap((p) => p?.instances.map((i) => `${p.id}/${i.key}`) ?? [])));
    return panes.map((pane, i) => {
      const own = base[i] ?? { indicators: [], errors: [] };
      return pane === null ? own : withScripts(pane.instances, own, found.pane(pane, book.byId, now, book.loaded));
    });
    // `version` stands for the results the runner holds.
  }, [used, active, panes, base, book.byId, book.loaded, version]);
}
