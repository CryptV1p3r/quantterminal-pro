/** Small dialogs the keyboard opens: a date to go to, an interval to switch to, and the list of shortcuts. */

import { isValidTimeframe, timeframeDurationMs } from '@quantterminal/sdk';
import { useState } from 'react';

import { Dialog, DialogContent } from '../ui/primitives.tsx';
import { FIELD } from '../ui/style.tsx';
import { cn } from '../ui/cn.ts';
import { localInput, zonedTime } from './zonedTime.ts';

const PRIMARY = 'h-9 rounded-md bg-ink px-3.5 text-[14px] font-medium text-canvas hover:bg-accent-strong disabled:opacity-40';

interface GoToDialogProps {
  timeZone: string;
  /** First and newest bar on the chart. */
  from: number;
  to: number;
  onGo: (time: number) => void;
  onClose: () => void;
}

export function GoToDialog({ timeZone, from, to, onGo, onClose }: GoToDialogProps) {
  const [value, setValue] = useState(() => localInput(to, timeZone));
  const time = zonedTime(value, timeZone);
  const outside = time !== null && (time < from || time > to);
  const go = () => {
    if (time === null) return;
    onGo(Math.min(to, Math.max(from, time)));
    onClose();
  };
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent title="Go to a date" dim={false} data-testid="go-to-dialog" className="w-[min(340px,calc(100vw-2rem))]">
        <form
          className="flex flex-col gap-2 px-4 pb-4"
          onSubmit={(e) => {
            e.preventDefault();
            go();
          }}
        >
          <div className="flex gap-2">
            <input type="datetime-local" aria-label="Date and time" data-testid="go-to-input" autoFocus className={cn(FIELD, 'tnum h-9 min-w-0 flex-1')} value={value} min={localInput(from, timeZone)} max={localInput(to, timeZone)} onChange={(e) => setValue(e.target.value)} />
            <button type="submit" data-testid="go-to-submit" className={PRIMARY} disabled={time === null}>
              Go
            </button>
          </div>
          <p className="text-[13px] text-ink-muted">
            {outside ? 'That is outside the loaded bars, so the chart goes to the nearest one.' : `Bars run from ${localInput(from, timeZone).replace('T', ' ')} to ${localInput(to, timeZone).replace('T', ' ')} (${timeZone.replaceAll('_', ' ')}).`}
          </p>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** What someone typed as a timeframe: `15` is minutes, `4h`, `1D`, `2W`, `1M` (months). `null` when it is not one. */
export function readInterval(text: string): string | null {
  const m = /^(\d{1,4})\s*([smhdw]|min|M)?$/i.exec(text.trim());
  if (m === null) return null;
  const count = Number(m[1]);
  const raw = m[2] ?? 'm';
  const unit = raw === 'M' ? 'M' : raw.toLowerCase() === 'min' ? 'm' : raw.toLowerCase();
  // Whole hours and days are written in the larger unit, the way stored series are named.
  let tf = `${count}${unit}`;
  if (unit === 'm' && count > 0 && count % 1440 === 0) tf = `${count / 1440}d`;
  else if (unit === 'm' && count > 0 && count % 60 === 0) tf = `${count / 60}h`;
  else if (unit === 'h' && count > 0 && count % 24 === 0) tf = `${count / 24}d`;
  return isValidTimeframe(tf) ? tf : null;
}

interface IntervalDialogProps {
  /** The digit that opened it. */
  initial: string;
  /** Whether the active chart can show this interval. */
  available: (tf: string) => boolean;
  onPick: (tf: string) => void;
  onClose: () => void;
}

const UNITS: Record<string, string> = { s: 'second', m: 'minute', h: 'hour', d: 'day', w: 'week', M: 'month' };
/** `45m` → `45 minutes`. */
export function intervalName(tf: string): string {
  const unit = UNITS[tf.at(-1) ?? ''] ?? '';
  const count = Number(tf.slice(0, -1));
  return `${count} ${unit}${count === 1 ? '' : 's'}`;
}

export function IntervalDialog({ initial, available, onPick, onClose }: IntervalDialogProps) {
  const [text, setText] = useState(initial);
  const tf = readInterval(text);
  const ok = tf !== null && available(tf);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent title="Change interval" dim={false} data-testid="interval-dialog" className="w-[min(280px,calc(100vw-2rem))]">
        <form
          className="flex flex-col gap-2 px-4 pb-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (!ok) return;
            onPick(tf);
            onClose();
          }}
        >
          <input
            aria-label="Interval"
            data-testid="interval-input"
            // The dialog exists to take typing at once, with the cursor after the digit that opened it.
            autoFocus
            onFocus={(e) => e.currentTarget.setSelectionRange(text.length, text.length)}
            placeholder="15, 4h, 1D"
            className={cn(FIELD, 'tnum h-11 text-center text-[20px]')}
            value={text}
            maxLength={8}
            onChange={(e) => setText(e.target.value)}
          />
          <p data-testid="interval-hint" className="text-center text-[13px] text-ink-muted">
            {tf === null ? 'A number is minutes; add h, D, W or M for longer ones.' : ok ? intervalName(tf) : `This chart has no bars to build ${intervalName(tf)} from.`}
          </p>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Shorter first; `null` durations (unknown units) last. */
