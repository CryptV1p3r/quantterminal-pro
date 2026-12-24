import { describe, expect, it } from 'vitest';

import { defaultQty, readQty, withQty } from './quantity.ts';

describe('order quantities', () => {
  it('starts with a small order in every market', () => {
    expect([48_452, 3_050, 142, 6_810, 0.31, 0.0000112, 1.08].map(defaultQty)).toEqual(['0.01', '0.1', '10', '0.1', '1000', '100000000', '1000']);
    expect([null, 0, Number.NaN].map(defaultQty)).toEqual(['0.01', '0.01', '0.01']);
    expect(defaultQty(-37.63)).toBe('10');
  });

  it('reads what is typed', () => {
    expect(['0.5', ' 2 ', '0,25', '1e-3'].map(readQty)).toEqual([0.5, 2, 0.25, 0.001]);
    expect(['', '0', '-1', 'x', '0.', '.'].map(readQty)).toEqual([null, null, null, null, null, null]);
  });

  it('keeps the markets used last', () => {
    let all = withQty({ 'BTC-USDT': '1', 'ETH-USDT': '2' }, 'BTC-USDT', '3');
    expect(Object.entries(all)).toEqual([
      ['ETH-USDT', '2'],
      ['BTC-USDT', '3'],
    ]);
    for (let i = 0; i < 250; i++) all = withQty(all, `M${i}`, '1');
    expect(Object.keys(all)).toHaveLength(200);
    expect(all.M249).toBe('1');
    expect(all['BTC-USDT']).toBeUndefined();
  });
});
