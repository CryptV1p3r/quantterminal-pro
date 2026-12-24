import { useCallback, useEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react';

import { cn } from './cn.ts';
import { onPhone } from './phone.ts';
import { inside, type Point } from './place.ts';
import { Dialog, DialogContent } from './primitives.tsx';

/** Where each window was left, for the next time it opens; forgotten with the page. */
const places = new Map<string, Point>();

interface SettingsWindowProps {
  title: string;
  /** Windows of one kind open where the last one of them was left. */
  kind: string;
  className: string;
  onClose: () => void;
  children: ReactNode;
  'data-testid': string;
  [data: `data-${string}`]: string | undefined;
}

/**
 * Settings whose changes show on the chart at once. The window is moved by its title bar and leaves
 * the chart in reach: it can be scrolled, zoomed and clicked while the window is open, which only its
 * own buttons and Escape close. On a phone it is a sheet like every other dialog.
 */
export function SettingsWindow({ title, kind, className, onClose, children, ...data }: SettingsWindowProps) {
  const [phone] = useState(onPhone);
  const [place, setPlace] = useState<Point | null>(() => (phone ? null : (places.get(kind) ?? null)));
  const [moving, setMoving] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const grip = useRef<{ x: number; y: number } | null>(null);

  const put = useCallback(
    (at: Point) => {
      const own = box.current;
      if (own === null) return;
      const next = inside(at, { width: own.offsetWidth, height: own.offsetHeight }, { width: window.innerWidth, height: window.innerHeight });
      places.set(kind, next);
      setPlace((was) => (was !== null && was.x === next.x && was.y === next.y ? was : next));
    },
    [kind],
  );

  // A smaller page or a longer section must not push the window over the edge.
  const placed = place !== null;
  useEffect(() => {
    const own = box.current;
    if (!placed || own === null) return undefined;
    const again = () => put(places.get(kind) ?? { x: 0, y: 0 });
    const watch = new ResizeObserver(again);
    watch.observe(own);
    window.addEventListener('resize', again);
    return () => {
      watch.disconnect();
      window.removeEventListener('resize', again);
    };
  }, [placed, kind, put]);

  const bar = phone
    ? undefined
    : {
        'data-testid': 'window-bar',
        className: cn('touch-none select-none', moving ? 'cursor-grabbing' : 'cursor-grab'),
        onPointerDown: (e: PointerEvent<HTMLDivElement>) => {
          const own = box.current;
          if (own === null || e.button !== 0 || (e.target instanceof Element && e.target.closest('button') !== null)) return;
          const { left, top } = own.getBoundingClientRect();
          grip.current = { x: e.clientX - left, y: e.clientY - top };
          e.currentTarget.setPointerCapture(e.pointerId);
          setMoving(true);
        },
        onPointerMove: (e: PointerEvent<HTMLDivElement>) => {
          if (grip.current !== null) put({ x: e.clientX - grip.current.x, y: e.clientY - grip.current.y });
        },
        onLostPointerCapture: () => {
          grip.current = null;
          setMoving(false);
        },
      };

  return (
    <Dialog open modal={phone} onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        ref={box}
        title={title}
        dim={false}
        bar={bar}
        className={cn(className, place !== null && 'translate-x-0')}
        style={place === null ? undefined : { left: place.x, top: place.y }}
        {...(phone ? {} : { 'data-floating': '', onInteractOutside: (e: Event) => e.preventDefault() })}
        {...data}
      >
        {children}
      </DialogContent>
    </Dialog>
  );
}
