import { useEffect, useRef, type RefObject } from 'react';

/**
 * Calls `paint` before every frame the browser draws, outside React: a book that changes a hundred
 * times a second is painted as often as the screen shows it and never re-renders a component.
 * `paint` returns early when nothing changed; hidden tabs get no frames and cost nothing.
 */
export function usePaint(paint: (nowMs: number) => void): void {
  const latest = useRef(paint);
  latest.current = paint;
  useEffect(() => {
    let frame = 0;
    const loop = (now: number) => {
      latest.current(now);
      frame = requestAnimationFrame(loop);
    };
    frame = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(frame);
  }, []);
}

/** Runs `onSize` when the element's box changes. */
export function useBox(ref: RefObject<HTMLElement | null>, onSize: (width: number, height: number) => void): void {
  const latest = useRef(onSize);
  latest.current = onSize;
  useEffect(() => {
    const element = ref.current;
    if (element === null) return undefined;
    const observer = new ResizeObserver(() => latest.current(element.clientWidth, element.clientHeight));
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
}
