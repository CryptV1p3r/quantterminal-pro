/**
 * Writes a strategy specification as TypeScript or Python source that uses the strategy
 * helpers, so the Strategy Tester's TypeScript and Python tabs start from the same strategy as
 * its JSON tab (and a hash check proves they still are).
 */

import type { StrategySpec } from '@quantterminal/quant-wasm/strategy';

export type SourceLanguage = 'typescript' | 'python';

const CONDITION_HELPERS: Record<string, { typescript: string; python: string }> = {
  cross_above: { typescript: 'crossAbove', python: 'cross_above' },
  cross_below: { typescript: 'crossBelow', python: 'cross_below' },
  gt: { typescript: 'gt', python: 'gt' },
  ge: { typescript: 'ge', python: 'ge' },
  lt: { typescript: 'lt', python: 'lt' },
  le: { typescript: 'le', python: 'le' },
  all: { typescript: 'allOf', python: 'all_of' },
  any: { typescript: 'anyOf', python: 'any_of' },
  not: { typescript: 'not', python: 'not_' },
};

const DISTANCE_HELPERS: Record<string, { typescript: string; python: string }> = {
  percent: { typescript: 'percent', python: 'percent' },
  atr: { typescript: 'atr', python: 'atr' },
  r_multiple: { typescript: 'rMultiple', python: 'r_multiple' },
};

const CONDITION_KEYS = ['entry_long', 'exit_long', 'entry_short', 'exit_short'] as const;

class Writer {
  readonly used = new Set<string>();
  constructor(readonly lang: SourceLanguage) {}

  helper(names: { typescript: string; python: string }): string {
    const name = names[this.lang];
    this.used.add(name);
    return name;
  }

  call(name: string, args: string[]): string {
    this.used.add(name);
    return `${name}(${args.join(', ')})`;
  }

