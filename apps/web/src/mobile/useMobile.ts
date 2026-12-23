/**
 * Whether to show the phone layout: phones and narrow touch screens, or `?mobile=1`
 * (`?mobile=0` forces the desktop layout). Follows rotation and window resizes, and marks the page
 * (`<html data-phone>`) for the `phone:` styles of what both layouts share.
 */

import { useEffect, useLayoutEffect, useState } from 'react';

import { PALETTE } from '../ui/palette.ts';

const QUERY = '(max-width: 767px), (pointer: coarse) and (max-width: 1024px)';

/** The colour the system gives the bar above the page: the desktop's tab strip, or the black of a phone's pages. */
function colorSystemBar(mobile: boolean): void {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta === null) return;
  meta.dataset.desktop ??= meta.content;
  meta.content = mobile ? PALETTE.canvas : meta.dataset.desktop;
}

function forced(): boolean | null {
  if (typeof window === 'undefined') return null;
  const flag = new URLSearchParams(window.location.search).get('mobile');
  return flag === '1' ? true : flag === '0' ? false : null;
}

export function useMobile(): boolean {
  const [mobile, setMobile] = useState(() => forced() ?? (typeof window !== 'undefined' && window.matchMedia(QUERY).matches));
  useEffect(() => {
    if (forced() !== null) return undefined;
    const media = window.matchMedia(QUERY);
    const update = () => setMobile(media.matches);
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  useLayoutEffect(() => {
    document.documentElement.toggleAttribute('data-phone', mobile);
    colorSystemBar(mobile);
  }, [mobile]);
  // Safari lays its keyboard over the page instead of resizing it, as other browsers do here.
  useEffect(() => {
    const view = window.visualViewport;
    if (!mobile || view === null) return undefined;
    const root = document.documentElement;
    const measure = () => root.style.setProperty('--keyboard', `${Math.max(0, Math.round(window.innerHeight - view.height - view.offsetTop))}px`);
    measure();
    view.addEventListener('resize', measure);
    view.addEventListener('scroll', measure);
    return () => {
      view.removeEventListener('resize', measure);
      view.removeEventListener('scroll', measure);
      root.style.removeProperty('--keyboard');
    };
  }, [mobile]);
  return mobile;
}
