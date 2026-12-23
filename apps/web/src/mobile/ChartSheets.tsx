/** The smaller sheets of the phone's chart: its type, how many charts, what it is compared with, and saved layouts. */

import { Check, Copy, Maximize2, PencilLine, Save, Trash2 } from 'lucide-react';
import { useState } from 'react';

import { CHART_TYPE_GROUPS, CHART_TYPE_LABELS, type ChartType } from '../chart/types.ts';
import { PairMark } from '../coins/PairMark.tsx';
import { LayoutIcon } from '../shell/icons.tsx';
import { NameDialog } from '../shell/LayoutMenu.tsx';
import { ChartTypeIcon } from '../shell/toolIcons.tsx';
import { cn } from '../ui/cn.ts';
import { formatTime } from '../ui/format.ts';
import type { LayoutBook, NamedLayout } from '../workspace/layoutBook.ts';
import { LAYOUTS } from '../workspace/layouts.ts';
import { SYNC_KEYS, SYNC_LABELS, type SyncKey, type SyncSettings } from '../workspace/state.ts';
import { ROUND_BUTTON } from './DrawSheet.tsx';
import { GroupLabel, Sheet, SwitchRow } from './Sheet.tsx';

const tile = (chosen: boolean) =>
  cn('flex h-[74px] min-w-0 flex-col items-center justify-center gap-1.5 rounded-2xl px-1 text-center text-[13px] leading-[15px]', chosen ? 'bg-ink text-canvas' : 'bg-panel-raised text-ink active:bg-panel-hover');

export function TypeSheet({ type, onType, onClose }: { type: ChartType; onType: (type: ChartType) => void; onClose: () => void }) {
  const names = ['Bars and candles', 'Lines and areas', 'Columns', 'Built from price moves'];
  return (
    <Sheet title="Chart type" testId="type-sheet" onClose={onClose}>
      {CHART_TYPE_GROUPS.map((group, i) => (
        <section key={group[0]}>
          <GroupLabel>{names[i]}</GroupLabel>
          <div className="grid grid-cols-3 gap-2 px-4 landscape:grid-cols-5">
            {group.map((t) => (
              <button key={t} type="button" data-testid={`chart-type-${t}`} aria-pressed={t === type} className={tile(t === type)} onClick={() => onType(t)}>
                <ChartTypeIcon type={t} className="size-6" />
                {CHART_TYPE_LABELS[t]}
              </button>
            ))}
          </div>
        </section>
      ))}
    </Sheet>
  );
}

/** More charts than this are too small to read on a phone. */
const MOST_CHARTS = 4;

interface GridSheetProps {
  layoutId: string;
  onLayout: (id: string) => void;
  maximized: boolean;
  onMaximize: () => void;
  sync: SyncSettings;
  onSync: (key: SyncKey, on: boolean) => void;
  onClose: () => void;
}

export function GridSheet({ layoutId, onLayout, maximized, onMaximize, sync, onSync, onClose }: GridSheetProps) {
  // A layout made on a computer keeps its place in the list, however many charts it has.
  const layouts = LAYOUTS.filter((l) => l.cells.length <= MOST_CHARTS || l.id === layoutId);
  const several = (LAYOUTS.find((l) => l.id === layoutId)?.cells.length ?? 1) > 1;
  return (
    <Sheet title="Split screen" testId="grid-sheet" onClose={onClose}>
      <div className="grid grid-cols-3 gap-2 px-4 landscape:grid-cols-5">
        {layouts.map((l) => (
          <button key={l.id} type="button" data-testid={`layout-option-${l.id}`} aria-pressed={l.id === layoutId} className={tile(l.id === layoutId)} onClick={() => onLayout(l.id)}>
            <LayoutIcon layout={l} className="size-7" />
            {l.label}
          </button>
        ))}
      </div>
      {several && (
        <>
          <button type="button" data-testid="layout-maximize" className="mt-3 flex h-[52px] w-full items-center gap-3 px-5 text-[16px] text-ink active:bg-panel-hover" onClick={onMaximize}>
            <Maximize2 className="size-5" strokeWidth={1.6} />
            {maximized ? 'Show every chart' : 'Show only this chart'}
          </button>
          <GroupLabel>The charts share</GroupLabel>
          {SYNC_KEYS.map((key) => (
            <SwitchRow key={key} testId={`sync-${key}`} label={SYNC_LABELS[key]} on={sync[key]} onChange={(on) => onSync(key, on)} />
          ))}
        </>
      )}
    </Sheet>
  );
}

