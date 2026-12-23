import { Crosshair, Eye, EyeOff, Lock, LockOpen, Magnet, PencilLine, Trash2 } from 'lucide-react';
import { useState, type ReactNode } from 'react';

import { TOOL_LABELS, type ChartTool } from '../drawings/model.ts';
import { cn } from '../ui/cn.ts';
import { Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger, Tip } from '../ui/primitives.tsx';
import type { DrawingPrefs } from '../workspace/state.ts';
import { ToolIcon } from './toolIcons.tsx';

interface ToolGroup {
  id: string;
  label: string;
  sections: readonly { label?: string; tools: readonly ChartTool[] }[];
}

/** Tools that share one rail button: the button keeps the last one used, its corner opens the rest. */
export const TOOL_GROUPS: readonly ToolGroup[] = [
  {
    id: 'lines',
    label: 'Lines',
    sections: [
      { label: 'Lines', tools: ['trendline', 'ray', 'extended', 'info_line', 'arrow', 'hline', 'hray', 'vline', 'crossline'] },
      { label: 'Channels', tools: ['channel', 'regression', 'pitchfork'] },
    ],
  },
  { id: 'fib', label: 'Fibonacci', sections: [{ label: 'Fibonacci', tools: ['fib', 'fib_ext', 'fib_fan', 'fib_time'] }, { label: 'Gann and cycles', tools: ['gann_fan', 'cyclic'] }] },
  { id: 'patterns', label: 'Pattern', sections: [{ label: 'Chart patterns', tools: ['xabcd', 'abcd', 'head_shoulders'] }, { label: 'Elliott waves', tools: ['elliott_impulse', 'elliott_abc'] }] },
  { id: 'position', label: 'Position', sections: [{ label: 'Planned trade', tools: ['long_position', 'short_position'] }, { label: 'Volume', tools: ['avwap', 'vp_fixed'] }] },
  {
    id: 'brush',
    label: 'Shape',
    sections: [{ label: 'Brushes', tools: ['brush', 'highlighter'] }, { label: 'Shapes', tools: ['rectangle', 'ellipse', 'triangle', 'path'] }, { label: 'Arrows', tools: ['arrow_up', 'arrow_down'] }],
  },
  { id: 'text', label: 'Text', sections: [{ tools: ['note', 'callout', 'price_label', 'flag'] }] },
  { id: 'measure', label: 'Measure', sections: [{ tools: ['price_range', 'date_range', 'date_price_range', 'ruler'] }] },
  { id: 'zoom', label: 'Zoom', sections: [{ tools: ['zoom'] }] },
];

const toolsOf = (group: ToolGroup): readonly ChartTool[] => group.sections.flatMap((s) => s.tools);

const KEYS: Partial<Record<ChartTool, string>> = { trendline: 'Alt+T', hline: 'Alt+H', hray: 'Alt+J', vline: 'Alt+V', crossline: 'Alt+C', fib: 'Alt+F', brush: 'Alt+B', rectangle: 'Alt+Shift+R', ruler: 'Shift+click' };

const RAIL_BUTTON =
  'relative grid size-9 shrink-0 place-items-center rounded-lg text-ink-muted transition-colors hover:bg-panel-hover hover:text-ink aria-pressed:bg-strip aria-pressed:text-ink';

interface DrawingRailProps {
  tool: ChartTool | null;
  prefs: DrawingPrefs;
  drawingCount: number;
  onTool: (tool: ChartTool | null) => void;
  onPref: (key: keyof DrawingPrefs, on: boolean) => void;
  onClearDrawings: () => void;
  onClearIndicators: () => void;
}

/**
 * The left rail: the cursor, grouped drawing tools with flyouts, zoom and measure, then the
 * magnet, stay-in-drawing-mode, lock and hide switches and the remove menu.
 */
