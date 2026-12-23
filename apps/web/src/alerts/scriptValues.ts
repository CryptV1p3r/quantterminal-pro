/**
 * Lines of the user's own indicators for alerts. A script runs in a worker, so its values come some
 * time after they are asked for: each pass over the alerts names the runs it needs, and the watch looks
 * again when one is done.
 */

import type { IndicatorSeries } from '@quantterminal/quant-wasm';
import type { NormalizedBar } from '@quantterminal/sdk';

import type { IndicatorInstance } from '../indicators/instance.ts';
import { scriptWants } from '../scripts/charted.ts';
import type { UserScript } from '../scripts/model.ts';
import type { ScriptResult, ScriptRunner, ScriptWant } from '../scripts/runner.ts';
import { legendSeries } from '../scripts/scene.ts';

export class ScriptValues {
  private wants = new Map<string, ScriptWant>();
  private runner: ScriptRunner | null = null;
  /** Outputs of a run laid over the bars they were asked for. */
  private readonly laid = new WeakMap<ScriptResult, { bars: readonly NormalizedBar[]; outputs: IndicatorSeries[] }>();
  private stop: (() => void) | null = null;

  constructor(
    private readonly create: () => ScriptRunner,
    private readonly onResult: () => void,
  ) {}

  /** The outputs of a script over `bars`, or `null` until it has run on the newest of them. `closed` says that none of them is still forming. */
  outputs(id: string, params: IndicatorInstance['params'], bars: readonly NormalizedBar[], closed: boolean, scripts: ReadonlyMap<string, UserScript>): IndicatorSeries[] | null {
    const [first, last] = [bars[0], bars.at(-1)];
    if (first === undefined || last === undefined) return null;
    const instance: IndicatorInstance = { key: 'alert', id, params, styles: {}, hidden: false, tint: 0 };
    const [want] = scriptWants([{ id: 'alerts', instances: [instance], key: `${first.symbol}@${first.venue} ${first.timeframe}${closed ? ' closed' : ''}`, bars, replayed: false }], scripts);
    if (want === undefined) return null;
    this.wants.set(want.key, want);
    const result = this.runner?.result(want.key) ?? null;
    if (result === null || result.to < last.ts_open) return null;
    const known = this.laid.get(result);
    if (known?.bars === bars) return known.outputs;
    const start = bars.findIndex((b) => b.ts_open === result.from);
    if (start < 0) return null;
    const outputs = legendSeries(result.run).map((series) => {
      const values = new Float64Array(bars.length).fill(Number.NaN);
      values.set(series.values.subarray(0, bars.length - start), start);
      return { ...series, values };
    });
    this.laid.set(result, { bars, outputs });
    return outputs;
  }

  /** Runs what was asked for since the last call. */
  run(): void {
    const wants = [...this.wants.values()];
    this.wants = new Map();
    if (wants.length === 0 && this.runner === null) return;
    if (this.runner === null) {
      this.runner = this.create();
      this.stop = this.runner.subscribe(this.onResult);
    }
    this.runner.want(wants);
  }

  dispose(): void {
    this.stop?.();
    this.runner?.dispose();
    this.runner = null;
    this.stop = null;
  }
}
