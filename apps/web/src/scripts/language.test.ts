import { CompletionContext, type CompletionResult } from '@codemirror/autocomplete';
import { ensureSyntaxTree } from '@codemirror/language';
import { EditorState, Text } from '@codemirror/state';
import { beforeAll, describe, expect, it } from 'vitest';

import { callAt, indentAt, language, marksOf, ownNames, pineSupport, splitParams, suggest, unitsOf } from './language.ts';
import { loadCore } from './testing.ts';

beforeAll(loadCore);

const docOf = (text: string): Text => Text.of(text.split('\n'));
/** `text` without its `|`, and where that stood. */
function cursor(text: string): { doc: Text; at: number } {
  const at = text.indexOf('|');
  return { doc: docOf(text.slice(0, at) + text.slice(at + 1)), at };
}

/** The words of `code` with the colour each gets. */
function colors(code: string): [string, string][] {
  const state = EditorState.create({ doc: code, extensions: [pineSupport] });
  const out: [string, string][] = [];
  ensureSyntaxTree(state, code.length, 5_000)?.iterate({ enter: (node) => { if (node.name !== 'Document') out.push([code.slice(node.from, node.to), node.name]); } });
  return out;
}

describe('colours', () => {
  it('tell what each word is', () => {
    expect(colors('plot(ta.ema(close, length = 9), "Fast", color.red, 2) // note')).toEqual([
      ['plot', 'function'], ['(', 'punctuation'], ['ta.ema', 'function'], ['(', 'punctuation'], ['close', 'constant'], [',', 'punctuation'],
      ['length', 'argument'], ['=', 'operator'], ['9', 'number'], [')', 'punctuation'], [',', 'punctuation'], ['"Fast"', 'string'], [',', 'punctuation'],
      ['color.red', 'color'], [',', 'punctuation'], ['2', 'number'], [')', 'punctuation'], ['// note', 'comment'],
    ]);
    expect(colors('//@version=6')).toEqual([['//@version=6', 'meta']]);
    expect(colors('var float x = na')).toEqual([['var', 'keyword'], ['float', 'typeName'], ['x', 'variableName'], ['=', 'operator'], ['na', 'atom']]);
    expect(colors('#FF000080')).toEqual([['#FF000080', 'color']]);
    // A field of the user's own type is not a built-in name.
    expect(colors('zone.close + zone.reach(1)').map(([, kind]) => kind)).toEqual(['variableName', 'punctuation', 'variableName', 'operator', 'variableName', 'punctuation', 'function', 'punctuation', 'number', 'punctuation']);
  });

  it('carry a text in three quotes over its lines', () => {
    expect(colors('x = """one\n// two\nthree""" + "a"').filter(([, kind]) => kind !== 'operator')).toEqual([
      ['x', 'variableName'], ['"""one', 'string'], ['// two', 'string'], ['three"""', 'string'], ['"a"', 'string'],
    ]);
  });
});

describe('names of the script', () => {
  it('are found however they are declared', () => {
    const doc = docOf('type Zone\n    float top\nenum Side\n    long\nmethod reach(Zone this, float by) =>\n    this.top\nsmooth(float x, int n = 5) =>\n    ta.ema(x, n)\nvar array<float> kept = array.new<float>()\n[basis, up] = ta.bb(close, 20, 2)\nif basis > up\n    y = 1');
    const names = Object.fromEntries(ownNames(doc).map((o) => [o.name, o.kind]));
    expect(names).toMatchObject({ Zone: 'type', top: 'variable', Side: 'type', reach: 'method', smooth: 'function', kept: 'variable', basis: 'variable', up: 'variable', y: 'variable' });
    expect(ownNames(doc).find((o) => o.name === 'smooth')?.params).toBe('float x, int n = 5');
    expect(names).not.toHaveProperty('if');
  });
});

describe('callAt', () => {
  const call = (text: string) => {
    const { doc, at } = cursor(text);
    const found = callAt(doc, at);
    return found === null ? null : [found.name, found.index, found.named];
  };

  it('finds the call around the cursor and the argument it is at', () => {
    expect(call('plot(|')).toEqual(['plot', 0, null]);
    expect(call('plot(close, "a, b)", |)')).toEqual(['plot', 2, null]);
    expect(call('plot(ta.ema(close, 9), |)')).toEqual(['plot', 1, null]);
    expect(call('plot(ta.ema(close, |), 2)')).toEqual(['ta.ema', 1, null]);
    expect(call('plot(close, color = |)')).toEqual(['plot', 1, 'color']);
    expect(call('array.new<float>(|')).toEqual(['array.new', 0, null]);
    expect(call('ta.sma((high + low) / 2|, 9)')).toEqual(['ta.sma', 0, null]);
    expect(call('plot(close,\n     "Name",\n     |')).toEqual(['plot', 2, null]);
  });

  it('finds none outside of one, in a text or in a comment', () => {
    expect(call('plot(close)|')).toBeNull();
    expect(call('plot("te|xt")')).toBeNull();
    expect(call('// plot(|')).toBeNull();
    expect(call('plot(close) // ma(|')).toBeNull();
  });

  it('answers at once in a line that never ends', () => {
    for (const line of ['a'.repeat(40_000), '('.repeat(20_000), 'ta.sma(<'.repeat(5_000), `x${' '.repeat(40_000)}(`]) {
      const started = performance.now();
      call(`${line}|`);
      expect(performance.now() - started, line.slice(0, 10)).toBeLessThan(200);
    }
    expect(call(`plot(${'1 + '.repeat(500)}close, |)`)).toEqual(['plot', 1, null]);
  });
});

