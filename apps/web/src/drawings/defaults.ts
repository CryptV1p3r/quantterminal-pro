/** The look a new drawing starts with: the last one the user gave that kind, kept in this browser. */

import { DRAWING_KINDS, type Drawing, type DrawingKind } from './model.ts';
import { readProps, readStyle } from './stored.ts';

const KEY = 'qt.drawing.defaults';
type Look = Pick<Drawing, 'style' | 'props'>;

function read(): Partial<Record<DrawingKind, Look>> {
  try {
    const raw: unknown = JSON.parse(window.localStorage.getItem(KEY) ?? '{}');
    if (typeof raw !== 'object' || raw === null) return {};
    const out: Partial<Record<DrawingKind, Look>> = {};
    for (const kind of DRAWING_KINDS) {
      const v = (raw as Record<string, unknown>)[kind];
      if (typeof v !== 'object' || v === null) continue;
      const style = readStyle((v as Record<string, unknown>).style);
      const props = readProps(kind, (v as Record<string, unknown>).props);
      out[kind] = { ...(style === undefined ? {} : { style }), ...(props === undefined ? {} : { props }) };
    }
    return out;
  } catch {
    return {};
  }
}

export const lookFor = (kind: DrawingKind): Look => read()[kind] ?? {};

/** Remembers the look of `drawing` for the next one of its kind; the kind's own look when it has no changes. */
export function rememberLook({ kind, style, props }: Drawing): void {
  const next = { ...read(), [kind]: { ...(style === undefined ? {} : { style }), ...(props === undefined ? {} : { props }) } };
  try {
    window.localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // Storage unavailable: new drawings keep the default look.
  }
}
