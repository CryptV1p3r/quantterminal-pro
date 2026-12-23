import { Check, ChevronRight, Copy, type LucideIcon } from 'lucide-react';
import { useState, type ReactNode } from 'react';

import { cn } from './cn.ts';

/** Id of the Data menu's bar import input, so an empty state's `<label htmlFor>` can open it. */
export const IMPORT_BARS_INPUT = 'qt-import-bars';

/** Primary action style for an empty state (a button, or a label that opens a file input). */
export const EMPTY_ACTION =
  'inline-flex h-8 phone:h-11 phone:px-5 phone:text-[15px] cursor-pointer items-center gap-1.5 rounded-md bg-accent px-3 text-[13.5px] font-semibold text-canvas hover:bg-accent-strong disabled:cursor-default disabled:opacity-45';

interface EmptyStateProps {
  icon: LucideIcon;
  title: string;
  /** One line on what fills the panel. */
  children: ReactNode;
  /** The single primary action. */
  action?: ReactNode;
  /** A command-line route to the same data, kept behind a disclosure. */
  cli?: string;
  testId: string;
  className?: string;
}

/** A centred empty state: muted icon, short title, one line, one action and an optional CLI disclosure. */
export function EmptyState({ icon: Icon, title, children, action, cli, testId, className }: EmptyStateProps) {
  return (
    <div data-testid={testId} className={cn('flex flex-col items-center justify-center gap-3 px-6 py-10 text-center', className)}>
      <Icon className="size-7 text-ink-faint" strokeWidth={1.4} />
      <div className="flex max-w-sm flex-col gap-1">
        <p className="text-[14px] font-medium text-ink phone:text-[17px]">{title}</p>
        <p className="text-[13px] leading-relaxed text-ink-muted phone:text-[15px]">{children}</p>
      </div>
      {action}
      {cli !== undefined && <CliDisclosure command={cli} testId={`${testId}-cli`} />}
    </div>
  );
}

function CliDisclosure({ command, testId }: { command: string; testId: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void navigator.clipboard?.writeText(command).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };
  return (
    <details data-testid={testId} className="group mt-1 w-full max-w-md text-left phone:hidden">
      <summary className="mx-auto flex w-fit cursor-pointer list-none items-center gap-1 text-[12.5px] text-ink-faint select-none hover:text-ink-muted [&::-webkit-details-marker]:hidden">
        <ChevronRight className="size-3 transition-transform group-open:rotate-90" />
        Advanced: CLI command
      </summary>
      <div className="mt-2 flex items-start gap-2 rounded-lg bg-panel-raised px-2.5 py-2">
        <code className="min-w-0 flex-1 font-mono text-[12.5px] leading-relaxed break-all text-ink-muted">{command}</code>
        <button
          type="button"
          data-testid={`${testId}-copy`}
          aria-label={copied ? 'Copied' : 'Copy command'}
          className="grid size-6 shrink-0 place-items-center rounded text-ink-muted hover:bg-panel-hover hover:text-ink"
          onClick={copy}
        >
          {copied ? <Check className="size-3.5 text-up" /> : <Copy className="size-3.5" />}
        </button>
      </div>
    </details>
  );
}
