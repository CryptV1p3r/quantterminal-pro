import { useRef, type MouseEvent, type PointerEvent } from 'react';

/** How long a finger rests before it counts as holding. */
export const LONG_PRESS_MS = 450;
/** A finger that travels farther is scrolling. */
const SLIP_PX = 10;

/** Handlers for a button with one action for a tap and another for holding it. */
export function useLongPress(onTap: () => void, onHold: () => void) {
  const press = useRef<{ x: number; y: number; timer: number } | null>(null);
  const held = useRef(false);
  const stop = () => {
    if (press.current !== null) window.clearTimeout(press.current.timer);
    press.current = null;
  };
  return {
    onPointerDown: (e: PointerEvent) => {
      stop();
      held.current = false;
      const timer = window.setTimeout(() => {
        press.current = null;
        held.current = true;
        onHold();
      }, LONG_PRESS_MS);
      press.current = { x: e.clientX, y: e.clientY, timer };
    },
    onPointerMove: (e: PointerEvent) => {
      const from = press.current;
      if (from !== null && Math.hypot(e.clientX - from.x, e.clientY - from.y) > SLIP_PX) stop();
    },
    onPointerUp: stop,
    onPointerCancel: stop,
    onPointerLeave: stop,
    // Android answers a held finger with a context menu of its own.
    onContextMenu: (e: MouseEvent) => e.preventDefault(),
    onClick: () => {
      // The finger that held lifts as a click.
      if (held.current) held.current = false;
      else onTap();
    },
  };
}
