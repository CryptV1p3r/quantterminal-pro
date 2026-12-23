import { describe, expect, it } from 'vitest';

import { MODULES } from '../shell/RightDock.tsx';
import { aliveWith, isTabPage, neighbour, pageOf, phonePageOf, withChart, withPage, withTabPage } from './phonePages.ts';

describe('the pile of pages over a phone chart', () => {
  it('puts a page on top, once', () => {
    expect(withPage([], 'tester')).toEqual(['tester']);
    expect(withPage(['home', 'details'], 'fundamentals')).toEqual(['home', 'details', 'fundamentals']);
    expect(withPage(['home', 'details', 'fundamentals'], 'details')).toEqual(['home', 'details']);
  });

  it('starts over at home and swaps the tabs over it', () => {
    expect(withPage(['tester', 'details'], 'home')).toEqual(['home']);
    expect(withTabPage('home')).toEqual(['home']);
    expect(withTabPage('alerts')).toEqual(['home', 'alerts']);
    expect(isTabPage('heatmap')).toBe(true);
    expect(isTabPage('tester')).toBe(false);
  });

  it('lays the chart over the pages, so that closing it leads back to them', () => {
    const watched = withChart(['home']);
    expect(watched).toEqual(['home', 'chart']);
    expect(pageOf(watched)).toBeNull();
    expect(pageOf(watched.slice(0, -1))).toBe('home');
    // A page opened from there covers the chart, and the chart never lies there twice.
    expect(withChart(withPage(watched, 'tester'))).toEqual(['home', 'tester', 'chart']);
    // With nothing open the chart is on screen as it is.
    expect(withChart([])).toEqual([]);
    expect(pageOf([])).toBeNull();
  });

  it('keeps a backtest and a scan while the user is elsewhere, and nothing else', () => {
    const opened = aliveWith([], ['home', 'tester']);
    expect(opened).toEqual(['home', 'tester']);
    expect(aliveWith(opened, withChart(['home', 'tester']))).toBe(opened);
    expect(aliveWith(opened, ['home'])).toEqual(['home', 'tester']);
    expect(aliveWith(opened, [])).toEqual(['tester']);
    expect(aliveWith(['tester'], ['alerts'])).toEqual(['tester', 'alerts']);
  });

  it('has a page for every panel of the desktop', () => {
    expect(new Set(MODULES.map((m) => phonePageOf(m.id))).size).toBe(MODULES.length);
    expect(phonePageOf('watchlist')).toBe('home');
  });
});

describe('neighbour', () => {
  const list = ['BTC', 'ETH', 'SOL'];
  it('goes round the list both ways', () => {
    expect(neighbour(list, 'BTC', 1)).toBe('ETH');
    expect(neighbour(list, 'SOL', 1)).toBe('BTC');
    expect(neighbour(list, 'BTC', -1)).toBe('SOL');
  });
  it('enters the list from a market outside it', () => {
    expect(neighbour(list, 'DOGE', 1)).toBe('BTC');
    expect(neighbour(list, null, -1)).toBe('SOL');
  });
  it('has nowhere to go in a list of one or none', () => {
    expect(neighbour(['BTC'], 'BTC', 1)).toBeNull();
    expect(neighbour([], 'BTC', 1)).toBeNull();
  });
});