export function CompareSheet({ choices, chosen, onCompare, onClose }: { choices: readonly string[]; chosen: readonly string[]; onCompare: (instrument: string, on: boolean) => void; onClose: () => void }) {
  return (
    <Sheet title="Compare" testId="compare-sheet" onClose={onClose}>
      <p className="px-5 pb-2 text-[14px] text-ink-muted">
        {choices.length === 0 ? 'Only this symbol has bars so far. Chart another one first, then compare the two.' : 'Each symbol becomes a line, and the price scale shows percent.'}
      </p>
      {choices.map((instrument) => {
        const on = chosen.includes(instrument);
        const [symbol = ''] = instrument.split('@');
        return (
          <button key={instrument} type="button" role="menuitemcheckbox" aria-checked={on} data-testid={`compare-${instrument}`} className="flex h-[56px] w-full items-center gap-3 px-5 text-left active:bg-panel-hover" onClick={() => onCompare(instrument, !on)}>
            <PairMark instrument={instrument} size={30} />
            <span className="min-w-0 flex-1 truncate text-[16px] text-ink">{symbol}</span>
            {on && <Check className="size-5 text-ink" />}
          </button>
        );
      })}
    </Sheet>
  );
}

interface LayoutsSheetProps {
  book: LayoutBook;
  current: NamedLayout | null;
  onOpen: (layout: NamedLayout) => void;
  onSaveAs: () => void;
  onClose: () => void;
}

export function LayoutsSheet({ book, current, onOpen, onSaveAs, onClose }: LayoutsSheetProps) {
  const [renaming, setRenaming] = useState<NamedLayout | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  return (
    <Sheet
      title="Saved layouts"
      testId="layouts-sheet"
      onClose={onClose}
      footer={
        <button type="button" data-testid="layout-save-as" className="flex h-12 w-full items-center justify-center gap-2 rounded-2xl bg-ink text-[16px] font-medium text-canvas active:bg-ink/80" onClick={onSaveAs}>
          {current === null ? <Save className="size-5" strokeWidth={1.7} /> : <Copy className="size-5" strokeWidth={1.7} />}
          {current === null ? 'Save what is on screen' : 'Save as a new layout'}
        </button>
      }
    >
      {book.layouts.length === 0 && <p className="px-5 pb-4 text-[15px] leading-snug text-ink-muted">Save the charts on screen under a name to come back to their symbols, indicators and colors later.</p>}
      {book.layouts.map((l) => (
        <div key={l.id} className="flex min-h-[60px] items-center gap-1 pr-3">
          <button type="button" data-testid="saved-layout" data-name={l.name} aria-current={current?.id === l.id} className="flex min-w-0 flex-1 items-center gap-3 self-stretch pl-5 text-left active:bg-panel-hover" onClick={() => onOpen(l)}>
            <Check className={cn('size-5 shrink-0', current?.id !== l.id && 'invisible')} />
            <span className="min-w-0">
              <span className="block truncate text-[16px] text-ink">{l.name}</span>
              <span className="block text-[13px] text-ink-muted">Saved {formatTime(l.savedAt)} UTC</span>
            </span>
          </button>
          {removing === l.id ? (
            <>
              <button type="button" data-testid="saved-layout-remove-confirm" className="h-10 rounded-full bg-down px-4 text-[14px] font-medium text-ink" onClick={() => book.remove(l.id)}>
                Delete
              </button>
              <button type="button" className="h-10 rounded-full px-3 text-[14px] text-ink-muted" onClick={() => setRemoving(null)}>
                Keep
              </button>
            </>
          ) : (
            <>
              <button type="button" data-testid="saved-layout-rename" aria-label={`Rename ${l.name}`} className={ROUND_BUTTON} onClick={() => setRenaming(l)}>
                <PencilLine className="size-5" strokeWidth={1.6} />
              </button>
              <button type="button" data-testid="saved-layout-remove" aria-label={`Delete ${l.name}`} className={ROUND_BUTTON} onClick={() => setRemoving(l.id)}>
                <Trash2 className="size-5" strokeWidth={1.6} />
              </button>
            </>
          )}
        </div>
      ))}
      {renaming !== null && (
        <NameDialog
          title="Rename layout"
          action="Rename"
          initial={renaming.name}
          taken={book.layouts.filter((l) => l.id !== renaming.id).map((l) => l.name)}
          onName={(name) => book.rename(renaming.id, name)}
          onClose={() => setRenaming(null)}
        />
      )}
    </Sheet>
  );
}
