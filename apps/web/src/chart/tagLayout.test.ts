import { describe, expect, it } from 'vitest';

import { tagOffsets } from './tagLayout.ts';

const tag = (y: number | null, width = 100) => ({ y, width });

describe('tagOffsets', () => {
  it('keeps tags with room between their lines at the edge', () => {
    expect(tagOffsets([tag(10), tag(60), tag(110)], 22, 800)).toEqual([0, 0, 0]);
  });

  it('puts a tag beside the one its line would cover', () => {
    expect(tagOffsets([tag(50), tag(60), tag(55, 80)], 22, 800)).toEqual([0, 104, 208]);
  });

  it('uses a gap between two others only when the tag fits', () => {
    // The second sits left of the first; the third is near the second only, so the edge is free for it.
    expect(tagOffsets([tag(40), tag(60), tag(80)], 22, 800)).toEqual([0, 104, 0]);
    expect(tagOffsets([tag(40), tag(60), tag(80, 120)], 22, 800)).toEqual([0, 104, 208]);
  });

  it('leaves out lines that are not on the chart', () => {
    expect(tagOffsets([tag(null), tag(50)], 22, 800)).toEqual([0, 0]);
  });

  it('never moves a tag off a narrow chart', () => {
    expect(tagOffsets([tag(50), tag(52)], 22, 150)).toEqual([0, 0]);
  });
});
