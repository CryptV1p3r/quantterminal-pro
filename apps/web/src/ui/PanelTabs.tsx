/**
 * The tab strip right under a module panel's header (Social ledger, Marketplace): one row that
 * scrolls sideways when the panel is narrow, never wrapping or truncating a label.
 */

import { cn } from './cn.ts';

export function PanelTabs<T extends string>({
  tabs,
  value,
  onChange,
  label,
  testId,
}: {
  tabs: readonly { id: T; label: string }[];
  value: T;
  onChange: (id: T) => void;
  label: string;
  /** Each tab's test id is `${testId}-${id}`. */
  testId: string;
}) {
  return (
    <div role="tablist" aria-label={label} className="no-scrollbar flex h-9 shrink-0 items-stretch gap-1 overflow-x-auto border-b border-panel-edge px-2">
      {tabs.map((t) => (
        <button
          key={t.id}
          type="button"
          role="tab"
          data-testid={`${testId}-${t.id}`}
          aria-selected={value === t.id}
          aria-pressed={value === t.id}
          className={cn(
            'relative shrink-0 px-2.5 text-[13px] whitespace-nowrap transition-colors',
            value === t.id ? 'font-medium text-ink after:absolute after:inset-x-2 after:bottom-0 after:h-0.5 after:rounded-full after:bg-accent' : 'text-ink-muted hover:text-ink',
          )}
          onClick={() => onChange(t.id)}
        >
          {t.label}
        </button>
      ))}
    </div>
  );
}
