import { BellRing, X } from 'lucide-react';

import { SHOWN_TOASTS, type Toast } from './toasts.ts';

export const TOAST = 'animate-pop-in pointer-events-auto flex max-w-full items-center gap-2 rounded-lg bg-edge-strong px-3 py-2 text-left text-[13.5px] text-ink shadow-[0_8px_24px_rgb(0_0_0/0.45)] hover:bg-panel-hover';

interface ToastsProps {
  toasts: readonly Toast[];
  onOpen: (toast: Toast) => void;
  onClose: (toast: Toast) => void;
  onCloseAll: () => void;
}

/** Messages of alerts and notices, the newest at the bottom. */
export function Toasts({ toasts, onOpen, onClose, onCloseAll }: ToastsProps) {
  const shown = toasts.slice(-SHOWN_TOASTS);
  return (
    <>
      {toasts.length > 1 && (
        <button type="button" data-testid="toasts-clear" className="pointer-events-auto rounded-lg bg-edge-strong px-2.5 py-1 text-[13px] text-ink-muted hover:bg-panel-hover hover:text-ink" onClick={onCloseAll}>
          {toasts.length > shown.length ? `Close all ${toasts.length}` : 'Close all'}
        </button>
      )}
      {shown.map((toast) => (
        <div key={toast.key} data-testid={toast.stays ? 'kept-toast' : undefined} className="pointer-events-none flex max-w-full items-stretch gap-1">
          <button type="button" data-testid="alert-toast" data-panel={toast.panel ?? ''} className={`${TOAST} min-w-0`} onClick={() => onOpen(toast)}>
            {toast.panel !== null && <BellRing className="size-4 shrink-0 text-accent" strokeWidth={1.75} />}
            <span className="truncate">{toast.text}</span>
          </button>
          {toast.stays && (
            <button type="button" data-testid="toast-close" aria-label="Close" title="Close" className="pointer-events-auto grid w-9 shrink-0 place-items-center rounded-lg bg-edge-strong text-ink-muted shadow-[0_8px_24px_rgb(0_0_0/0.45)] hover:bg-panel-hover hover:text-ink phone:w-11" onClick={() => onClose(toast)}>
              <X className="size-4" />
            </button>
          )}
        </div>
      ))}
    </>
  );
}
