/**
 * What lies over the chart on a phone. Pages cover it one on top of the other, so going back leads
 * to the page something was opened from and, in the end, to the chart. A page can also send the
 * user to the chart (a symbol of the watchlist, a trade of a backtest): then the chart lies on top
 * of it, and closing the chart leads back there.
 */

import type { ModuleId } from '../shell/RightDock.tsx';

/** `home` is the watchlist. The rest are the panels of the desktop, each over the whole screen. */
export type PhonePage = 'home' | 'details' | 'data' | 'account' | 'tester' | 'agent' | 'trade' | Exclude<ModuleId, 'watchlist'>;
/** Sheets that come up from the bottom edge, over the chart or a page. */
export type PhoneSheet = 'interval' | 'tools' | 'draw' | 'type' | 'compare' | 'grid' | 'layouts';

/** Pages of the bar at the bottom: they take each other's place instead of piling up. */
export const TAB_PAGES = ['home', 'heatmap', 'alerts'] as const satisfies readonly PhonePage[];
export type TabPage = (typeof TAB_PAGES)[number];
export const isTabPage = (page: PhonePage): page is TabPage => (TAB_PAGES as readonly PhonePage[]).includes(page);

/** The page for a panel of the desktop. */
export const phonePageOf = (id: ModuleId): PhonePage => (id === 'watchlist' ? 'home' : id);

/** The things lying on the chart, the topmost last. `chart` is the chart itself, put over the pages before it. */
export type Pile = readonly (PhonePage | 'chart')[];

/** `pages` with `page` on top: home starts over, and a page that is open already comes back instead of twice. */
export function withPage(pages: Pile, page: PhonePage): Pile {
  if (page === 'home') return ['home'];
  const at = pages.indexOf(page);
  return at < 0 ? [...pages, page] : pages.slice(0, at + 1);
}

/** The pages after a tap in the bar at the bottom: one tab over the watchlist. */
export const withTabPage = (page: TabPage): Pile => (page === 'home' ? ['home'] : ['home', page]);

/** `pages` with the chart over them; with no page open it is on screen anyway. */
export function withChart(pages: Pile): Pile {
  const rest = pages.filter((p) => p !== 'chart');
  return rest.length === 0 ? rest : [...rest, 'chart'];
}

/** The page on screen, or `null` for the chart. */
export function pageOf(pages: Pile): PhonePage | null {
  const top = pages.at(-1);
  return top === undefined || top === 'chart' ? null : top;
}

/**
 * Pages that keep their state once opened, wherever the user goes from them: a backtest or a scan
 * is looked at on the chart, and its figures have to be there afterwards.
 */
const KEPT: ReadonlySet<PhonePage> = new Set<PhonePage>(['tester', 'agent', 'screener']);

/** What stays alive, on screen or not, after `alive` when `pages` lie on the chart. */
export function aliveWith(alive: readonly PhonePage[], pages: Pile): readonly PhonePage[] {
  const open = pages.filter((p) => p !== 'chart');
  const next = [...alive.filter((p) => KEPT.has(p) || open.includes(p)), ...open.filter((p) => !alive.includes(p))];
  return next.length === alive.length && next.every((p, i) => p === alive[i]) ? alive : next;
}

/** The instrument `step` places after `current` in `list`, round the ends; `null` when there is no other. */
export function neighbour(list: readonly string[], current: string | null, step: 1 | -1): string | null {
  const at = current === null ? -1 : list.indexOf(current);
  if (at < 0) return (step === 1 ? list[0] : list.at(-1)) ?? null;
  const next = list[(at + step + list.length) % list.length];
  return next === undefined || next === current ? null : next;
}
