import { describe, expect, it } from 'vitest';

import { inkOn, PALETTE } from '../ui/palette.ts';
import { countdownText, labelBelow, widened } from './scaleLabels.ts';

describe('labels on the price scale', () => {
  it('counts down to the close of the bar', () => {
    expect(countdownText(249_000, 0)).toBe('4:09');
    expect(countdownText(3_849_000, 0)).toBe('1:04:09');
    expect(countdownText(3 * 86_400_000 + 5 * 3_600_000, 0)).toBe('3d 5h');
    expect(countdownText(1000, 1000)).toBeNull();
  });

  it('makes the countdown as wide as the price above it', () => {
    // Every character 7 px, a hair space 1 px.
    const measure = (text: string) => [...text].reduce((sum, c) => sum + (c === '\u200a' ? 1 : 7), 0);
    const text = widened('0:43', '27,436.00', measure);
    expect(text.startsWith('0:43')).toBe(true);
    expect(measure(text)).toBe(measure('27,436.00'));
    // A longer countdown keeps its own width.
    expect(widened('1:04:09', '1.23', measure)).toBe('1:04:09');
    // No canvas to measure with.
    expect(widened('0:43', '27,436.00', () => 0)).toBe('0:43');
  });

  it('puts the countdown right under the price in every type size', () => {
    expect(labelBelow(12)).toBe(19);
    expect(labelBelow(20)).toBeGreaterThan(labelBelow(12));
    expect(labelBelow(9)).toBeLessThan(labelBelow(12));
  });

  it('writes on a colour in what reads better', () => {
    expect(inkOn(PALETTE.up)).toBe('#ffffff');
    expect(inkOn(PALETTE.down)).toBe('#ffffff');
    expect(inkOn('#f0d35b')).toBe('#000000');
  });
});