export function DrawingRail({ tool, prefs, drawingCount, onTool, onPref, onClearDrawings, onClearIndicators }: DrawingRailProps) {
  // The tool each group button shows: the last one picked in the group.
  const [current, setCurrent] = useState<Record<string, ChartTool>>(() => Object.fromEntries(TOOL_GROUPS.map((g) => [g.id, toolsOf(g)[0] as ChartTool])));
  const pick = (group: string, t: ChartTool) => {
    setCurrent((c) => ({ ...c, [group]: t }));
    onTool(tool === t ? null : t);
  };
  return (
    <nav data-testid="drawing-rail" aria-label="Drawing tools" className="no-scrollbar flex w-[52px] shrink-0 flex-col items-center gap-0.5 overflow-y-auto border-r border-panel-edge py-1.5">
      <Tip label="Cross" side="right" shortcut="Esc">
        <button type="button" data-testid="tool-cursor" aria-label="Cross" aria-pressed={tool === null} className={RAIL_BUTTON} onClick={() => onTool(null)}>
          <Crosshair className="size-[21px]" strokeWidth={1.5} />
        </button>
      </Tip>
      <Divider />
      {TOOL_GROUPS.map((group) => {
        const tools = toolsOf(group);
        const pressed = tool !== null && tools.includes(tool);
        const shown = pressed ? tool : (current[group.id] ?? (tools[0] as ChartTool));
        if (tools.length === 1) {
          return (
            <Tip key={group.id} label={TOOL_LABELS[shown]} side="right" {...(KEYS[shown] ? { shortcut: KEYS[shown] } : {})}>
              <button type="button" data-testid={`tool-${shown}`} aria-label={TOOL_LABELS[shown]} aria-pressed={pressed} className={RAIL_BUTTON} onClick={() => pick(group.id, shown)}>
                <ToolIcon tool={shown} />
              </button>
            </Tip>
          );
        }
        return (
          <div key={group.id} className="group/tool relative">
            <Tip label={TOOL_LABELS[shown]} side="right" {...(KEYS[shown] ? { shortcut: KEYS[shown] } : {})}>
              <button
                type="button"
                data-testid={`rail-${group.id}`}
                data-tool={shown}
                aria-label={TOOL_LABELS[shown]}
                aria-pressed={pressed}
                className={RAIL_BUTTON}
                onClick={() => pick(group.id, shown)}
              >
                <ToolIcon tool={shown} />
              </button>
            </Tip>
            <Menu modal={false}>
              <MenuTrigger asChild>
                <button
                  type="button"
                  data-testid={`rail-${group.id}-menu`}
                  aria-label={`More ${group.label.toLowerCase()} tools`}
                  className="absolute right-0 bottom-0 grid h-3.5 w-3 place-items-center rounded-sm text-ink-faint opacity-0 transition-opacity group-hover/tool:opacity-100 hover:text-ink focus-visible:opacity-100 data-[state=open]:opacity-100"
                >
                  <svg viewBox="0 0 6 6" className="size-1.5" aria-hidden="true">
                    <path d="M6 0v6H0z" fill="currentColor" />
                  </svg>
                </button>
              </MenuTrigger>
              <MenuContent side="right" align="start" sideOffset={10} className="min-w-52">
                {group.sections.map((section, i) => (
                  <div key={section.label ?? i}>
                    {section.label !== undefined && <MenuLabel>{section.label}</MenuLabel>}
                    {section.tools.map((t) => (
                      <MenuItem
                        key={t}
                        data-testid={`tool-${t}`}
                        aria-checked={tool === t}
                        className={cn(tool === t && 'bg-edge-strong')}
                        onSelect={() => pick(group.id, t)}
                      >
                        <ToolIcon tool={t} />
                        <span className="flex-1">{TOOL_LABELS[t]}</span>
                        {KEYS[t] !== undefined && <span className="text-[12px] text-ink-faint">{KEYS[t]}</span>}
                      </MenuItem>
                    ))}
                  </div>
                ))}
              </MenuContent>
            </Menu>
          </div>
        );
      })}
      <Divider />
      <Toggle testId="pref-magnet" label="Magnet: snap to open, high, low or close" on={prefs.magnet} onChange={(on) => onPref('magnet', on)}>
        <Magnet className="size-[21px]" strokeWidth={1.5} />
      </Toggle>
      <Toggle testId="pref-keep" label="Stay in drawing mode" on={prefs.keep} onChange={(on) => onPref('keep', on)}>
        <PencilLine className="size-[21px]" strokeWidth={1.5} />
      </Toggle>
      <Toggle testId="pref-locked" label={prefs.locked ? 'Unlock all drawings' : 'Lock all drawings'} on={prefs.locked} onChange={(on) => onPref('locked', on)}>
        {prefs.locked ? <Lock className="size-[21px]" strokeWidth={1.5} /> : <LockOpen className="size-[21px]" strokeWidth={1.5} />}
      </Toggle>
      <Toggle testId="pref-hidden" label={prefs.hidden ? 'Show all drawings' : 'Hide all drawings'} on={prefs.hidden} onChange={(on) => onPref('hidden', on)}>
        {prefs.hidden ? <EyeOff className="size-[21px]" strokeWidth={1.5} /> : <Eye className="size-[21px]" strokeWidth={1.5} />}
      </Toggle>
      <Divider />
      <Menu modal={false}>
        <Tip label="Remove objects" side="right">
          <MenuTrigger asChild>
            <button type="button" data-testid="rail-remove" aria-label="Remove objects" className={RAIL_BUTTON}>
              <Trash2 className="size-[21px]" strokeWidth={1.5} />
            </button>
          </MenuTrigger>
        </Tip>
        <MenuContent side="right" align="end" sideOffset={10} className="min-w-56">
          <MenuItem data-testid="clear-drawings" disabled={drawingCount === 0} onSelect={onClearDrawings}>
            <Trash2 />
            Remove {drawingCount} drawing{drawingCount === 1 ? '' : 's'}
          </MenuItem>
          <MenuSeparator />
          <MenuItem data-testid="clear-indicators" onSelect={onClearIndicators}>
            <Trash2 />
            Remove indicators from this chart
          </MenuItem>
        </MenuContent>
      </Menu>
    </nav>
  );
}

function Divider() {
  return <span aria-hidden="true" className="h-2 shrink-0" />;
}

function Toggle({ testId, label, on, onChange, children }: { testId: string; label: string; on: boolean; onChange: (on: boolean) => void; children: ReactNode }) {
  return (
    <Tip label={label} side="right">
      <button type="button" data-testid={testId} aria-label={label} aria-pressed={on} className={RAIL_BUTTON} onClick={() => onChange(!on)}>
        {children}
      </button>
    </Tip>
  );
}
