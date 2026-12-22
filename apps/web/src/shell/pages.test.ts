import { describe, expect, it, vi } from 'vitest';

import type { NamedLayout } from '../workspace/layoutBook.ts';
import { layoutLine } from './NewTabPage.tsx';
import { isPageModule, MAX_TABS, neighbourOf, pageOf, PAGES, pageTitle, readTabs, tabOf, withTab } from './pages.ts';
import { changedAt } from './PriceText.tsx';
import { withoutChart, type ShortcutActions } from './useShortcuts.ts';

const BTC = 'BTCUSDT@binance';
const ETH = 'ETHUSDT@binance';
const HOME = tabOf('home');
const HEATMAP = tabOf('heatmap');

describe('tabs', () => {
  it('names every page', () => {
    for (const page of PAGES) {
      expect(pageOf(tabOf(page))).toBe(page);
      expect(pageTitle(page)).not.toBe(page);
    }
    expect([pageOf(BTC), pageOf('page:nonsense'), pageOf('heatmap')]).toEqual([null, null, null]);
    expect([isPageModule('heatmap'), isPageModule('home'), isPageModule('watchlist')]).toEqual([true, false, false]);
  });

  it('reads the tabs of the last visit and drops what is neither a symbol nor a page', () => {
    expect(readTabs(JSON.stringify([BTC, HEATMAP, BTC, 'page:gone@x', 'page:gone', 'text', 7, null]))).toEqual([BTC, HEATMAP]);
    expect(readTabs(JSON.stringify(Array.from({ length: 40 }, (_, i) => `S${i}@x`)))).toHaveLength(MAX_TABS);
    for (const raw of [null, '', '{', '{}', '7']) expect(readTabs(raw)).toEqual([]);
  });

  it('puts what was opened from the new tab page in its place', () => {
    expect(withTab([BTC, HOME, ETH], HEATMAP, 'home')).toEqual([BTC, HEATMAP, ETH]);
    // Already open: the new tab page closes and that tab is shown.
    expect(withTab([BTC, HOME], BTC, 'home')).toEqual([BTC]);
    expect(withTab([BTC], HEATMAP, null)).toEqual([BTC, HEATMAP]);
    expect(withTab([BTC, HEATMAP], HOME, 'heatmap')).toEqual([BTC, HEATMAP, HOME]);
  });

  it('drops the oldest tab when there are too many', () => {
    const many = Array.from({ length: MAX_TABS }, (_, i) => `S${i}@x`);
    const next = withTab(many, BTC, null);
    expect(next).toHaveLength(MAX_TABS);
    expect([next[0], next.at(-1)]).toEqual(['S1@x', BTC]);
  });

  it('shows the tab that takes the place of a closed one', () => {
    expect(neighbourOf([BTC, HEATMAP, ETH], HEATMAP)).toBe(ETH);
    expect(neighbourOf([BTC, HEATMAP, ETH], ETH)).toBe(HEATMAP);
    expect(neighbourOf([BTC], BTC)).toBeNull();
  });
});

describe('price digits', () => {
  it('finds the first digit that moved', () => {
    expect(changedAt('57.575', '57.592')).toBe(4);
    expect(changedAt('57.575', '57.575')).toBe(6);
    expect(changedAt('99.9', '100.1')).toBe(0);
  });
});

describe('shortcuts on a page', () => {
  it('leaves the chart alone and keeps what works everywhere', () => {
    const called = vi.fn(() => true);
    const actions = new Proxy({} as ShortcutActions, { get: () => called, ownKeys: () => ['undo', 'tool', 'arrow', 'replay', 'palette'], getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }) });
    const page = withoutChart(actions) as unknown as Record<string, (...args: unknown[]) => unknown>;
    page.undo?.();
    page.tool?.('trendline');
    expect([page.arrow?.(1, 0), page.replay?.('play')]).toEqual([false, false]);
    expect(called).not.toHaveBeenCalled();
    page.palette?.();
    expect(called).toHaveBeenCalledOnce();
  });
});

describe('layout cards', () => {
  it('says what the main chart shows and when the layout was saved', () => {
    const layout = (instrument: string | null, active = 1) =>
      ({ id: 'a', name: 'Swing', starred: false, savedAt: new Date(2026, 11, 21, 12).getTime(), saved: { active, panes: [{ instrument: BTC, timeframe: '1m' }, { instrument, timeframe: '1h' }] } }) as unknown as NamedLayout;
    expect(layoutLine(layout(ETH))).toBe('ETHUSDT, 1h, Dec 21, 2026');
    expect(layoutLine(layout(null))).toBe('1h, Dec 21, 2026');
    expect(layoutLine(layout(ETH, 9))).toBe('BTCUSDT, 1m, Dec 21, 2026');
  });
});
