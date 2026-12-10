import { describe, expect, it } from 'vitest';

import { fuzzyScore, rankCommands, type Command } from './commands.ts';

const command = (group: string, title: string, keywords?: string): Command => ({
  id: `${group}/${title}`,
  group,
  title,
  ...(keywords === undefined ? {} : { keywords }),
  run: () => undefined,
});

describe('command palette matching', () => {
  it('requires the query characters in order', () => {
    expect(fuzzyScore('fib', 'Draw: Fibonacci retracement')).not.toBeNull();
    expect(fuzzyScore('bif', 'Fibonacci')).toBeNull();
    expect(fuzzyScore('', 'anything')).toBe(0);
  });

  it('ranks prefixes and word starts above scattered matches', () => {
    const commands = [
      command('Indicator', 'Relative Strength Index', 'rsi momentum'),
      command('Layout', '2 × 2'),
      command('Draw', 'Fibonacci retracement'),
      command('Indicator', 'Stochastic RSI', 'stochrsi'),
      command('Sync', 'Crosshair'),
    ];
    expect(rankCommands(commands, 'rsi').map((c) => c.title)).toEqual(['Relative Strength Index', 'Stochastic RSI']);
    expect(rankCommands(commands, 'layout 2')[0]?.title).toBe('2 × 2');
    expect(rankCommands(commands, 'fibo')[0]?.title).toBe('Fibonacci retracement');
    expect(rankCommands(commands, 'cross')[0]?.title).toBe('Crosshair');
    expect(rankCommands(commands, '')).toHaveLength(5);
    expect(rankCommands(commands, 'zzz')).toEqual([]);
  });
});
