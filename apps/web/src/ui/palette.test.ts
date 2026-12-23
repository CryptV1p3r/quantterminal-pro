import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { alpha, PALETTE } from './palette.ts';

describe('palette', () => {
  it('equals the CSS tokens, so canvases and the interface match', () => {
    const css = readFileSync(new URL('../index.css', import.meta.url), 'utf8');
    const token = (name: string) => new RegExp(`--color-${name}: (#[0-9a-f]{6});`).exec(css)?.[1];
    const names = { canvas: 'canvas', panel: 'panel', raised: 'panel-raised', hover: 'panel-hover', line: 'panel-edge', edge: 'edge-strong', grid: 'grid', ink: 'ink', muted: 'ink-muted', faint: 'ink-faint', up: 'up', down: 'down', warn: 'warn', mark: 'mark' } as const;
    expect(Object.fromEntries(Object.entries(names).map(([key, name]) => [key, token(name)]))).toEqual(PALETTE);
  });

  it('writes a colour with an alpha', () => {
    expect(alpha('#22ab94', 0.2)).toBe('rgba(34, 171, 148, 0.2)');
  });
});
