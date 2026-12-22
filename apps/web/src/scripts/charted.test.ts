import type { ScriptRun } from '@quantterminal/quant-wasm';
import { beforeAll, describe, expect, it } from 'vitest';

import type { PaneIndicators } from '../indicators/compute.ts';
import { newInstance, type ChartIndicator, type IndicatorInstance } from '../indicators/instance.ts';
import { ScriptCharts, scriptSpec, scriptWants, withScripts, type ScriptPane } from './charted.ts';
import type { ScriptResult, ScriptRunner } from './runner.ts';
import { MINUTE, START, loadCore, runOn, userScript, waves } from './testing.ts';

beforeAll(loadCore);

const bars = waves(60);
const AVERAGE = '//@version=6\nindicator("Long average", "Avg", overlay = true)\nlength = input.int(9, "Length")\nsmooth = input.bool(false, "Smooth")\nplot(ta.sma(close, length), "Average")';
const instance = (id: string, key = 'i1', over: Partial<IndicatorInstance> = {}): IndicatorInstance => ({ ...newInstance(id, key), ...over });
const pane = (instances: IndicatorInstance[], over: Partial<ScriptPane> = {}): ScriptPane => ({ id: 'p0', instances, key: 'BTCUSDT@binance|1m', bars, replayed: false, ...over });
const scripts = (...list: ReturnType<typeof userScript>[]) => new Map(list.map((s) => [s.id, s]));

/** A runner with the answers the test gives it. */
class Answers {
  results = new Map<string, ScriptResult>();
  errors = new Map<string, string>();
  result = (key: string): ScriptResult | null => this.results.get(key) ?? null;
  error = (key: string): string | null => this.errors.get(key) ?? null;
  get runner(): ScriptRunner {
    return this as unknown as ScriptRunner;
  }
}
const resultOf = (run: ScriptRun, from = START): ScriptResult => ({ run, from, to: from, left: 0, ms: 1, source: '' });
const only = (map: ReadonlyMap<string, ChartIndicator>): ChartIndicator => {
  const [first] = map.values();
  if (first === undefined) throw new Error('nothing is shown');
  return first;
};

describe('scriptWants', () => {
  const book = scripts(userScript('avg', AVERAGE), userScript('bad', 'indicator('));

  it('asks once for the same code, series and inputs', () => {
    const same = [instance('script_avg', 'i1'), instance('script_avg', 'i2', { styles: { Average: { width: 4 } } })];
    expect(scriptWants([pane(same), pane(same, { id: 'p1' })], book)).toHaveLength(1);
    const other = instance('script_avg', 'i3', { params: { [inputId('Length')]: 20 } });
    const wants = scriptWants([pane([...same, other]), pane(same, { id: 'p1', key: 'ETHUSDT@binance|1m' })], book);
    expect(wants).toHaveLength(3);
    expect(wants.map((w) => Object.values(w.inputs))).toEqual([[9, false], [20, false], [9, false]]);
  });

  it('asks for nothing that cannot run', () => {
    expect(scriptWants([pane([instance('rsi'), instance('script_bad'), instance('script_gone')])], book)).toEqual([]);
    expect(scriptWants([pane([instance('script_avg')], { bars: [] })], book)).toEqual([]);
  });
});

const inputId = (title: string): string => {
  const found = runOn(bars, 'length = input.int(9, "Length")\nsmooth = input.bool(false, "Smooth")\nplot(length)').info.inputs.find((i) => i.title === title);
  if (found === undefined) throw new Error(`no input ${title}`);
  return found.id;
};

