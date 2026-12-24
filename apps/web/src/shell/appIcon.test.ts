import { existsSync, readdirSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const web = new URL('../../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, web), 'utf8');
/** The width and height that a PNG file states in its header. */
const sizeOf = (path: string) => {
  const png = readFileSync(new URL(`public${path}`, web));
  return `${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`;
};

describe('app icon', () => {
  it('has every file that the page, the manifest and the notifications name, and no other', () => {
    const named = ['index.html', 'vite.config.ts', 'src/alerts/usePriceAlerts.ts'].flatMap((file) => read(file).match(/\/icons\/[\w.-]+/g) ?? []);
    for (const path of named) expect(existsSync(new URL(`public${path}`, web)), path).toBe(true);
    expect([...new Set(named)].sort()).toEqual(readdirSync(new URL('public/icons', web)).map((file) => `/icons/${file}`).sort());
  });

  it('is as large as the page and the manifest say', () => {
    const stated = [...read('vite.config.ts').matchAll(/src: '(\/icons\/[\w.-]+)', sizes: '(\d+x\d+)'/g), ...read('index.html').matchAll(/sizes="(?<size>\d+x\d+)" href="(?<path>[^"]+)"/g)];
    expect(stated).toHaveLength(4);
    for (const { 1: first = '', 2: second = '', groups } of stated) expect(sizeOf(groups?.path ?? first), first).toBe(groups?.size ?? second);
  });
});
