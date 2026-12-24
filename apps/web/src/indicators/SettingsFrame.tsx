import type { ReactNode } from 'react';

import { SettingsWindow } from '../ui/SettingsWindow.tsx';

interface SettingsFrameProps<Tab extends string> {
  title: string;
  /** Catalog id of the indicator. */
  indicator: string;
  tabs: readonly { id: Tab; label: string }[];
  tab: Tab;
  onTab: (tab: Tab) => void;
  /** Whether anything differs from the defaults. */
  changed: boolean;
  onReset: () => void;
  onCancel: () => void;
  onClose: () => void;
  children: ReactNode;
}

/** The window of an indicator's settings: tabs, and the way back to the defaults or to what was there. */
export function SettingsFrame<Tab extends string>({ title, indicator, tabs, tab, onTab, changed, onReset, onCancel, onClose, children }: SettingsFrameProps<Tab>) {
  return (
    <SettingsWindow title={title} kind="indicator" data-testid="indicator-settings" data-indicator={indicator} className="w-[min(400px,calc(100vw-2rem))]" onClose={onClose}>
      <div role="tablist" aria-label="Settings" className="mx-4 flex gap-1 rounded-lg bg-panel p-0.5">
        {tabs.map(({ id, label }) => (
          <button
            key={id}
            type="button"
            role="tab"
            data-testid={`settings-tab-${id}`}
            aria-selected={tab === id}
            className="h-7 flex-1 rounded-md text-[14px] text-ink-muted hover:text-ink aria-selected:bg-edge-strong aria-selected:text-ink"
            onClick={() => onTab(id)}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="min-h-28 flex-1 overflow-y-auto px-2 py-2">{children}</div>
      <div className="flex h-13 shrink-0 items-center gap-2 px-4">
        <button
          type="button"
          data-testid="settings-reset"
          disabled={!changed}
          className="h-8 rounded-md px-2.5 text-[14px] text-ink-muted hover:bg-panel-hover hover:text-ink disabled:opacity-40"
          onClick={onReset}
        >
          Defaults
        </button>
        <div className="flex-1" />
        <button type="button" data-testid="settings-cancel" className="h-8 rounded-md bg-panel-hover px-3 text-[14px] hover:bg-edge-strong" onClick={onCancel}>
          Cancel
        </button>
        <button type="button" data-testid="settings-done" className="h-8 rounded-md bg-ink px-3.5 text-[14px] font-medium text-canvas hover:bg-accent-strong" onClick={onClose}>
          Done
        </button>
      </div>
    </SettingsWindow>
  );
}

/** What a tab says when it has nothing to set. */
export function NothingToSet({ children }: { children: ReactNode }) {
  return <p className="px-2 py-6 text-center text-[14px] text-ink-muted">{children}</p>;
}
