import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { aliveWith, pageOf, withChart, withPage, withTabPage, type PhonePage, type PhoneSheet, type Pile, type TabPage } from './phonePages.ts';

export interface Phone {
  /** The page on screen; `null` shows the chart. */
  page: PhonePage | null;
  /** Pages that exist, on screen or not. */
  alive: readonly PhonePage[];
  /** The page that closing the chart leads back to, if one sent the user there. */
  behind: PhonePage | null;
  /** How many steps back there are. */
  depth: number;
  sheet: PhoneSheet | null;
  setSheet: (sheet: PhoneSheet | null) => void;
  open: (page: PhonePage) => void;
  /** Shows a page of the bar at the bottom. */
  tab: (page: TabPage) => void;
  /** Closes what is on top: a page, or the chart where it lies over one. */
  back: () => void;
  /** Shows the chart. The pages that were open wait behind it. */
  toChart: () => void;
}

const NONE = { pages: [] as Pile, alive: [] as readonly PhonePage[] };

export function usePhone(): Phone {
  const [{ pages, alive }, setOpen] = useState(NONE);
  const [sheet, setSheet] = useState<PhoneSheet | null>(null);
  const change = useCallback((next: (pages: Pile) => Pile) => {
    setOpen((now) => {
      const to = next(now.pages);
      return { pages: to, alive: aliveWith(now.alive, to) };
    });
  }, []);
  const show = useCallback(
    (next: (pages: Pile) => Pile) => {
      setSheet(null);
      change(next);
    },
    [change],
  );
  const open = useCallback((page: PhonePage) => show((p) => withPage(p, page)), [show]);
  const tab = useCallback((page: TabPage) => show(() => withTabPage(page)), [show]);
  const toChart = useCallback(() => show(withChart), [show]);
  const back = useCallback(() => change((p) => p.slice(0, -1)), [change]);
  return useMemo(() => {
    const page = pageOf(pages);
    return { page, alive, behind: page === null ? pageOf(pages.slice(0, -1)) : null, depth: pages.length, sheet, setSheet, open, tab, back, toChart };
  }, [pages, alive, sheet, open, tab, back, toChart]);
}

/** How many of this hook's entries lie under the browser's current one. */
function depthInHistory(): number {
  const state = window.history.state as { over?: unknown } | null;
  return typeof state?.over === 'number' ? state.over : 0;
}

/**
 * The phone's back button and back gesture close what is open instead of leaving the app. The
 * browser's history holds one entry for each of the `depth` things over the chart: going back
 * takes one away and calls `onBack`, and closing something on screen takes its entry away.
 */
export function useBackButton(depth: number, onBack: () => void): void {
  const latest = useRef({ depth, onBack });
  latest.current = { depth, onBack };
  /** Set while the page itself goes back, so that nobody takes it for the button. */
  const own = useRef(false);

  const align = useRef(() => {
    const at = depthInHistory();
    const wanted = latest.current.depth;
    // A step back is under way: its event brings this here again.
    if (own.current) return;
    for (let over = at + 1; over <= wanted; over += 1) window.history.pushState({ over }, '');
    if (at > wanted) {
      own.current = true;
      window.history.go(wanted - at);
    }
  });
  useEffect(() => {
    const onPop = () => {
      const mine = own.current;
      own.current = false;
      if (!mine && depthInHistory() < latest.current.depth) latest.current.onBack();
      else align.current();
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  // After a reload the entries of the page before are still there, over nothing.
  useEffect(() => align.current(), [depth]);
}
