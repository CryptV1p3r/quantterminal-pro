import { describe, expect, it } from 'vitest';

import { DEFAULT_CHART_SETTINGS, lookOf, withLook } from '../chart/settings.ts';
import { openTemplate, parseTemplate, storeTemplate, templateOf, type ChartTemplate } from './templateBook.ts';

const settings = { ...DEFAULT_CHART_SETTINGS, background: '#ffffff', hours12: true };
const light: ChartTemplate = { id: 'a', name: 'Light', savedAt: 5, look: lookOf(settings) };

describe('chart templates', () => {
  it('are stored as text and come back the same', () => {
    const stored = parseTemplate('a', JSON.parse(JSON.stringify(storeTemplate(light))));
    expect(stored).not.toBeNull();
    expect(openTemplate(stored!)).toEqual(light);
  });

  it('are dropped when they cannot be read, and mended when a value is unknown', () => {
    for (const value of [null, 'x', {}, { name: '', look: '{}' }, { name: 'A', look: 5 }, { name: 'A', look: '{' }, { name: 'A', look: 'null' }]) expect(parseTemplate('a', value)).toBeNull();
    const later = parseTemplate('a', { name: 'A'.repeat(500), savedAt: 'now', look: '{"background":"#ffffff","dateFormat":"some day"}' });
    expect(later?.name.length).toBeLessThan(100);
    expect(openTemplate(later!)).toMatchObject({ savedAt: 0, look: { background: '#ffffff', dateFormat: DEFAULT_CHART_SETTINGS.dateFormat } });
  });

  it('are recognised by the look, whatever is shown of orders', () => {
    expect(templateOf([light], settings)?.name).toBe('Light');
    expect(templateOf([light], { ...settings, orders: false, alertLines: false })?.name).toBe('Light');
    expect(templateOf([light], { ...settings, hours12: false })).toBeNull();
    expect(templateOf([light], withLook({ ...DEFAULT_CHART_SETTINGS, positions: false }, light.look))?.id).toBe('a');
  });
});
