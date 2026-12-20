/**
 * What a server-backed panel shows before the OMS is signed in to: one line on what the panel
 * needs and one button that opens the top bar's OMS menu. Panels never ask for an address or a
 * token themselves.
 */

import { PlugZap } from 'lucide-react';

import { useOms } from '../oms/session.tsx';
import { cn } from './cn.ts';

export function ConnectOms({ panel, children, className }: { panel: string; children: string; className?: string }) {
  const { openMenu } = useOms();
  return (
    <div
      data-testid={`${panel}-connect-oms`}
      className={cn('flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border border-panel-edge bg-panel-raised/60 px-3 py-2.5', className)}
    >
      <PlugZap className="size-4 shrink-0 text-ink-faint" strokeWidth={1.6} />
      <p className="min-w-[9rem] flex-1 text-[12px] leading-snug text-ink-muted">{children}</p>
      <button
        type="button"
        data-testid={`${panel}-connect-oms-button`}
        className="h-7 shrink-0 rounded-md border border-accent/50 px-3 text-[12px] font-medium text-accent hover:bg-accent/10"
        onClick={openMenu}
      >
        Connect OMS
      </button>
    </div>
  );
}

/** Whether the session has a token to send (a panel's requests need one). */
export function useOmsReady(): boolean {
  const { session } = useOms();
  return session.connection.token !== '' && session.status !== 'signed-out';
}
