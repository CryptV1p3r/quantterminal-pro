import { EXPORT_FORMATS, type ExportFormat } from '@quantterminal/sdk';
import { Command, Download, Ellipsis, FileJson, Info, Keyboard, Upload } from 'lucide-react';
import { useCallback, useMemo, useRef, useState, type ChangeEvent, type ReactNode } from 'react';

import { cn } from '../ui/cn.ts';
import { IMPORT_BARS_INPUT } from '../ui/EmptyState.tsx';
import { Tip } from '../ui/primitives.tsx';
import { useDismiss } from '../ui/useDismiss.ts';
import { SYNC_KEYS, SYNC_LABELS, type SyncKey, type SyncSettings } from '../workspace/state.ts';

const FORMAT_LABELS: Record<ExportFormat, string> = { csv: 'CSV', parquet: 'Parquet', arrow: 'Arrow' };

export interface DataPanelProps {
  importAccept: string;
  lakeReady: boolean;
  canExport: boolean;
  exportFormat: ExportFormat;
  onExportFormat: (format: ExportFormat) => void;
  onExport: () => void;
  onFile: (event: ChangeEvent<HTMLInputElement>) => void;
  onImport: (event: ChangeEvent<HTMLInputElement>) => void;
  sync: SyncSettings;
  onSync: (key: SyncKey, on: boolean) => void;
  onPalette: () => void;
  onShortcuts: () => void;
  /** Status lines: the lake, the series, live saves, errors. */
  status: ReactNode;
}

const ROW = 'flex h-8 phone:h-12 w-full cursor-pointer items-center gap-2.5 rounded px-2 text-left text-[14px] text-ink hover:bg-panel-hover [&_svg]:size-4 [&_svg]:text-ink-muted';

/**
 * The `⋯` menu: open and import bars, export the active series, pane synchronization, the
 * command palette, the lake and feed status lines, and the attribution of the chart library.
 * Its contents stay mounted while it is closed (hidden), so the status lines and the file
 * inputs are always in the page.
 */
