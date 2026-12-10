import type { ReactNode } from 'react';

import { DRAWING_KINDS, DRAWING_LABELS, type DrawingKind } from '../drawings/model.ts';
import { LAYOUTS, PANE_COUNTS } from './layouts.ts';
import { SYNC_KEYS, SYNC_LABELS, type SyncKey, type SyncSettings } from './state.ts';

/** Short glyphs for the drawing tool buttons. */
const TOOL_GLYPHS: Record<DrawingKind, string> = {
  trendline: '╱',
  hline: '─',
  vline: '│',
  fib: 'F',
  price_range: '↕',
  date_range: '↔',
  note: 'T',
};

interface ToolbarProps {
  layoutId: string;
  instruments: readonly string[];
  instrument: string | null;
  timeframes: readonly string[];
  timeframe: string | null;
  sync: SyncSettings;
  tool: DrawingKind | null;
  drawingCount: number;
  onLayout: (id: string) => void;
  onInstrument: (instrument: string) => void;
  onTimeframe: (timeframe: string) => void;
  onSync: (key: SyncKey, on: boolean) => void;
  onTool: (tool: DrawingKind | null) => void;
  onClearDrawings: () => void;
  onPalette: () => void;
  /** Extra controls at the end of the bar (panel toggles). */
  children?: ReactNode;
}

const button = (on: boolean) =>
  `rounded border px-2 py-0.5 ${on ? 'border-accent bg-accent/15 text-accent' : 'border-panel-edge text-ink-muted hover:bg-panel-edge'}`;

/** The workspace toolbar: layout, the active pane's symbol and timeframe, sync toggles and drawing tools. */
export function Toolbar(props: ToolbarProps) {
  const { layoutId, instruments, instrument, timeframes, timeframe, sync, tool } = props;
  return (
    <div className="flex flex-wrap items-center gap-3 border-b border-panel-edge px-4 py-1.5 text-xs">
      <select
        data-testid="layout-select"
        aria-label="Layout"
        className="rounded border border-panel-edge bg-panel px-2 py-0.5"
        value={layoutId}
        onChange={(e) => props.onLayout(e.target.value)}
      >
        {PANE_COUNTS.map((count) => (
          <optgroup key={count} label={`${count} ${count === 1 ? 'chart' : 'charts'}`}>
            {LAYOUTS.filter((l) => l.cells.length === count).map((l) => (
              <option key={l.id} value={l.id}>
                {l.label}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
      <select
        data-testid="symbol-select"
        aria-label="Symbol of the active chart"
        className="rounded border border-panel-edge bg-panel px-2 py-0.5"
        disabled={instruments.length === 0}
        value={instrument ?? ''}
        onChange={(e) => props.onInstrument(e.target.value)}
      >
        {instruments.length === 0 && <option value="">No symbols</option>}
        {instruments.map((i) => (
          <option key={i} value={i}>
            {i}
          </option>
        ))}
      </select>
      <select
        data-testid="timeframe-select"
        aria-label="Timeframe of the active chart"
        className="rounded border border-panel-edge bg-panel px-2 py-0.5"
        disabled={timeframes.length === 0}
        value={timeframe ?? ''}
        onChange={(e) => props.onTimeframe(e.target.value)}
      >
        {timeframes.map((tf) => (
          <option key={tf} value={tf}>
            {tf}
          </option>
        ))}
      </select>
      <span className="flex items-center gap-1" role="group" aria-label="Synchronize">
        <span className="text-ink-muted">Sync</span>
        {SYNC_KEYS.map((key) => (
          <button
            key={key}
            type="button"
            data-testid={`sync-${key}`}
            aria-pressed={sync[key]}
            className={button(sync[key])}
            onClick={() => props.onSync(key, !sync[key])}
          >
            {SYNC_LABELS[key]}
          </button>
        ))}
      </span>
      <span className="flex items-center gap-1" role="group" aria-label="Drawing tools">
        {DRAWING_KINDS.map((kind) => (
          <button
            key={kind}
            type="button"
            data-testid={`tool-${kind}`}
            title={DRAWING_LABELS[kind]}
            aria-label={DRAWING_LABELS[kind]}
            aria-pressed={tool === kind}
            className={`${button(tool === kind)} w-7 font-mono`}
            onClick={() => props.onTool(tool === kind ? null : kind)}
          >
            {TOOL_GLYPHS[kind]}
          </button>
        ))}
        <button
          type="button"
          data-testid="clear-drawings"
          className={button(false)}
          disabled={props.drawingCount === 0}
          onClick={props.onClearDrawings}
        >
          Clear drawings
        </button>
      </span>
      <button type="button" data-testid="palette-button" className={button(false)} onClick={props.onPalette}>
        Commands <kbd className="ml-1 text-[10px]">Ctrl/⌘ K</kbd>
      </button>
      {props.children}
    </div>
  );
}
