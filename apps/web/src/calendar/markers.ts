/** Macro calendar events as chart markers. */

import type { MacroEvent } from '@quantterminal/sdk';

import type { ChartMarker } from '../chart/ChartPane.tsx';
import { PALETTE } from '../ui/palette.ts';

export const IMPORTANCE_COLORS: Record<1 | 2 | 3, string> = { 1: PALETTE.muted, 2: PALETTE.warn, 3: PALETTE.down };
export const IMPORTANCE_LABELS: Record<1 | 2 | 3, string> = { 1: 'Low', 2: 'Medium', 3: 'High' };

/**
 * A short chart label for an event name: its leading acronym (`CPI YoY` -> CPI, `BoE bank rate`
 * -> BoE), otherwise the initials of its first three words (`Initial jobless claims` -> IJC).
 */
export function shortLabel(name: string): string {
  const words = name.replace(/\([^)]*\)/g, ' ').trim().split(/\s+/).filter((w) => w !== '');
  const first = words[0] ?? '';
  if ((first.match(/[A-Z]/g) ?? []).length >= 2) return first;
  return words
    .slice(0, 3)
    .map((w) => (w[0] ?? '').toUpperCase())
    .join('');
}

/** One marker per event, above the bar that contains it (the chart drops events outside its bars). */
export function eventMarkers(events: readonly MacroEvent[]): ChartMarker[] {
  return events.map((e) => ({
    time: e.ts,
    position: 'aboveBar',
    shape: 'square',
    color: IMPORTANCE_COLORS[e.importance],
    text: shortLabel(e.name),
  }));
}

/** Release surprise: actual minus forecast (or previous when there is no forecast). */
export function surprise(e: MacroEvent): number | null {
  if (e.actual === null) return null;
  const reference = e.forecast ?? e.previous;
  return reference === null ? null : e.actual - reference;
}
