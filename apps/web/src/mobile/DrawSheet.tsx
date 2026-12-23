import { Redo2, Trash2, Undo2 } from 'lucide-react';

import { TOOL_LABELS, type ChartTool } from '../drawings/model.ts';
import { TOOL_GROUPS } from '../shell/DrawingRail.tsx';
import { ToolIcon } from '../shell/toolIcons.tsx';
import { cn } from '../ui/cn.ts';
import type { DrawingPrefs } from '../workspace/state.ts';
import { GroupLabel, Sheet, SwitchRow } from './Sheet.tsx';
import type { ToolBarBook } from './toolBar.ts';
import { useLongPress } from './useLongPress.ts';

export const ROUND_BUTTON = 'grid size-11 shrink-0 place-items-center rounded-full text-ink active:bg-panel-hover disabled:text-ink-faint/60';

interface DrawSheetProps {
  tool: ChartTool | null;
  onTool: (tool: ChartTool | null) => void;
  bar: ToolBarBook;
  prefs: DrawingPrefs;
  onPref: (key: keyof DrawingPrefs, on: boolean) => void;
  drawings: number;
  onClear: () => void;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  onClose: () => void;
}

const SECTIONS = TOOL_GROUPS.flatMap((g) => g.sections.map((s) => ({ label: s.label ?? g.label, tools: s.tools })));

/** Every drawing tool, and how drawings behave. Holding a tool puts it on the small bar over the chart. */
export function DrawSheet({ tool, onTool, bar, prefs, onPref, drawings, onClear, canUndo, canRedo, onUndo, onRedo, onClose }: DrawSheetProps) {
  return (
    <Sheet
      title="Draw"
      testId="draw-sheet"
      onClose={onClose}
      actions={
        <>
          <button type="button" data-testid="undo-button" aria-label="Undo" disabled={!canUndo} className={ROUND_BUTTON} onClick={onUndo}>
            <Undo2 className="size-[22px]" strokeWidth={1.6} />
          </button>
          <button type="button" data-testid="redo-button" aria-label="Redo" disabled={!canRedo} className={ROUND_BUTTON} onClick={onRedo}>
            <Redo2 className="size-[22px]" strokeWidth={1.6} />
          </button>
        </>
      }
    >
      <SwitchRow testId="pref-bar" label="Favorite tools on the chart" note="Hold a tool below to add it or take it off." on={bar.shown} onChange={bar.show} />
      {SECTIONS.map((s) => (
        <section key={s.label}>
          <GroupLabel>{s.label}</GroupLabel>
          <div className="grid grid-cols-4 gap-2 px-4 landscape:grid-cols-7">
            {s.tools.map((t) => (
              <ToolTile key={t} tool={t} chosen={tool === t} starred={bar.tools.includes(t)} onPick={() => onTool(tool === t ? null : t)} onStar={() => bar.toggle(t)} />
            ))}
          </div>
        </section>
      ))}
      <hr className="mt-5 mb-1 border-edge-strong/60" />
      <SwitchRow testId="pref-magnet" label="Magnet" note="Points jump to the open, high, low or close." on={prefs.magnet} onChange={(on) => onPref('magnet', on)} />
      <SwitchRow testId="pref-keep" label="Keep the tool after drawing" on={prefs.keep} onChange={(on) => onPref('keep', on)} />
      <SwitchRow testId="pref-locked" label="Lock all drawings" on={prefs.locked} onChange={(on) => onPref('locked', on)} />
      <SwitchRow testId="pref-hidden" label="Hide all drawings" on={prefs.hidden} onChange={(on) => onPref('hidden', on)} />
      <button type="button" data-testid="clear-drawings" disabled={drawings === 0} className="flex h-[52px] w-full items-center gap-3 px-5 text-[16px] text-down active:bg-panel-hover disabled:text-ink-faint" onClick={onClear}>
        <Trash2 className="size-5" strokeWidth={1.6} />
        {drawings === 0 ? 'No drawings to remove' : `Remove ${drawings === 1 ? 'the drawing' : `all ${drawings} drawings`}`}
      </button>
    </Sheet>
  );
}

function ToolTile({ tool, chosen, starred, onPick, onStar }: { tool: ChartTool; chosen: boolean; starred: boolean; onPick: () => void; onStar: () => void }) {
  const press = useLongPress(onPick, onStar);
  return (
    <button
      type="button"
      data-testid={`tool-${tool}`}
      data-starred={starred}
      aria-pressed={chosen}
      className={cn('relative flex h-[76px] flex-col items-center justify-center gap-1.5 rounded-2xl px-1 text-center text-[12px] leading-[14px]', chosen ? 'bg-ink text-canvas' : 'bg-panel-raised text-ink active:bg-panel-hover')}
      {...press}
    >
      <ToolIcon tool={tool} className="size-6 shrink-0" />
      <span className="line-clamp-2">{TOOL_LABELS[tool]}</span>
      {starred && <span className={cn('absolute top-2 right-2 size-1.5 rounded-full', chosen ? 'bg-canvas' : 'bg-warn')} />}
    </button>
  );
}
