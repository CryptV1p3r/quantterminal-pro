import { describe, expect, it } from 'vitest';

import { countdownText } from '../chart/scaleLabels.ts';
import { compactNumber } from '../chart/compactNumber.ts';
import { intervalName, readInterval } from './intervalGroups.ts';
import { readIntervals } from './intervals.ts';
import { shortcutOf, type ShortcutActions } from './useShortcuts.ts';
import { localInput, zonedTime } from './zonedTime.ts';

/** What a key does, as `action arguments`; `selected` says whether a drawing is. */
function press(key: string, { code = key.length === 1 ? `Key${key.toUpperCase()}` : key, alt = false, ctrl = false, shift = false, selected = false, replaying = false } = {}): string | null {
  const calls: string[] = [];
  const actions = new Proxy({} as ShortcutActions, {
    get: (_, name: string) => (...args: unknown[]) => {
      if (name === 'selected') return selected;
      if (name === 'replay' && !replaying) return false;
      calls.push([name, ...args].join(' '));
      return true;
    },
  });
  shortcutOf({ key, code, altKey: alt, ctrlKey: ctrl, metaKey: false, shiftKey: shift })?.(actions);
  return calls[0] ?? null;
}

describe('keyboard', () => {
  it('opens the symbol search with a letter of any alphabet and the interval box with a digit', () => {
    expect(press('b')).toBe('search B');
    expect(press('ж', { code: 'Semicolon' })).toBe('search Ж');
    expect(press('5', { code: 'Digit5' })).toBe('interval 5');
    expect(press('0', { code: 'Digit0' })).toBeNull();
    expect(press('/', { code: 'Slash' })).toBe('indicators');
    expect(press('?', { code: 'Slash', shift: true })).toBe('shortcuts');
  });

  it('finds Alt shortcuts by the key, whatever character Alt makes of it', () => {
    expect(press('†', { code: 'KeyT', alt: true })).toBe('tool trendline');
    expect(press('h', { alt: true })).toBe('tool hline');
    expect(press('r', { alt: true })).toBe('resetView');
    expect(press('R', { alt: true, shift: true })).toBe('tool rectangle');
    expect(press('q', { alt: true })).toBeNull();
  });

  it('undoes, copies and saves with Ctrl, and leaves the browser its own', () => {
    expect(press('z', { ctrl: true })).toBe('undo');
    expect(press('Z', { ctrl: true, shift: true })).toBe('redo');
    expect(press('s', { ctrl: true })).toBe('saveLayout');
    expect(press('s', { ctrl: true, alt: true })).toBe('snapshot');
    for (const key of ['t', 'r', 'l', 'f']) expect(press(key, { ctrl: true })).toBeNull();
  });

  it('drives a running replay with Shift and the arrows, which otherwise move the chart', () => {
    expect(press('ArrowDown', { shift: true, replaying: true })).toBe('replay play');
    expect(press('ArrowRight', { shift: true, replaying: true })).toBe('replay forward');
    expect(press('ArrowLeft', { shift: true, replaying: true })).toBe('replay back');
    expect(press('ArrowRight', { shift: true })).toBe('arrow 1 0 false');
    expect(press('ArrowRight', { replaying: true })).toBe('arrow 1 0 false');
  });

  it('deletes only when something is selected', () => {
    expect(press('Delete')).toBeNull();
    expect(press('Delete', { selected: true })).toBe('deleteSelected');
    expect(press('ArrowLeft')).toBe('arrow -1 0 false');
    expect(press('ArrowUp', { ctrl: true })).toBe('arrow 0 1 true');
  });
});

describe('intervals', () => {
  it('reads what people type', () => {
    expect(['15', '4h', '1D', '2W', '1M', '90 min', '60', '1440', '48h', '30s'].map(readInterval)).toEqual(['15m', '4h', '1d', '2w', '1M', '90m', '1h', '1d', '2d', '30s']);
    expect(['', '0', 'h', '-5', '1.5h', '5x'].map(readInterval)).toEqual([null, null, null, null, null, null]);
    expect([intervalName('45m'), intervalName('1h'), intervalName('3M')]).toEqual(['45 minutes', '1 hour', '3 months']);
  });

  it('keeps starred intervals in order of length and drops what is not one', () => {
    expect(readIntervals(null).favorites).toContain('1h');
    expect(readIntervals('{"favorites":["1d","5m","5m","soon",7],"custom":["45m"]}')).toEqual({ favorites: ['5m', '1d'], custom: ['45m'] });
    expect(readIntervals('nope')).toEqual({ favorites: [], custom: [] });
  });
});

describe('times', () => {
  const at = (iso: string) => Date.parse(iso);

  it('reads a wall clock in its zone, on both sides of daylight saving', () => {
    expect(zonedTime('2026-12-22T14:30', 'UTC')).toBe(at('2026-12-22T14:30:00Z'));
    expect(zonedTime('2026-07-01T09:30', 'America/New_York')).toBe(at('2026-07-01T13:30:00Z'));
    expect(zonedTime('2026-12-22', 'Asia/Tokyo')).toBe(at('2026-12-21T15:00:00Z'));
    // 02:30 does not exist on 8 March in New York, and 01:30 happens twice on 1 November.
    expect(zonedTime('2026-03-08T02:30', 'America/New_York')).toBe(at('2026-03-08T07:30:00Z'));
    expect(zonedTime('2026-11-01T01:30', 'America/New_York')).toBe(at('2026-11-01T05:30:00Z'));
    expect(zonedTime('yesterday', 'UTC')).toBeNull();
  });

  it('writes it back', () => {
    for (const zone of ['UTC', 'Asia/Kolkata', 'America/New_York']) expect(zonedTime(localInput(at('2026-12-22T11:05:00Z'), zone), zone)).toBe(at('2026-12-22T11:05:00Z'));
  });

  it('counts a bar down', () => {
    expect([500, 59_000, 249_000, 3_849_000, 90_000_000].map((ms) => countdownText(ms, 0))).toEqual(['0:01', '0:59', '4:09', '1:04:09', '1d 1h']);
    expect(countdownText(0, 1)).toBeNull();
  });
});

describe('volumes', () => {
  it('shorten to about four figures', () => {
    expect([0, 0.12345, 12.3, 987, 1234, 456_789, 6.78e9, -2.5e12].map(compactNumber)).toEqual(['0', '0.1235', '12.30', '987', '1.23K', '456.8K', '6.78B', '-2.50T']);
  });
});
