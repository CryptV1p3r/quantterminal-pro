import { describe, expect, it } from 'vitest';

import { firstHeard } from './fillSound.ts';

describe('the silence before a sound', () => {
  it('ends where any channel can be heard', () => {
    expect(firstHeard([Float32Array.of(0, 0.001, 0, 0.4), Float32Array.of(0, 0, -0.3, 0)])).toBe(2);
    expect(firstHeard([Float32Array.of(0.5)])).toBe(0);
  });

  it('is all there is in a silent file', () => {
    expect(firstHeard([new Float32Array(100), Float32Array.of(0.004)])).toBeNull();
    expect(firstHeard([])).toBeNull();
  });
});
