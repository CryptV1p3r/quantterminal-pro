/** The messages in the corner of the page: which are shown, and which of them stay. */

import type { ModuleId } from './RightDock.tsx';

export interface Toast {
  key: string;
  text: string;
  /** The panel a click opens; `null` for a plain notice. */
  panel: ModuleId | null;
  /** It stays until it is closed. */
  stays: boolean;
}

/** How many messages that stay are on screen at once; the older ones wait behind them. */
export const SHOWN_TOASTS = 3;
const KEPT_TOASTS = 50;

/** `list` with `toast` in it. One that passes takes the place of the last one that did; those that stay pile up, the same one only once. */
export function withToast(list: readonly Toast[], toast: Toast): readonly Toast[] {
  return [...list.filter((t) => t.stays && t.key !== toast.key), toast].slice(-KEPT_TOASTS);
}

export const withoutToast = (list: readonly Toast[], key: string): readonly Toast[] => list.filter((t) => t.key !== key);
