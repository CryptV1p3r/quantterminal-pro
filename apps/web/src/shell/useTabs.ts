import { useCallback, useEffect, useMemo, useState } from 'react';

import { neighbourOf, pageOf, readTabs, tabOf, withTab, type PageId } from './pages.ts';

const TABS_KEY = 'qt.shell.tabs';
const PAGE_KEY = 'qt.shell.page';

function stored(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function store(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Storage unavailable: the tabs last for this page.
  }
}

export interface Tabs {
  tabs: readonly string[];
  /** The page on screen; `null` shows the chart. */
  page: PageId | null;
  /** The tab that is open. */
  active: string | null;
  openPage: (page: PageId) => void;
  /** Leaves the page for the chart, which shows `instrument` or stays as it is. */
  toChart: (instrument?: string) => void;
  /** Closes the page's tab and shows the chart: the page moves to the side panel. */
  leavePage: () => void;
  /** `chart` puts a symbol on the chart when the tab, or the one taking its place, is a symbol's. */
  select: (tab: string, chart: (instrument: string) => void) => void;
  close: (tab: string, chart: (instrument: string) => void) => void;
}

/** The tab strip's state, kept across reloads. `instrument` is what the active chart shows. */
export function useTabs(instrument: string | null): Tabs {
  const [tabs, setTabs] = useState(() => readTabs(stored(TABS_KEY)));
  const [page, setPage] = useState<PageId | null>(() => {
    const last = pageOf(stored(PAGE_KEY) ?? '');
    return last !== null && readTabs(stored(TABS_KEY)).includes(tabOf(last)) ? last : null;
  });
  useEffect(() => store(TABS_KEY, JSON.stringify(tabs)), [tabs]);
  useEffect(() => store(PAGE_KEY, page === null ? '' : tabOf(page)), [page]);
  // Whatever put a symbol on the chart (a layout, a synced pane, an alert), it has a tab.
  useEffect(() => {
    if (instrument !== null) setTabs((t) => withTab(t, instrument, null));
  }, [instrument]);

  const openPage = useCallback(
    (next: PageId) => {
      setTabs((t) => withTab(t, tabOf(next), page));
      setPage(next);
    },
    [page],
  );
  const toChart = useCallback(
    (shown?: string) => {
      const tab = shown ?? instrument;
      setTabs((t) => (tab === null ? t.filter((x) => page !== 'home' || x !== tabOf('home')) : withTab(t, tab, page)));
      setPage(null);
    },
    [page, instrument],
  );
  const leavePage = useCallback(() => {
    setTabs((t) => {
      const rest = page === null ? t : t.filter((x) => x !== tabOf(page));
      return instrument === null ? [...rest] : withTab(rest, instrument, null);
    });
    setPage(null);
  }, [page, instrument]);
  const active = page === null ? instrument : tabOf(page);
  const select = useCallback((tab: string, chart: (instrument: string) => void) => {
    const next = pageOf(tab);
    setPage(next);
    if (next === null) chart(tab);
  }, []);
  const close = useCallback(
    (tab: string, chart: (instrument: string) => void) => {
      const next = neighbourOf(tabs, tab);
      setTabs((t) => t.filter((x) => x !== tab));
      if (tab !== active) return;
      if (next !== null) select(next, chart);
      else if (page === null || instrument === null) {
        // The last tab: an empty strip would leave nothing to click.
        setTabs([tabOf('home')]);
        setPage('home');
      } else {
        setTabs([instrument]);
        setPage(null);
      }
    },
    [tabs, active, page, instrument, select],
  );
  return useMemo(() => ({ tabs, page, active, openPage, toChart, leavePage, select, close }), [tabs, page, active, openPage, toChart, leavePage, select, close]);
}
