/**
 * The tabs of the strip. A tab is a symbol (`BTCUSDT@binance`), shown on the chart, or a page
 * (`page:heatmap`) that takes the chart's place while the panels on the right stay.
 */

import { MODULES, type ModuleId } from './RightDock.tsx';

/** Panels that can also be a page. The watchlist, the order book and the object list belong beside a chart. */
const PAGE_MODULES = [
  'heatmap',
  'screener',
  'calendar',
  'seasonals',
  'fundamentals',
  'risk',
  'scripts',
  'orderflow',
  'alerts',
  'sessions',
  'collab',
  'social',
  'market',
  'workspace',
] as const satisfies readonly ModuleId[];
export type PageModule = (typeof PAGE_MODULES)[number];
/** `home` is the new tab page. */
export type PageId = 'home' | PageModule;
export const PAGES: readonly PageId[] = ['home', ...PAGE_MODULES];

export const isPageModule = (id: string): id is PageModule => (PAGE_MODULES as readonly string[]).includes(id);
const isPage = (id: string): id is PageId => id === 'home' || isPageModule(id);

export const tabOf = (page: PageId): string => `page:${page}`;
/** The page a tab shows, or `null` for a symbol's tab. */
export function pageOf(tab: string): PageId | null {
  const id = tab.startsWith('page:') ? tab.slice(5) : '';
  return isPage(id) ? id : null;
}

export const pageTitle = (page: PageId): string => (page === 'home' ? 'New tab' : (MODULES.find((m) => m.id === page)?.label ?? page));

export const MAX_TABS = 14;

/** Tabs kept from the last visit; anything that is neither a symbol nor a page is dropped. */
export function readTabs(raw: string | null): string[] {
  let stored: unknown;
  try {
    stored = JSON.parse(raw ?? '[]');
  } catch {
    return [];
  }
  if (!Array.isArray(stored)) return [];
  const known = stored.filter((x): x is string => typeof x === 'string' && (pageOf(x) !== null || (x.includes('@') && !x.startsWith('page:'))));
  return [...new Set(known)].slice(0, MAX_TABS);
}

/**
 * `tabs` with `tab` among them. It takes the place of the new tab page when that is what was
 * open, and the oldest tab goes when there are too many.
 */
export function withTab(tabs: readonly string[], tab: string, from: PageId | null): string[] {
  const home = tabOf('home');
  const replaces = from === 'home' && tab !== home && tabs.includes(home);
  if (tabs.includes(tab)) return replaces ? tabs.filter((t) => t !== home) : [...tabs];
  return replaces ? tabs.map((t) => (t === home ? tab : t)) : [...tabs, tab].slice(-MAX_TABS);
}

/** The tab to show once `closed` is gone: the one that takes its place, else the last. */
export function neighbourOf(tabs: readonly string[], closed: string): string | null {
  const rest = tabs.filter((t) => t !== closed);
  return rest[Math.min(tabs.indexOf(closed), rest.length - 1)] ?? null;
}
