/**
 * Whether to show the mobile workstation: phones and narrow touch screens, or `?mobile=1`
 * (`?mobile=0` forces the desktop layout). Follows rotation and window resizes.
 */

import { useEffect, useState } from 'react';

const QUERY = '(max-width: 767px), (pointer: coarse) and (max-width: 1024px)';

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
  return mobile;
}