export function DataMenu({ alert, ...props }: DataPanelProps & { /** A problem worth a dot on the button (a rejected row, a lake error). */ alert: boolean }) {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const refs = useMemo(() => [buttonRef, panelRef], []);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(open, close, refs);
  return (
    <div className="relative">
      <Tip label="Data, sync and status">
        <button
          ref={buttonRef}
          type="button"
          data-testid="data-menu"
          aria-label="Data, sync and status"
          aria-expanded={open}
          aria-haspopup="dialog"
          className="relative grid size-8 place-items-center rounded-md text-ink-muted hover:bg-panel-hover hover:text-ink aria-expanded:bg-panel-hover aria-expanded:text-ink"
          onClick={() => setOpen((o) => !o)}
        >
          <Ellipsis className="size-[18px]" strokeWidth={1.6} />
          {alert && <span className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-down" />}
        </button>
      </Tip>
      <div
        ref={panelRef}
        role="dialog"
        aria-label="Data, sync and status"
        data-testid="data-panel"
        data-state={open ? 'open' : 'closed'}
        className={cn(
          'absolute top-full right-0 z-50 mt-1.5 w-[340px] rounded-md border border-edge-strong bg-panel-raised p-1 text-ink shadow-[0_8px_24px_rgba(0,0,0,0.5)]',
          open ? 'animate-pop-in' : 'hidden',
        )}
      >
        <DataPanel
          {...props}
          onPalette={() => {
            setOpen(false);
            props.onPalette();
          }}
          onShortcuts={() => {
            setOpen(false);
            props.onShortcuts();
          }}
        />
      </div>
    </div>
  );
}

/** What the `⋯` menu holds; the phone layout shows it as a page. */
export function DataPanel(props: DataPanelProps) {
  return (
    <>
      <Section title="Data">
        <label className={ROW}>
          <FileJson />
          Open bars (JSON)
          <input data-testid="file-input" type="file" accept="application/json,.json" className="hidden" onChange={props.onFile} />
        </label>
        <label className={cn(ROW, !props.lakeReady && 'pointer-events-none opacity-45')}>
          <Upload />
          Import CSV, Parquet or Arrow
          <input id={IMPORT_BARS_INPUT} data-testid="import-input" type="file" accept={props.importAccept} className="hidden" disabled={!props.lakeReady} onChange={props.onImport} />
        </label>
        <div className="flex items-center gap-2 px-2 py-1">
          <Download className="size-4 text-ink-muted" />
          <span className="text-[14px]">Export series as</span>
          <select
            data-testid="export-format"
            aria-label="Export format"
            className="ml-auto h-7 rounded-md bg-panel-raised px-1.5 text-[13px]"
            value={props.exportFormat}
            onChange={(e) => props.onExportFormat(e.target.value as ExportFormat)}
          >
            {EXPORT_FORMATS.map((format) => (
              <option key={format} value={format}>
                {FORMAT_LABELS[format]}
              </option>
            ))}
          </select>
          <button
            type="button"
            data-testid="export-button"
            className="h-7 rounded-md bg-ink px-2.5 text-[13px] font-medium text-canvas hover:bg-ink/85 disabled:opacity-40"
            disabled={!props.canExport}
            onClick={props.onExport}
          >
            Export
          </button>
        </div>
      </Section>
      <Section title="Sync across charts">
        <div className="grid grid-cols-2 gap-x-1 px-1 pb-1">
          {SYNC_KEYS.map((key) => (
            <button
              key={key}
              type="button"
              data-testid={`sync-${key}`}
              role="switch"
              aria-pressed={props.sync[key]}
              aria-checked={props.sync[key]}
              className="flex h-8 items-center justify-between rounded px-1.5 text-[14px] hover:bg-panel-hover"
              onClick={() => props.onSync(key, !props.sync[key])}
            >
              {SYNC_LABELS[key]}
              <span className={cn('relative h-3.5 w-6 rounded-full transition-colors', props.sync[key] ? 'bg-accent' : 'bg-edge-strong')}>
                <span className={cn('absolute top-0.5 size-2.5 rounded-full bg-ink transition-[left]', props.sync[key] ? 'left-3' : 'left-0.5')} />
              </span>
            </button>
          ))}
        </div>
      </Section>
      <Section title="Status">
        <div className="flex flex-col gap-1 px-2 pb-1.5 text-[13px] leading-snug text-ink-muted [&>*]:break-words">{props.status}</div>
      </Section>
      <div className="border-t border-panel-edge pt-1">
        <button
          type="button"
          data-testid="palette-button"
          className={ROW}
          onClick={props.onPalette}
        >
          <Command />
          Command palette
          <kbd className="ml-auto font-sans text-[12px] text-ink-faint phone:hidden">Ctrl K</kbd>
        </button>
        <button
          type="button"
          data-testid="shortcuts-button"
          className={cn(ROW, 'phone:hidden')}
          onClick={props.onShortcuts}
        >
          <Keyboard />
          Keyboard shortcuts
          <kbd className="ml-auto font-sans text-[12px] text-ink-faint">Ctrl /</kbd>
        </button>
        <div data-testid="about" className="flex items-start gap-2.5 px-2 py-1.5 text-[13px] leading-snug text-ink-muted">
          <Info className="mt-0.5 size-4 shrink-0" />
          <span>
            QuantTerminal Pro. Charts by{' '}
            <a className="text-accent hover:underline" href="https://www.tradingview.com/" target="_blank" rel="noreferrer">
              TradingView Lightweight Charts™
            </a>
            , Copyright © 2025 TradingView, Inc.{' '}
            <a className="text-accent hover:underline" href="/licenses/icons.txt" target="_blank" rel="noreferrer">
              Coin icons and flags
            </a>{' '}
            are open source.
          </span>
        </div>
      </div>
    </>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="border-b border-panel-edge pb-1 last:border-b-0">
      <h3 className="px-2 pt-2 pb-1 text-[12px] font-medium text-ink-faint">{title}</h3>
      {children}
    </section>
  );
}
