import { PanelRight } from 'lucide-react';
import type { ReactNode } from 'react';

import { pageTitle, type PageModule } from './pages.ts';

/** A module on a page of its own: its title and, for a look beside the chart, the way back to the side panel. */
export function ModulePage({ id, onDock, children }: { id: PageModule; onDock: () => void; children: ReactNode }) {
  return (
    <section data-testid="module-page" data-module={id} aria-label={pageTitle(id)} className="flex h-full flex-col bg-canvas">
      <header className="flex h-[72px] shrink-0 items-center gap-3 pr-4 pl-6">
        <h1 className="min-w-0 flex-1 truncate text-[28px] font-semibold tracking-[-0.01em] text-ink">{pageTitle(id)}</h1>
        <button
          type="button"
          data-testid="page-to-panel"
          className="flex h-9 items-center gap-2 rounded-lg px-3 text-[14px] text-ink-muted hover:bg-panel-hover hover:text-ink"
          onClick={onDock}
        >
          <PanelRight className="size-[18px]" strokeWidth={1.5} />
          Show beside the chart
        </button>
      </header>
      {/* Modules lay themselves out by the width they get. */}
      <div className="@container flex min-h-0 flex-1 flex-col overflow-hidden border-t border-panel-edge">{children}</div>
    </section>
  );
}
