import { describe, expect, it } from 'vitest';

import { FIRST_BAR, MAX_BAR_TOOLS, readToolBar, toggleTool } from './toolBar.ts';

describe('readToolBar', () => {
  it('starts with the bar of the first visit', () => {
    expect(readToolBar(null)).toEqual(FIRST_BAR);
    expect(readToolBar('{')).toEqual(FIRST_BAR);
    expect(readToolBar('7')).toEqual(FIRST_BAR);
  });

  it('reads what was kept and drops what it does not know', () => {
    const kept = { shown: false, tools: ['trendline', 'trendline', 'laser', 4, 'fib'], x: 0.25, y: 3 };
    expect(readToolBar(JSON.stringify(kept))).toEqual({ shown: false, tools: ['trendline', 'fib'], x: 0.25, y: FIRST_BAR.y });
  });

  it('holds no more tools than fit', () => {
    const tools = ['trendline', 'ray', 'extended', 'arrow', 'hline', 'hray', 'vline'];
    expect(readToolBar(JSON.stringify({ tools })).tools).toEqual(tools.slice(0, MAX_BAR_TOOLS));
  });
});

describe('toggleTool', () => {
  it('adds a tool and takes it off again', () => {
    expect(toggleTool(['trendline'], 'fib')).toEqual(['trendline', 'fib']);
    expect(toggleTool(['trendline', 'fib'], 'trendline')).toEqual(['fib']);
  });

  it('gives a new tool the last place of a full bar', () => {
    const next = toggleTool(FIRST_BAR.tools, 'fib');
    expect(next).toHaveLength(MAX_BAR_TOOLS);
    expect(next.at(-1)).toBe('fib');
    expect(next.slice(0, -1)).toEqual(FIRST_BAR.tools.slice(0, -1));
  });
});
