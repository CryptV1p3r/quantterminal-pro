import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  SESSION_TEMPLATES,
  SessionTemplateError,
  checkTemplate,
  localToUtcMs,
  occurrence,
  sessionAt,
  sessionTemplate,
  sessionWindows,
  templateWindows,
  type SessionTemplate,
} from '../src/sessions/sessions.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const utc = (y: number, m: number, d: number, h = 0, mi = 0) => Date.UTC(y, m - 1, d, h, mi);

it('carries exactly the canonical templates', () => {
  const canonical = JSON.parse(readFileSync(join(ROOT, 'schemas', 'sessions', 'templates.json'), 'utf8')) as { templates: SessionTemplate[] };
  expect(SESSION_TEMPLATES).toEqual(canonical.templates);
  for (const t of SESSION_TEMPLATES) expect(checkTemplate(t)).toEqual(t);
});

describe('templates follow daylight saving (the Python SDK expects the same windows)', () => {
  it.each([
    ['london_ny_overlap', [2026, 3, 6], utc(2026, 3, 6, 13), utc(2026, 3, 6, 17)],
    ['london_ny_overlap', [2026, 3, 9], utc(2026, 3, 9, 12), utc(2026, 3, 9, 16)],
    ['london', [2026, 3, 27], utc(2026, 3, 27, 8), utc(2026, 3, 27, 16, 30)],
    ['london', [2026, 3, 30], utc(2026, 3, 30, 7), utc(2026, 3, 30, 15, 30)],
    ['cme_overnight', [2026, 12, 6], utc(2026, 12, 6, 23), utc(2026, 12, 7, 14, 30)],
    ['asian_range', [2026, 10, 29], utc(2026, 10, 30, 0), utc(2026, 10, 30, 4)],
    ['asian_range', [2026, 11, 1], utc(2026, 11, 2, 1), utc(2026, 11, 2, 5)],
    ['tokyo', [2026, 12, 8], utc(2026, 12, 8, 0), utc(2026, 12, 8, 6)],
    ['weekend_crypto', [2026, 12, 12], utc(2026, 12, 12), utc(2026, 12, 14)],
  ] as const)('%s on %j', (id, [y, m, d], start, end) => {
    expect(occurrence(sessionTemplate(id), y, m, d)).toEqual({ start_ms: start, end_ms: end });
  });

  it('moves missing local times forward and takes the first of repeated ones', () => {
    expect(localToUtcMs(2026, 3, 8, 2 * 60 + 30, 'America/New_York')).toBe(utc(2026, 3, 8, 7, 30));
    expect(localToUtcMs(2026, 11, 1, 60 + 30, 'America/New_York')).toBe(utc(2026, 11, 1, 5, 30));
    expect(localToUtcMs(2026, 3, 29, 60 + 30, 'Europe/London')).toBe(utc(2026, 3, 29, 1, 30));
  });
});

it('expands ranges, skips closed days and merges overlapping templates', () => {
  const week = templateWindows(sessionTemplate('london_ny_overlap'), utc(2026, 12, 5), utc(2026, 12, 12));
  expect(week.map((w) => w.start_ms)).toEqual([7, 8, 9, 10, 11].map((d) => utc(2026, 12, d, 13)));
  expect(templateWindows(sessionTemplate('cme_overnight'), utc(2026, 12, 7, 12), utc(2026, 12, 7, 13))).toEqual([
    { start_ms: utc(2026, 12, 6, 23), end_ms: utc(2026, 12, 7, 14, 30) },
  ]);
  const custom = checkTemplate({ id: 'custom', name: 'Custom', time_zone: 'UTC', start: '22:00', end: '02:00', days: 1, weekdays: [1, 2, 3, 4, 5, 6, 7], color: '#123456' });
  const merged = sessionWindows([custom, sessionTemplate('tokyo')], utc(2026, 12, 8), utc(2026, 12, 9));
  expect(merged).toEqual([
    { start_ms: utc(2026, 12, 7, 22), end_ms: utc(2026, 12, 8, 6) },
    { start_ms: utc(2026, 12, 8, 22), end_ms: utc(2026, 12, 9, 2) },
  ]);
  expect(sessionAt(custom, utc(2026, 12, 9, 1))).toEqual(merged[1]);
  expect(sessionAt(custom, utc(2026, 12, 9, 3))).toBeNull();
});

it.each([
  [{ start: '24:00' }, /HH:MM/],
  [{ end: '07:00' }, /ends before it starts/],
  [{ time_zone: 'Mars/Olympus' }, /time zone/],
  [{ weekdays: [0] }, /weekdays/],
  [{ color: 'red' }, /color/],
])('rejects %j', (change, message) => {
  const base: SessionTemplate = { id: 'x', name: 'X', time_zone: 'UTC', start: '08:00', end: '12:00', days: 0, weekdays: [1], color: '#000000' };
  expect(() => checkTemplate({ ...base, ...change })).toThrow(SessionTemplateError);
  expect(() => checkTemplate({ ...base, ...change })).toThrow(message);
});
