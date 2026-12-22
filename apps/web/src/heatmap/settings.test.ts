import { describe, expect, it } from 'vitest';

import { firstView } from './model.ts';
import { HEAT, heatColor, INTENSITIES, NO_FIGURE, scaled, stepLabel, stepOf } from './scale.ts';
import { FIRST_SETTINGS, readSettings, viewOf } from './settings.ts';

const STEPS = [0.01, 0.02, 0.03] as const;

describe('color scale', () => {
  it('puts a value on the step it is nearest to', () => {
    expect([0, 0.004, 0.0051, 0.016, 0.024, 0.026, 0.5, -0.004, -0.02, -1].map((v) => stepOf(v, STEPS) + 0)).toEqual([0, 0, 1, 2, 2, 3, 3, 0, -2, -3]);
  });

  it('colors rises green, falls red and missing values dark', () => {
    expect([heatColor(-0.03, STEPS), heatColor(0, STEPS), heatColor(0.03, STEPS)]).toEqual([HEAT[0], HEAT[3], HEAT[6]]);
    expect([heatColor(null, STEPS), heatColor(Number.NaN, STEPS)]).toEqual([NO_FIGURE, NO_FIGURE]);
  });

  it('counts smaller moves with a stronger intensity', () => {
    expect(scaled(STEPS, 2)).toEqual([0.005, 0.01, 0.015]);
    expect(INTENSITIES.map((i) => stepOf(0.01, scaled(STEPS, i)))).toEqual([1, 1, 2, 3]);
  });

  it('writes steps as short as they can be', () => {
    expect([-0.03, 0.005, 0.015, 0.0035, 0.6].map(stepLabel)).toEqual(['−3%', '0.5%', '1.5%', '0.35%', '60%']);
  });
});

describe('heatmap settings', () => {
  it('starts with the S&P 500', () => {
    for (const raw of [null, '', '{', '[]', '7', '"x"']) expect(readSettings(raw)).toEqual(FIRST_SETTINGS);
    expect(viewOf(FIRST_SETTINGS)).toEqual(firstView('sp500'));
  });

  it('keeps known choices and replaces what it does not know', () => {
    const settings = readSettings(
      JSON.stringify({
        universe: 'coins',
        views: { coins: { size: 'volume', color: '7d', group: 'category' }, etfs: { size: 'constructor', color: '24h', group: 'class' }, binance: { size: 'volume', color: '7d', group: 'none' }, nonsense: { size: 'cap', color: '24h', group: 'none' } },
        filters: { pegged: true, bitcoin: 'no' },
        logos: false,
        intensity: 3,
        mode: 'table',
      }),
    );
    expect(settings).toEqual({
      universe: 'coins',
      views: { coins: { universe: 'coins', size: 'volume', color: '7d', group: 'category' }, binance: { universe: 'binance', size: 'volume', color: '24h', group: 'none' } },
      filters: { unpriced: false, pegged: true, bitcoin: true },
      logos: false,
      figures: true,
      intensity: 1,
      mode: 'table',
    });
    expect(viewOf(settings).size).toBe('volume');
  });

  it('accepts a snapshot of the lake as a map, but not any text', () => {
    expect(readSettings('{"universe":"stored:my-list"}').universe).toBe('stored:my-list');
    expect(readSettings('{"universe":"stored:<script>"}').universe).toBe('sp500');
  });
});
