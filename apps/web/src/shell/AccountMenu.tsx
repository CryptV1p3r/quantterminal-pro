/**
 * The top bar's OMS menu: the one place the workstation signs in to the OMS (address and token),
 * the connection state every server-backed panel shares (Connected, Paper, Offline), and a few
 * workstation-wide actions (command palette, full screen, keyboard shortcuts).
 */

import { ChevronDown, Command, Keyboard, LogOut, Maximize, Minimize, RefreshCw } from 'lucide-react';
import { useEffect, useState } from 'react';

import { OmsSignInForm } from '../oms/SignInForm.tsx';
import { sessionLabel, useOms, useOnline } from '../oms/session.tsx';
import { cn } from '../ui/cn.ts';
import { Dialog, DialogContent, Popover, PopoverContent, PopoverTrigger } from '../ui/primitives.tsx';

const DOT: Record<ReturnType<typeof sessionLabel>['tone'], string> = {
  off: 'bg-ink-faint',
  busy: 'bg-accent animate-pulse',
  ok: 'bg-up',
  paper: 'bg-accent',
  down: 'bg-warn',
};

const ROW = 'flex h-8 w-full items-center gap-2.5 rounded px-2 text-left text-[13px] text-ink hover:bg-panel-hover [&_svg]:size-4 [&_svg]:text-ink-muted';

/** Shortcuts the workstation handles (App's key handler and the drawing rail). */
const SHORTCUTS: readonly {
  group: string;
  rows: readonly [string, string][];
}[] = [
  {
    group: 'Workstation',
    rows: [
      ['Command palette', 'Ctrl K'],
      ['Undo', 'Ctrl Z'],
      ['Redo', 'Ctrl Y  or  Ctrl Shift Z'],
    ],
  },
  {
    group: 'Drawing',
    rows: [
      ['Trend line', 'Alt T'],
      ['Horizontal line', 'Alt H'],
      ['Vertical line', 'Alt V'],
      ['Fibonacci retracement', 'Alt F'],
      ['Brush', 'Alt B'],
      ['Delete the selected drawing', 'Delete'],
      ['Drop the tool or the selection', 'Esc'],
    ],
  },
];

function useFullscreen(): [boolean, () => void] {
  const [on, setOn] = useState(() => typeof document !== 'undefined' && document.fullscreenElement !== null);
  useEffect(() => {
    const sync = () => setOn(document.fullscreenElement !== null);
    document.addEventListener('fullscreenchange', sync);
    return () => document.removeEventListener('fullscreenchange', sync);
  }, []);
  const toggle = () => {
    if (document.fullscreenElement !== null) void document.exitFullscreen().catch(() => undefined);
    else void document.documentElement.requestFullscreen?.().catch(() => undefined);
  };
  return [on, toggle];
}

function Kbd({ children }: { children: string }) {
  return <kbd className="ml-auto font-sans text-[11px] whitespace-pre text-ink-faint">{children}</kbd>;
}