  /** A JSON value as a literal. */
  literal(value: unknown, indent: string): string {
    if (value === null) return this.lang === 'python' ? 'None' : 'null';
    if (typeof value === 'boolean') return this.lang === 'python' ? (value ? 'True' : 'False') : String(value);
    if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
    if (typeof value === 'string') return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map((v) => this.literal(v, indent)).join(', ')}]`;
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return '{}';
    const inner = `${indent}  `;
    const key = (k: string) => (this.lang === 'python' || !/^[A-Za-z_$][\w$]*$/.test(k) ? JSON.stringify(k) : k);
    return `{\n${entries.map(([k, v]) => `${inner}${key(k)}: ${this.literal(v, inner)},`).join('\n')}\n${indent}}`;
  }

  /** A number, a parameter reference, or a name. */
  operand(value: unknown): string {
    if (typeof value === 'object' && value !== null && 'param' in value && Object.keys(value).length === 1) {
      return this.call('param', [JSON.stringify((value as { param: string }).param)]);
    }
    return this.literal(value, '');
  }

  condition(value: unknown, indent: string): string {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return this.literal(value, indent);
    const entries = Object.entries(value);
    const [only] = entries;
    if (entries.length !== 1 || only === undefined) return this.literal(value, indent);
    const [op, args] = only;
    const helper = CONDITION_HELPERS[op];
    if (helper === undefined) return this.literal(value, indent);
    const name = this.helper(helper);
    if (op === 'all' || op === 'any') {
      const inner = `${indent}  `;
      const parts = (args as unknown[]).map((c) => `${inner}${this.condition(c, inner)},`);
      return `${name}(\n${parts.join('\n')}\n${indent})`;
    }
    if (op === 'not') return `${name}(${this.condition(args, indent)})`;
    return `${name}(${(args as unknown[]).map((a) => this.operand(a)).join(', ')})`;
  }

  distance(value: unknown, indent: string): string {
    if (typeof value !== 'object' || value === null) return this.literal(value, indent);
    const [only] = Object.entries(value);
    const helper = only === undefined ? undefined : DISTANCE_HELPERS[only[0]];
    if (only === undefined || helper === undefined || Object.keys(value).length !== 1) return this.literal(value, indent);
    const name = this.helper(helper);
    if (only[0] === 'atr') {
      const atr = only[1] as { period: unknown; multiple: unknown };
      return `${name}(${this.operand(atr.period)}, ${this.operand(atr.multiple)})`;
    }
    return `${name}(${this.operand(only[1])})`;
  }

  paramDef(def: Record<string, unknown>): string {
    const known = ['default', 'min', 'max', 'step', 'integer'];
    if (Object.keys(def).some((k) => !known.includes(k))) return this.literal(def, '');
    const args = [def.default, def.min, def.max, def.step].map((v) => this.literal(v, ''));
    if (def.integer === true) args.push(this.lang === 'python' ? 'integer=True' : 'true');
    return this.call(this.lang === 'python' ? 'param_range' : 'paramRange', args);
  }

  indicatorRef(ref: Record<string, unknown>, indent: string): string {
    const params = (ref.params ?? {}) as Record<string, unknown>;
    if (Object.keys(ref).some((k) => k !== 'id' && k !== 'params')) return this.literal(ref, indent);
    const id = JSON.stringify(ref.id);
    const entries = Object.entries(params);
    if (entries.length === 0) return this.call('indicator', [id]);
    if (this.lang === 'python' && entries.every(([k]) => /^[A-Za-z_]\w*$/.test(k))) {
      return this.call('indicator', [id, ...entries.map(([k, v]) => `${k}=${this.operand(v)}`)]);
    }
    const key = (k: string) => (this.lang === 'python' || !/^[A-Za-z_$][\w$]*$/.test(k) ? JSON.stringify(k) : k);
    return this.call('indicator', [id, `{ ${entries.map(([k, v]) => `${key(k)}: ${this.operand(v)}`).join(', ')} }`]);
  }

  /** `{ name: value, ... }` with each value written by `write`. */
  map(record: Record<string, unknown>, indent: string, write: (v: Record<string, unknown>, indent: string) => string): string {
    const inner = `${indent}  `;
    const key = (k: string) => (this.lang === 'python' || !/^[A-Za-z_$][\w$]*$/.test(k) ? JSON.stringify(k) : k);
    const lines = Object.entries(record).map(([k, v]) => `${inner}${key(k)}: ${write(v as Record<string, unknown>, inner)},`);
    return `{\n${lines.join('\n')}\n${indent}}`;
  }
}

/** Source code that builds `spec` with the strategy helpers. */
export function specToSource(spec: StrategySpec, lang: SourceLanguage): string {
  const w = new Writer(lang);
  const fields: [string, string][] = [];
  const indent = '  ';
  for (const [key, value] of Object.entries(spec)) {
    if (value === undefined) continue;
    let text: string;
    if (key === 'params') text = w.map(value as Record<string, unknown>, indent, (v) => w.paramDef(v));
    else if (key === 'indicators') text = w.map(value as Record<string, unknown>, indent, (v, i) => w.indicatorRef(v, i));
    else if (key === 'constraints') text = `[${(value as unknown[]).map((c) => w.condition(c, indent)).join(', ')}]`;
    else if ((CONDITION_KEYS as readonly string[]).includes(key)) text = w.condition(value, indent);
    else if (key === 'stop' || key === 'target') text = w.distance(value, indent);
    else text = w.literal(value, indent);
    fields.push([key, text]);
  }
  const imports = [...w.used, 'strategy'].sort();
  if (lang === 'typescript') {
    const body = fields.map(([k, v]) => `${indent}${k}: ${v},`).join('\n');
    return `import { ${imports.join(', ')} } from '@quantterminal/strategy';\n\nexport default strategy({\n${body}\n});\n`;
  }
  const name = fields.find(([k]) => k === 'name')?.[1] ?? '"Strategy"';
  const rest = fields.filter(([k]) => k !== 'name').map(([k, v]) => `${indent}${k}=${v},`);
  return `from quantterminal.strategy import ${imports.join(', ')}\n\nspec = strategy(\n${indent}${name},\n${rest.join('\n')}\n)\n`;
}
