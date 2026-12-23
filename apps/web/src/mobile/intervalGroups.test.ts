import { describe, expect, it } from 'vitest';

import { intervalGroups, isListed } from './intervalGroups.ts';

describe('intervalGroups', () => {
  it('leaves out groups with nothing to show and marks what the bars cannot give', () => {
    const groups = intervalGroups((tf) => ['5m', '15m', '1h'].includes(tf));
    expect(groups.map((g) => g.label)).toEqual(['Minutes', 'Hours']);
    const minutes = groups[0]?.intervals ?? [];
    expect(minutes.filter((i) => i.available).map((i) => i.tf)).toEqual(['5m', '15m']);
    // The rest keep their place, so a finger finds the same interval in the same spot.
    expect(minutes.map((i) => i.tf)).toContain('1m');
  });

  it('is empty before there are bars', () => {
    expect(intervalGroups(() => false)).toEqual([]);
  });

  it('knows its own intervals: the month is not the minute', () => {
    expect(isListed('1M')).toBe(true);
    expect(isListed('1m')).toBe(true);
    expect(isListed('7m')).toBe(false);
  });
});
