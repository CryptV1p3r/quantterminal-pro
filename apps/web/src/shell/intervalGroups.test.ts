import { describe, expect, it } from 'vitest';

import { intervalGroups, intervalLabel, isListed, matchesInterval } from './intervalGroups.ts';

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

  it('puts the ones added by hand where they belong, also when this chart cannot show them', () => {
    const groups = intervalGroups((tf) => tf === '1d', ['90m', '7m', '2w', '5m']);
    expect(groups.map((g) => g.label)).toEqual(['Minutes', 'Days']);
    expect(groups[0]?.intervals.map((i) => i.tf)).toEqual(['1m', '2m', '3m', '5m', '7m', '10m', '15m', '30m', '45m', '90m']);
    expect(groups[0]?.intervals.some((i) => i.available)).toBe(false);
    expect(groups[1]?.intervals.map((i) => i.tf)).toEqual(['1d', '3d', '1w', '2w', '1M', '3M', '6M', '12M']);
  });

  it('knows its own intervals: the month is not the minute', () => {
    expect(isListed('1M')).toBe(true);
    expect(isListed('1m')).toBe(true);
    expect(isListed('7m')).toBe(false);
    expect(['1s', '1m', '4h', '1d', '1w', '1M'].map(intervalLabel)).toEqual(['1s', '1m', '4h', '1D', '1W', '1M']);
  });
});

describe('the search field', () => {
  const found = (text: string) => intervalGroups(() => true).flatMap((g) => g.intervals.map((i) => i.tf)).filter((tf) => matchesInterval(tf, text));

  it('finds intervals by number, unit and word', () => {
    expect(found('5')).toEqual(['5s', '5m']);
    expect(found('2h')).toEqual(['2h']);
    expect(found('1D')).toEqual(['1d']);
    expect(found('15 min')).toEqual(['15m']);
    expect(found('week')).toEqual(['1w']);
    expect(found('mon')).toEqual(['1M', '3M', '6M', '12M']);
    // Minutes and months differ only by a capital letter, so both are shown.
    expect(found('1m')).toEqual(['1m', '1M']);
    expect(found('60')).toEqual(['1h']);
    expect(found('7m')).toEqual([]);
    expect(found('')).toHaveLength(28);
  });
});
