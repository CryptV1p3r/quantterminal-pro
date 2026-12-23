import { describe, expect, it } from 'vitest';

import { gainOf } from './chime.ts';
import { DEFAULT_NOTICES, readNotices } from './notices.ts';

describe('how alerts and fills make themselves heard', () => {
  it('reads what was kept', () => {
    const kept = { alertVolume: 0, fillSound: false, fillVolume: 1, keepAlerts: true };
    expect(readNotices(JSON.stringify(kept))).toEqual(kept);
  });

  it('falls back value by value', () => {
    for (const text of [null, '', '{', 'null', '3']) expect(readNotices(text)).toEqual(DEFAULT_NOTICES);
    expect(readNotices(JSON.stringify({ alertVolume: 7, fillVolume: '1', fillSound: 1, keepAlerts: true, more: 1 }))).toEqual({ ...DEFAULT_NOTICES, keepAlerts: true });
  });

  it('is silent at nothing, never too loud, and as loud as before in the middle', () => {
    expect(gainOf(0)).toBe(0);
    expect(gainOf(1)).toBeLessThan(1);
    expect(gainOf(DEFAULT_NOTICES.alertVolume)).toBeCloseTo(0.22);
  });
});
