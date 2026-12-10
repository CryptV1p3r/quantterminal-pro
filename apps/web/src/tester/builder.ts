/**
 * `@quantterminal/strategy`: helpers that build declarative strategy specifications in
 * TypeScript, the twin of `quantterminal.strategy` in Python. A specification is plain data;
 * these only spell it with less punctuation, so the same strategy written with the JSON, the
 * TypeScript or the Python helpers has the same `strategy_hash`.
 */

import type { Condition, Constraint, ConstraintOperand, Distance, IndicatorRef, Operand, ParamDef, StrategySpec, Value64 } from '@quantterminal/quant-wasm/strategy';

/** A reference to the strategy parameter `name`. */
export const param = (name: string): { param: string } => ({ param: name });

/** A tunable parameter: `defaultValue` trades, `min..max` by `step` is searched. */
export function paramRange(defaultValue: number, min: number, max: number, step: number, integer = false): ParamDef {
  return integer ? { default: defaultValue, min, max, step, integer: true } : { default: defaultValue, min, max, step };
}

/** `operand` as it was `bars` bars ago (`dc.upper[1]`). */
export function lag(operand: string, bars: number): string {
  if (!Number.isInteger(bars) || bars < 0) throw new RangeError('lag must be a whole number of bars, zero or more');
  return `${operand}[${bars}]`;
}

/** A catalog indicator; parameter values may be {@link param} references. */
export function indicator(id: string, params?: IndicatorRef['params']): IndicatorRef {
  return params === undefined || Object.keys(params).length === 0 ? { id } : { id, params };
}

export const crossAbove = (a: Operand, b: Operand): Condition => ({ cross_above: [a, b] });
export const crossBelow = (a: Operand, b: Operand): Condition => ({ cross_below: [a, b] });
export const gt = (a: Operand, b: Operand): Condition & Constraint => ({ gt: [a, b] }) as Condition & Constraint;
export const ge = (a: Operand, b: Operand): Condition & Constraint => ({ ge: [a, b] }) as Condition & Constraint;
export const lt = (a: Operand, b: Operand): Condition & Constraint => ({ lt: [a, b] }) as Condition & Constraint;
export const le = (a: Operand, b: Operand): Condition & Constraint => ({ le: [a, b] }) as Condition & Constraint;
export const allOf = (...conditions: Condition[]): Condition => ({ all: conditions });
export const anyOf = (...conditions: Condition[]): Condition => ({ any: conditions });
export const not = (condition: Condition): Condition => ({ not: condition });

/** A stop or target distance as a fraction of the entry price (`0.02` = 2%). */
export const percent = (value: Value64): Distance => ({ percent: value });
/** A stop or target distance of `multiple` average true ranges over `period` bars. */
export const atr = (period: Value64, multiple: Value64): Distance => ({ atr: { period, multiple } });
/** A target distance as a multiple of the stop distance. */
export const rMultiple = (value: Value64): Distance => ({ r_multiple: value });

/** The specification, unchanged: gives editors its type. */
export const strategy = (spec: StrategySpec): StrategySpec => spec;

/** Operands of constraints are parameter names or numbers. */
export type { ConstraintOperand };