describe('ScriptCharts', () => {
  const script = userScript('avg', AVERAGE);
  const book = scripts(script);
  let run: ScriptRun;
  beforeAll(() => {
    run = runOn(bars, 'length = input.int(9, "Length")\nplot(ta.sma(close, length), "Average")').run;
  });

  it('shows a script with its name and numbers, first empty, then with what the run gave', () => {
    const answers = new Answers();
    const charts = new ScriptCharts();
    const shown = pane([instance('script_avg')]);
    const waiting = only(charts.pane(shown, book, answers.runner, true));
    expect(waiting).toMatchObject({ title: { short: 'Avg', inputs: '9' }, series: [], script: { pending: true, error: null, scene: null } });
    const [want] = scriptWants([shown], book);
    answers.results.set(want?.key ?? '', resultOf(run, START + 10 * MINUTE));
    const done = only(charts.pane(shown, book, answers.runner, true));
    expect(done.script).toMatchObject({ pending: false, error: null, shift: 10 });
    // The run began ten bars into the chart.
    expect(done.series).toMatchObject([{ name: 'Average', offset: 10 }]);
    expect(done.spec).toMatchObject({ id: 'script_avg', overlay: true, outputs: ['Average'] });
    // Nothing new: the very same object, so nothing is painted again.
    expect(only(charts.pane(shown, book, answers.runner, true))).toBe(done);
  });

  it('keeps the last picture while changed inputs run, but never that of another series', () => {
    const answers = new Answers();
    const charts = new ScriptCharts();
    const before = pane([instance('script_avg')]);
    answers.results.set(scriptWants([before], book)[0]?.key ?? '', resultOf(run));
    charts.pane(before, book, answers.runner, true);
    const changed = pane([instance('script_avg', 'i1', { params: { [inputId('Length')]: 20 } })]);
    const running = only(charts.pane(changed, book, answers.runner, true));
    expect(running.script).toMatchObject({ pending: true });
    expect(running.script?.scene).not.toBeNull();
    expect(running.title.inputs).toBe('20');
    const elsewhere = pane([instance('script_avg')], { key: 'ETHUSDT@binance|1m' });
    expect(only(charts.pane(elsewhere, book, answers.runner, true)).script?.scene).toBeNull();
  });

  it('says what is wrong', () => {
    const answers = new Answers();
    const charts = new ScriptCharts();
    const error = (id: string, book_ = book, loaded = true) => only(charts.pane(pane([instance(id)]), book_, answers.runner, loaded)).script;
    expect(error('script_gone')).toMatchObject({ error: 'This script was deleted.', pending: false });
    // Before the scripts are read nobody knows whether it is gone.
    expect(error('script_gone', book, false)).toMatchObject({ error: null, pending: true });
    expect(error('script_bad', scripts(userScript('bad', 'indicator("Bad")\nplot(nothing)')))?.error).toMatch(/^Line 2: /);
    answers.errors.set(scriptWants([pane([instance('script_avg')])], book)[0]?.key ?? '', 'no memory');
    expect(error('script_avg')).toMatchObject({ error: 'no memory', pending: false });
  });

  it('shows how far a run came that stopped', () => {
    const answers = new Answers();
    const stopped = runOn(bars, 'plot(close)\nif bar_index == 30\n    runtime.error("Enough")').run;
    const shown = pane([instance('script_avg')]);
    answers.results.set(scriptWants([shown], book)[0]?.key ?? '', resultOf(stopped));
    const { script: s } = only(new ScriptCharts().pane(shown, book, answers.runner, true));
    expect(s?.error).toBe('Line 5: Enough');
    expect(s?.scene).not.toBeNull();
  });

  it('stands among the built-in indicators in the order of the user', () => {
    const list = [instance('script_avg', 'i1'), instance('rsi', 'i2'), instance('script_avg', 'i3')];
    const base = { indicators: [{ key: 'i2' }], errors: new Map() } as unknown as PaneIndicators;
    const mine = new ScriptCharts().pane(pane(list), book, new Answers().runner, true);
    expect(withScripts(list, base, mine).indicators.map((i) => i.key)).toEqual(['i1', 'i2', 'i3']);
    expect(withScripts([], base, new Map())).toBe(base);
  });

  it('is listed with its name', () => {
    expect(scriptSpec(script)).toMatchObject({ id: 'script_avg', name: 'Test', overlay: true, params: [] });
  });
});
