import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { alpha, LIGHT, neutralsOn, PALETTE } from './palette.ts';

describe('palette', () => {
  it('equals the CSS tokens, so canvases and the interface match', () => {
    const css = readFileSync(new URL('../index.css', import.meta.url), 'utf8');
    const light = css.slice(css.indexOf('[data-light] {'));
    const token = (name: string, from = css) => new RegExp(`--color-${name}: (#[0-9a-f]{6});`).exec(from)?.[1];
    const names = { canvas: 'canvas', panel: 'panel', raised: 'panel-raised', hover: 'panel-hover', line: 'panel-edge', edge: 'edge-strong', grid: 'grid', ink: 'ink', muted: 'ink-muted', faint: 'ink-faint', up: 'up', down: 'down', warn: 'warn', mark: 'mark', buy: 'buy' } as const;
    expect(Object.fromEntries(Object.entries(names).map(([key, name]) => [key, token(name)]))).toEqual(PALETTE);
    expect(Object.fromEntries((Object.keys(LIGHT) as (keyof typeof LIGHT)[]).map((key) => [key, token(names[key], light)]))).toEqual(LIGHT);
  });

  it('takes dark neutrals for a light chart', () => {
    expect(neutralsOn('#ffffff')).toBe(LIGHT);
    expect(neutralsOn('#f4e9d8')).toBe(LIGHT);
    expect(neutralsOn(PALETTE.panel)).toBe(PALETTE);
    expect(neutralsOn('#1b2a4a')).toBe(PALETTE);
  });

  it('writes a colour with an alpha', () => {
    expect(alpha('#22ab94', 0.2)).toBe('rgba(34, 171, 148, 0.2)');
  });
});
