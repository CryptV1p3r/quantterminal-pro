import { useEffect, type RefObject } from 'react';

/** Calls `onDismiss` on Escape or a press outside `refs` while `open`. */
export function useDismiss(open: boolean, onDismiss: () => void, refs: readonly RefObject<HTMLElement | null>[]): void {
  useEffect(() => {
    if (!open) return undefined;
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target !== null && refs.some((ref) => ref.current?.contains(target) === true)) return;
      onDismiss();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onDismiss();
    };
    document.addEventListener('pointerdown', onPointer, true);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [open, onDismiss, refs]);
}
