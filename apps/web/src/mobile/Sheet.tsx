import { Dialog } from 'radix-ui';
import { useRef, type ReactNode } from 'react';

import { cn } from '../ui/cn.ts';

/** Letting go this far down closes the sheet. */
const CLOSE_PX = 90;

interface SheetProps {
  title: string;
  /** The title is read out only, for a sheet whose contents have headings of their own. */
  hideTitle?: boolean;
  testId: string;
  onClose: () => void;
  /** Buttons at the right end of the title. */
  actions?: ReactNode;
  /** Stays at the bottom while the rest scrolls. */
  footer?: ReactNode;
  children: ReactNode;
}

/** A sheet that comes up from the bottom edge. Its handle pulls it down again; so do a tap outside and the back button. */
export function Sheet({ title, hideTitle = false, testId, onClose, actions, footer, children }: SheetProps) {
  const sheet = useRef<HTMLDivElement>(null);
  const pull = useRef<number | null>(null);
  const move = (y: number, settle = false) => {
    if (sheet.current === null) return;
    sheet.current.style.transition = settle ? 'transform 160ms ease-out' : 'none';
    sheet.current.style.transform = y === 0 ? '' : `translateY(${y}px)`;
  };
  return (
    <Dialog.Root open onOpenChange={(open) => !open && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[55] animate-fade-in bg-black/55" />
        <Dialog.Content
          ref={sheet}
          data-testid={testId}
          aria-describedby={undefined}
          className="fixed inset-x-0 bottom-0 z-[55] mx-auto flex max-h-[calc(100dvh-env(safe-area-inset-top)-24px)] w-full max-w-[640px] animate-slide-up flex-col rounded-t-[20px] bg-panel-raised text-ink outline-none"
          // Opening a sheet is not a reason to bring up the keyboard or to light up its first button.
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            sheet.current?.focus();
          }}
        >
          <div
            data-testid="sheet-handle"
            className="shrink-0 cursor-grab touch-none pt-2.5"
            onPointerDown={(e) => {
              if ((e.target as Element).closest('button') !== null) return;
              pull.current = e.clientY;
              e.currentTarget.setPointerCapture(e.pointerId);
            }}
            onPointerMove={(e) => pull.current !== null && move(Math.max(0, e.clientY - pull.current))}
            onPointerUp={(e) => {
              const from = pull.current;
              pull.current = null;
              if (from === null) return;
              if (e.clientY - from > CLOSE_PX) onClose();
              else move(0, true);
            }}
            onPointerCancel={() => {
              pull.current = null;
              move(0, true);
            }}
          >
            <span aria-hidden="true" className="mx-auto block h-1 w-9 rounded-full bg-edge-strong" />
            <div className={cn('flex min-h-[52px] items-center gap-1 pt-1 pr-2 pl-5', hideTitle && 'sr-only')}>
              <Dialog.Title className="flex-1 text-[20px] font-semibold">{title}</Dialog.Title>
              {actions}
            </div>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain" style={{ paddingBottom: footer === undefined ? 'calc(20px + env(safe-area-inset-bottom))' : 12 }}>
            {children}
          </div>
          {footer !== undefined && (
            <div className="shrink-0 border-t border-edge-strong/60 px-4 pt-3" style={{ paddingBottom: 'calc(12px + env(safe-area-inset-bottom))' }}>
              {footer}
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

const CHIP = 'flex h-[48px] min-w-[62px] shrink-0 items-center justify-center rounded-2xl px-3.5 text-[16px] text-ink disabled:text-ink-faint';

/** A choice in a sheet: white when it is the one in use. */
export const chip = (chosen: boolean): string => cn(CHIP, chosen ? 'bg-ink text-canvas' : 'bg-panel-raised active:bg-panel-hover disabled:bg-panel-raised/50');

/** Chips in one line that scrolls sideways, to the edges of the screen. */
export function ChipRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div role="group" aria-label={label} className="no-scrollbar flex gap-2 overflow-x-auto overscroll-x-contain px-5">
      {children}
    </div>
  );
}

/** The name of a group of choices. */
export function GroupLabel({ children }: { children: ReactNode }) {
  return <h3 className="px-5 pt-4 pb-2 text-[14px] text-ink-muted">{children}</h3>;
}

/** An on/off switch with what it does beside it. */
export function SwitchRow({ label, note, testId, on, onChange }: { label: string; note?: string; testId: string; on: boolean; onChange: (on: boolean) => void }) {
  return (
    <button type="button" role="switch" aria-checked={on} data-testid={testId} className="flex min-h-[52px] w-full items-center gap-4 px-5 text-left active:bg-panel-hover" onClick={() => onChange(!on)}>
      <span className="min-w-0 flex-1">
        <span className="block text-[16px] text-ink">{label}</span>
        {note !== undefined && <span className="block text-[13px] text-ink-muted">{note}</span>}
      </span>
      <Switch on={on} />
    </button>
  );
}

export function Switch({ on }: { on: boolean }) {
  return (
    <span aria-hidden="true" className={cn('relative h-6 w-10 shrink-0 rounded-full transition-colors', on ? 'bg-ink' : 'bg-edge-strong')}>
      <span className={cn('absolute top-1 size-4 rounded-full transition-[left]', on ? 'left-5 bg-canvas' : 'left-1 bg-ink')} />
    </span>
  );
}