export const byDuration = (a: string, b: string): number => (timeframeDurationMs(a) ?? Number.POSITIVE_INFINITY) - (timeframeDurationMs(b) ?? Number.POSITIVE_INFINITY);

const SHORTCUTS: readonly { title: string; keys: readonly [string, string][] }[] = [
  {
    title: 'Chart',
    keys: [
      ['A letter', 'Search a symbol'],
      ['A digit', 'Change the interval'],
      ['/', 'Indicators'],
      ['← →', 'Move by a bar'],
      ['Ctrl + ← →', 'Move by a screen'],
      ['Ctrl + ↑ ↓', 'Zoom in or out'],
      ['Alt+Shift+→', 'Newest bar'],
      ['Alt+R', 'Reset the chart view'],
      ['Alt+G', 'Go to a date'],
      ['Alt+Enter', 'Maximize the chart'],
      ['Alt+I', 'Invert the price scale'],
      ['Alt+L', 'Logarithmic scale'],
      ['Alt+P', 'Percent scale'],
    ],
  },
  {
    title: 'Drawings',
    keys: [
      ['Alt+T', 'Trend line'],
      ['Alt+H', 'Horizontal line'],
      ['Alt+J', 'Horizontal ray'],
      ['Alt+V', 'Vertical line'],
      ['Alt+C', 'Cross line'],
      ['Alt+F', 'Fibonacci retracement'],
      ['Alt+B', 'Brush'],
      ['Alt+Shift+R', 'Rectangle'],
      ['Shift+click', 'Measure'],
      ['Shift', 'Keep a line at 45° steps'],
      ['Arrow keys', 'Move the selected drawing'],
      ['Ctrl+C, Ctrl+V', 'Copy and paste a drawing'],
      ['Ctrl+Alt+H', 'Hide or show all drawings'],
      ['Del', 'Remove the selected drawing'],
    ],
  },
  {
    title: 'Workstation',
    keys: [
      ['Ctrl+K', 'Command palette'],
      ['Ctrl+Z, Ctrl+Y', 'Undo and redo'],
      ['Ctrl+S', 'Save the layout'],
      ['Alt+A', 'New price alert'],
      ['Alt+W', 'Watchlist'],
      ['Ctrl+Alt+S', 'Save the chart as an image'],
      ['Shift+↓', 'Play or pause a replay'],
      ['Shift+← →', 'Step a replay back or forward'],
      ['Shift+F', 'Full screen'],
      ['? or Ctrl+/', 'This list'],
    ],
  },
];

export function ShortcutsDialog({ onClose }: { onClose: () => void }) {
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent title="Keyboard shortcuts" data-testid="shortcuts-dialog" className="w-[min(860px,calc(100vw-2rem))]">
        <div className="grid grid-cols-1 gap-x-8 gap-y-5 overflow-y-auto px-4 pt-1 pb-5 min-[720px]:grid-cols-3">
          {SHORTCUTS.map((group) => (
            <section key={group.title}>
              <h3 className="pb-1.5 text-[14px] font-medium text-ink">{group.title}</h3>
              <dl className="text-[13.5px]">
                {group.keys.map(([keys, what]) => (
                  <div key={keys} className="flex min-h-7 items-center gap-3">
                    <dt className="flex-1 text-ink-muted">{what}</dt>
                    <dd className="whitespace-nowrap text-ink">{keys}</dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}
