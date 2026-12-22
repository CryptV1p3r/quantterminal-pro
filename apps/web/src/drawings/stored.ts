/**
 * Styles and options of drawings read back from storage or a shared document, which are untrusted:
 * whatever is not a known option with a value in range is dropped.
 */

import { KIND_PROPS, LINE_DASHES, type DrawingKind, type DrawingStyle, type LineDash, type PropValue } from './model.ts';

const COLOR = /^#[0-9a-f]{6}$/i;

export function readStyle(value: unknown): Partial<DrawingStyle> | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const v = value as Record<string, unknown>;
  const out: Partial<DrawingStyle> = {};
  if (typeof v.color === 'string' && COLOR.test(v.color)) out.color = v.color;
  if (v.width === 1 || v.width === 2 || v.width === 3 || v.width === 4) out.width = v.width;
  if (LINE_DASHES.includes(v.dash as LineDash)) out.dash = v.dash as LineDash;
  if (typeof v.fill === 'number' && v.fill >= 0 && v.fill <= 0.6) out.fill = v.fill;
  if (typeof v.size === 'number' && v.size >= 8 && v.size <= 48) out.size = v.size;
  return Object.keys(out).length === 0 ? undefined : out;
}

export function readProps(kind: DrawingKind, value: unknown): Record<string, PropValue> | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const v = value as Record<string, unknown>;
  const out: Record<string, PropValue> = {};
  for (const spec of KIND_PROPS[kind] ?? []) {
    const x = v[spec.name];
    if (spec.type === 'toggle' && typeof x === 'boolean') out[spec.name] = x;
    if (spec.type === 'number' && typeof x === 'number' && x >= spec.min && x <= spec.max) out[spec.name] = x;
    if (spec.type === 'choice' && typeof x === 'string' && spec.options.includes(x)) out[spec.name] = x;
    if (spec.type === 'ratios' && typeof x === 'string' && x.length <= 400) out[spec.name] = x;
  }
  return Object.keys(out).length === 0 ? undefined : out;
}