export function AccountMenu({ open, onOpenChange, onPalette }: { open: boolean; onOpenChange: (open: boolean) => void; onPalette: () => void }) {
  const { session } = useOms();
  const online = useOnline();
  const label = sessionLabel(session, online);
  const [fullscreen, toggleFullscreen] = useFullscreen();
  const [shortcuts, setShortcuts] = useState(false);
  const signedIn = session.me !== null && session.connection.token !== '';
  const venues = session.venues;

  return (
    <>
      <Popover open={open} onOpenChange={onOpenChange}>
        <PopoverTrigger asChild>
          <button
            type="button"
            data-testid="oms-menu"
            data-status={session.status}
            aria-label={`OMS: ${label.text}`}
            className={cn(
              'flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-[12px] font-medium hover:bg-panel-hover aria-expanded:bg-panel-hover',
              label.tone === 'off' ? 'border-panel-edge text-ink-muted' : 'border-edge-strong text-ink',
            )}
          >
            <span className={cn('size-1.5 rounded-full', DOT[label.tone])} />
            <span data-testid="oms-state">{label.text}</span>
            <ChevronDown className="size-3 text-ink-faint" />
          </button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-[308px] p-0" data-testid="oms-panel">
          <div className="border-b border-panel-edge p-3">
            <div className="mb-2 flex items-center gap-2">
              <h3 className="text-[13px] font-semibold text-ink">OMS connection</h3>
              <span className={cn('size-1.5 rounded-full', DOT[label.tone])} />
              <span className="text-[12px] text-ink-muted">{label.tone === 'off' ? 'Not signed in' : label.text}</span>
            </div>
            {signedIn ? (
              <div className="flex flex-col gap-2 text-[12px]">
                <p data-testid="oms-me" className="text-ink">
                  Signed in as <span className="font-semibold">{session.me?.name}</span>
                  {session.me?.admin === true && <span className="ml-1.5 rounded bg-panel-hover px-1 py-px text-[10px] text-ink-muted">admin</span>}
                </p>
                <dl className="grid grid-cols-[64px_1fr] gap-x-2 gap-y-1 text-ink-muted">
                  <dt className="text-ink-faint">Address</dt>
                  <dd className="truncate font-mono text-[11px]" title={session.connection.url}>
                    {session.connection.url}
                  </dd>
                  <dt className="text-ink-faint">Venues</dt>
                  <dd data-testid="oms-venues" className="truncate" title={venues?.all.join(', ') ?? ''}>
                    {venues === null ? 'Not reported' : venues.all.length === 0 ? 'None' : venues.all.join(', ')}
                  </dd>
                  {session.me !== null && session.me.accounts.length > 0 && (
                    <>
                      <dt className="text-ink-faint">Accounts</dt>
                      <dd className="truncate" title={session.me.accounts.join(', ')}>
                        {session.me.accounts.join(', ')}
                      </dd>
                    </>
                  )}
                </dl>
                {session.error !== null && (
                  <p data-testid="oms-error" role="alert" className="text-down">
                    {session.error}
                  </p>
                )}
                <div className="mt-1 flex gap-2">
                  <button
                    type="button"
                    data-testid="oms-refresh"
                    className="flex h-7 flex-1 items-center justify-center gap-1.5 rounded-md border border-panel-edge text-ink hover:bg-panel-hover"
                    onClick={() => void session.refresh()}
                  >
                    <RefreshCw className="size-3.5 text-ink-muted" />
                    Check again
                  </button>
                  <button
                    type="button"
                    data-testid="oms-sign-out"
                    className="flex h-7 flex-1 items-center justify-center gap-1.5 rounded-md border border-panel-edge text-ink hover:bg-panel-hover"
                    onClick={session.signOut}
                  >
                    <LogOut className="size-3.5 text-ink-muted" />
                    Sign out
                  </button>
                </div>
              </div>
            ) : (
              <OmsSignInForm onSignedIn={() => onOpenChange(false)} />
            )}
          </div>
          <div className="p-1">
            <button
              type="button"
              className={ROW}
              onClick={() => {
                onOpenChange(false);
                onPalette();
              }}
            >
              <Command />
              Command palette
              <Kbd>Ctrl K</Kbd>
            </button>
            <button type="button" data-testid="fullscreen" className={ROW} onClick={toggleFullscreen}>
              {fullscreen ? <Minimize /> : <Maximize />}
              {fullscreen ? 'Exit full screen' : 'Full screen'}
            </button>
            <button
              type="button"
              data-testid="shortcuts-open"
              className={ROW}
              onClick={() => {
                onOpenChange(false);
                setShortcuts(true);
              }}
            >
              <Keyboard />
              Keyboard shortcuts
            </button>
          </div>
        </PopoverContent>
      </Popover>
      <Dialog open={shortcuts} onOpenChange={setShortcuts}>
        <DialogContent title="Keyboard shortcuts" className="w-[min(440px,calc(100vw-2rem))]" data-testid="shortcuts-dialog">
          <div className="overflow-y-auto p-4">
            {SHORTCUTS.map((section) => (
              <section key={section.group} className="mb-4 last:mb-0">
                <h4 className="mb-1.5 text-[11px] font-medium text-ink-faint">{section.group}</h4>
                <ul className="divide-y divide-panel-edge">
                  {section.rows.map(([what, keys]) => (
                    <li key={what} className="flex h-8 items-center text-[13px] text-ink">
                      {what}
                      <span className="ml-auto flex gap-1">
                        {keys.split('  or  ').map((combo, i) => (
                          <span key={combo} className="flex items-center gap-1">
                            {i > 0 && <span className="text-[11px] text-ink-faint">or</span>}
                            {combo.split(' ').map((k) => (
                              <kbd key={k} className="min-w-5 rounded border border-edge-strong bg-canvas px-1.5 py-px text-center font-sans text-[11px] text-ink-muted">
                                {k}
                              </kbd>
                            ))}
                          </span>
                        ))}
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