describe('splitParams', () => {
  it('parts arguments at their commas only', () => {
    expect(splitParams('map<string, float> of, text: string = "a, b", tuple = [1, 2]')).toEqual(['map<string, float> of', 'text: string = "a, b"', 'tuple = [1, 2]']);
    expect(splitParams(' ')).toEqual([]);
  });
});

describe('suggestions', () => {
  const ask = (text: string, explicit = false): CompletionResult | null => {
    const { doc, at } = cursor(text);
    const state = EditorState.create({ doc, extensions: [pineSupport] });
    ensureSyntaxTree(state, doc.length, 5_000);
    return suggest(new CompletionContext(state, at, explicit));
  };
  const labels = (result: CompletionResult | null) => result?.options.map((o) => o.label) ?? [];

  it('offer the arguments of a call, own names and what is built in', () => {
    const result = labels(ask('fast = 9\nplot(close, li|)'));
    expect(result).toEqual(expect.arrayContaining(['linewidth', 'fast', 'line.new', 'plot']));
    expect(result.indexOf('linewidth')).toBeLessThan(result.indexOf('fast'));
  });

  it('stay within a namespace once it is named', () => {
    const result = ask('x = ta.e|');
    expect(labels(result)).toContain('ta.ema');
    expect(labels(result).every((l) => l.startsWith('ta.'))).toBe(true);
    const still = result?.validFor as (text: string) => boolean;
    expect([still('ta.ema'), still('ta'), still('table')]).toEqual([true, false, false]);
  });

  it('offer methods and fields after a name of the script', () => {
    const result = ask('type Zone\n    float top\nprices = array.new<float>()\nprices.p|');
    expect(result?.from).toBe('type Zone\n    float top\nprices = array.new<float>()\nprices.'.length);
    expect(labels(result)).toEqual(expect.arrayContaining(['push', 'pop', 'top']));
  });

  it('keep quiet in texts, comments and numbers, and until something is typed', () => {
    expect(ask('x = "clo|"')).toBeNull();
    expect(ask('// clo|')).toBeNull();
    expect(ask('x = 5e|')).toBeNull();
    expect(ask('x = |')).toBeNull();
    expect(ask('x = |', true)).not.toBeNull();
  });
});

describe('what the engine finds', () => {
  it('is marked where it stands, whatever characters come before', () => {
    expect(unitsOf('abc', [0, 2, 9])).toEqual([0, 2, 3]);
    // One rocket is one character to the engine and two units to the editor.
    expect(unitsOf('🚀🚀abc', [0, 1, 3, 5, 9])).toEqual([0, 2, 5, 7, 7]);
    const text = '// 🚀\nplot(nothing)';
    const at = Array.from(text).join('').length - 1;
    expect(marksOf(text, [{ severity: 'error', message: 'No', start: at - 8, end: at - 1, line: 2, column: 6 }])).toEqual([{ from: text.indexOf('nothing'), to: text.indexOf('nothing') + 7, severity: 'error', message: 'No' }]);
  });
});

describe('indentation', () => {
  const next = (text: string) => {
    const { doc, at } = cursor(text);
    return indentAt(doc, at);
  };

  it('goes one level in after what opens a block', () => {
    expect(next('if close > open|')).toBe(4);
    expect(next('if close > open // up|')).toBe(4);
    expect(next('f(x) =>|')).toBe(4);
    expect(next('    for i = 0 to 9|')).toBe(8);
    expect(next('x = switch side|')).toBe(4);
    expect(next('type Zone|')).toBe(4);
  });

  it('keeps the level otherwise, and goes one in after an open bracket', () => {
    expect(next('    x = 1|')).toBe(4);
    expect(next('plot(close)|')).toBe(0);
    expect(next('|')).toBe(0);
    expect(next('plot(close,|')).toBe(4);
    expect(next('plot(close,\n    open,|')).toBe(4);
    expect(next('x = [1,|')).toBe(4);
    expect(next('x = array.from(\n    math.max(1,|')).toBe(8);
    expect(next('x = "if a"|')).toBe(0);
    expect(next('x = "("|')).toBe(0);
  });

  it('goes back to where a call over several lines began', () => {
    expect(next('plot(close,\n    "Name")|')).toBe(0);
    expect(next('if up\n    label.new(bar_index,\n        high,\n        "Up")|')).toBe(4);
    expect(next('if math.max(a,\n    b) > 2|')).toBe(4);
  });
});

describe('the language', () => {
  it('is the one the engine reads', () => {
    const { entries, namespaces, keywords } = language();
    for (const name of ['plot', 'ta.rsi', 'line.new', 'str.format', 'request.security']) expect(entries.get(name)?.kind).toBe('function');
    expect(entries.get('close')?.kind).toBe('variable');
    expect([...namespaces]).toEqual(expect.arrayContaining(['ta', 'math', 'chart.point']));
    expect(keywords.has('method')).toBe(true);
  });
});
