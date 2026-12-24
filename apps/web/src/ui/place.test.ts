import { describe, expect, it } from 'vitest';

import { inside } from './place.ts';

describe('where a window lies', () => {
  const size = { width: 400, height: 300 };
  const page = { width: 1280, height: 720 };

  it('stays where it was dropped while it fits', () => {
    expect(inside({ x: 200.4, y: 90 }, size, page)).toEqual({ x: 200, y: 90 });
  });

  it('never leaves the page, whichever way it is pulled', () => {
    expect(inside({ x: -500, y: -20 }, size, page)).toEqual({ x: 8, y: 8 });
    expect(inside({ x: 5000, y: 5000 }, size, page)).toEqual({ x: 872, y: 412 });
  });

  it('keeps its title in reach on a page that is too small', () => {
    expect(inside({ x: 300, y: 300 }, size, { width: 390, height: 200 })).toEqual({ x: 8, y: 8 });
  });
});
