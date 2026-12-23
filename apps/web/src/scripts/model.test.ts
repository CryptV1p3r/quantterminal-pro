import type { ScriptInput } from '@quantterminal/quant-wasm';
import { beforeAll, describe, expect, it } from 'vitest';

import { isScriptId, newScriptId, scriptIdOf, scriptIndicatorId } from './ids.ts';
import { MAX_SOURCE, SAMPLES, STARTER, UNTITLED, changedInputs, checkScript, inputValues, nameOf, namedApart, readInput } from './model.ts';
import { inputRows } from './ScriptSettings.tsx';
import { loadCore } from './testing.ts';
import { readScript } from './useScripts.ts';

beforeAll(loadCore);

const input = (over: Partial<ScriptInput>): ScriptInput => ({ id: 'x', kind: 'int', title: 'X', default: 5, ...over });

describe('what a script is called', () => {
  it('is the title in its code, and what it was called before while the code cannot be read', () => {
    expect(nameOf(STARTER)).toBe('My indicator');
    expect(nameOf('indicator("  Padded  ")')).toBe('Padded');
    expect(nameOf('indicator(')).toBe(UNTITLED);
    expect(nameOf('indicator(', 'Trend')).toBe('Trend');
    expect(nameOf(`indicator("${'n'.repeat(200)}")`)).toHaveLength(80);
  });

  it('gets the next free number when another script has it', () => {
    const named = (...names: string[]) => names.map((name) => ({ name }));
    expect(namedApart(STARTER, named('Other'))).toBe(STARTER);
    expect(nameOf(namedApart(STARTER, named('my indicator')))).toBe('My indicator 2');
    expect(nameOf(namedApart(STARTER, named('My indicator', 'My indicator 2')))).toBe('My indicator 3');
    expect(nameOf(namedApart(`indicator('Trend 2')\nplot(close)`, named('Trend', 'Trend 2')))).toBe('Trend 3');
    // Only the title changes, wherever else the words stand.
    expect(namedApart('// Trend\nindicator("Trend")\nplot(close, "Trend")', named('Trend'))).toBe('// Trend\nindicator("Trend 2")\nplot(close, "Trend")');
    expect(namedApart('indicator(', named(UNTITLED))).toBe('indicator(');
  });
});

describe('the examples', () => {
  it('and the script a new one starts as have no mistakes', () => {
    expect(checkScript(STARTER).diagnostics).toEqual([]);
    for (const { name, source } of SAMPLES) {
      expect(checkScript(source).diagnostics, name).toEqual([]);
      expect(nameOf(source)).toBe(name);
    }
  });
});

describe('inputs', () => {
  it('take what fits, held between their ends', () => {
    expect(readInput(input({ min: 1, max: 9 }), '7')).toBe(7);
    expect(readInput(input({ min: 1, max: 9 }), 40)).toBe(9);
    expect(readInput(input({ min: 1, max: 9 }), -3)).toBe(1);
    expect(readInput(input({}), 2.6)).toBe(3);
    expect(readInput(input({ kind: 'float' }), 2.6)).toBe(2.6);
    expect(readInput(input({}), '')).toBeNull();
    expect(readInput(input({}), Number.POSITIVE_INFINITY)).toBeNull();
    expect(readInput(input({ kind: 'bool' }), true)).toBe(true);
    expect(readInput(input({ kind: 'bool' }), 'true')).toBeNull();
    expect(readInput(input({ kind: 'string' }), 'text')).toBe('text');
    expect(readInput(input({ kind: 'text_area' }), 'x'.repeat(5000))).toBeNull();
  });

  it('with choices take one of them, by its value whatever a select makes of it', () => {
    const choice = input({ options: [{ value: 5, label: '5' }, { value: 10, label: '10' }] });
    expect(readInput(choice, '10')).toBe(10);
    expect(readInput(choice, 7)).toBeNull();
  });

  it('are stored only where they differ from the script', () => {
    const info = checkScript('indicator("x")\na = input.int(20, "A", minval = 1)\nb = input.bool(true, "B")\nc = input.string("one", "C", options = ["one", "two"])\nplot(a)');
    const ids = info.inputs.map((i) => i.id);
    expect(ids).toHaveLength(3);
    const [a = '', b = '', c = ''] = ids;
    expect(inputValues(info, {})).toEqual({ [a]: 20, [b]: true, [c]: 'one' });
    expect(inputValues(info, { [a]: 0, [c]: 'three', gone: 1 })).toEqual({ [a]: 1, [b]: true, [c]: 'one' });
    expect(changedInputs(info, { [a]: 20, [b]: false, [c]: 'two' })).toEqual({ [b]: false, [c]: 'two' });
  });

  it('stand under their headings, those of one line together', () => {
    const rows = inputRows([
      input({ id: 'a' }),
      input({ id: 'b', group: 'Colors', inline: 'line' }),
      input({ id: 'c', group: 'Colors' }),
      input({ id: 'd', group: 'Colors', inline: 'line' }),
      // The same word under another heading is another line.
      input({ id: 'e', group: 'Sizes', inline: 'line' }),
      input({ id: 'f' }),
    ]);
    expect(rows.map(({ group, rows: r }) => [group, r.map((row) => row.map((i) => i.id))])).toEqual([
      ['', [['a'], ['f']]],
      ['Colors', [['b', 'd'], ['c']]],
      ['Sizes', [['e']]],
    ]);
  });
});

describe('what is stored', () => {
  it('is read as a script or not at all', () => {
    expect(readScript('abc1', { name: 'Trend', source: 'plot(close)', savedAt: 7 })).toEqual({ id: 'abc1', name: 'Trend', source: 'plot(close)', savedAt: 7 });
    expect(readScript('abc1', { name: ' ', source: '' })).toEqual({ id: 'abc1', name: UNTITLED, source: '', savedAt: 0 });
    expect(readScript('Not an id', { source: '' })).toBeNull();
    expect(readScript('abc1', { source: 4 })).toBeNull();
    expect(readScript('abc1', { source: 'x'.repeat(MAX_SOURCE + 1) })).toBeNull();
    expect(readScript('abc1', null)).toBeNull();
  });

  it('is named on a chart by its id', () => {
    const id = newScriptId();
    expect(isScriptId(id)).toBe(true);
    expect(scriptIdOf(scriptIndicatorId(id))).toBe(id);
    expect(scriptIdOf('rsi')).toBeNull();
  });
});
