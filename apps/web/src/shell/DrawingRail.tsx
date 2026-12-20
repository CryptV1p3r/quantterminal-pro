import {
  Brush,
  Crosshair,
  Eye,
  EyeOff,
  Lock,
  LockOpen,
  Magnet,
  MoveVertical,
  PencilLine,
  Ruler,
  Slash,
  Trash2,
  Type,
  ZoomIn,
  MoveHorizontal,
  type LucideIcon,
} from 'lucide-react';
import { useState, type ComponentType, type ReactNode } from 'react';

import { TOOL_LABELS, type ChartTool } from '../drawings/model.ts';
import { cn } from '../ui/cn.ts';
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger, Tip } from '../ui/primitives.tsx';
import type { DrawingPrefs } from '../workspace/state.ts';
import { DateRangeIcon, FibIcon, PriceRangeIcon } from './icons.tsx';

type Icon = LucideIcon | ComponentType<{ className?: string }>;

const ICONS: Record<ChartTool, Icon> = {
  trendline: Slash,
  hline: MoveHorizontal,
  vline: MoveVertical,
  fib: FibIcon,
  price_range: PriceRangeIcon,
  date_range: DateRangeIcon,
  note: Type,
  brush: Brush,
  zoom: ZoomIn,
  ruler: Ruler,
};

/** Tools that share one rail button: the button keeps the last one used, its corner opens the rest. */
export const TOOL_GROUPS: readonly { id: string; label: string; tools: readonly ChartTool[] }[] = [
  { id: 'lines', label: 'Lines', tools: ['trendline', 'hline', 'vline'] },
  { id: 'fib', label: 'Fibonacci', tools: ['fib'] },
  { id: 'brush', label: 'Brush', tools: ['brush'] },
  { id: 'text', label: 'Text', tools: ['note'] },
  { id: 'measure', label: 'Measure', tools: ['price_range', 'date_range', 'ruler'] },
  { id: 'zoom', label: 'Zoom', tools: ['zoom'] },
];

const KEYS: Partial<Record<ChartTool, string>> = { trendline: 'Alt+T', hline: 'Alt+H', vline: 'Alt+V', fib: 'Alt+F', brush: 'Alt+B' };

const RAIL_BUTTON =
  'relative grid size-9 place-items-center rounded-md text-ink-muted transition-colors hover:bg-panel-hover hover:text-ink aria-pressed:bg-accent/12 aria-pressed:text-accent';

function ToolIcon({ tool, className = 'size-[18px]' }: { tool: ChartTool; className?: string }) {
  const I = ICONS[tool];
  return <I className={className} strokeWidth={1.5} />;
}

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
  const [current, setCurrent] = useState<Record<string, ChartTool>>(() => Object.fromEntries(TOOL_GROUPS.map((g) => [g.id, g.tools[0] as ChartTool])));
  const pick = (group: string, t: ChartTool) => {
    setCurrent((c) => ({ ...c, [group]: t }));
    onTool(tool === t ? null : t);
  };
  return (
    <nav data-testid="drawing-rail" aria-label="Drawing tools" className="flex w-11 shrink-0 flex-col items-center gap-0.5 border-r border-panel-edge bg-panel py-1.5">
      <Tip label="Cross" side="right" shortcut="Esc">
        <button type="button" data-testid="tool-cursor" aria-label="Cross" aria-pressed={tool === null} className={RAIL_BUTTON} onClick={() => onTool(null)}>
          <Crosshair className="size-[18px]" strokeWidth={1.5} />
        </button>
      </Tip>
      <Divider />
      {TOOL_GROUPS.map((group) => {
        const shown = group.tools.includes(tool as ChartTool) ? (tool as ChartTool) : (current[group.id] ?? (group.tools[0] as ChartTool));
        const pressed = tool !== null && group.tools.includes(tool);
        if (group.tools.length === 1) {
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
                {group.tools.map((t) => (
                  <MenuItem key={t} data-testid={`tool-${t}`} aria-checked={tool === t} className={cn(tool === t && 'text-accent [&_svg]:text-accent')} onSelect={() => pick(group.id, t)}>
                    <ToolIcon tool={t} />
                    <span className="flex-1">{TOOL_LABELS[t]}</span>
                    {KEYS[t] !== undefined && <span className="text-[11px] text-ink-faint">{KEYS[t]}</span>}
                  </MenuItem>
                ))}
              </MenuContent>
            </Menu>
          </div>
        );
      })}
      <Divider />
      <Toggle testId="pref-magnet" label="Magnet: snap to open, high, low or close" on={prefs.magnet} onChange={(on) => onPref('magnet', on)}>
        <Magnet className="size-[18px]" strokeWidth={1.5} />
      </Toggle>
      <Toggle testId="pref-keep" label="Stay in drawing mode" on={prefs.keep} onChange={(on) => onPref('keep', on)}>
        <PencilLine className="size-[18px]" strokeWidth={1.5} />
      </Toggle>
      <Toggle testId="pref-locked" label={prefs.locked ? 'Unlock all drawings' : 'Lock all drawings'} on={prefs.locked} onChange={(on) => onPref('locked', on)}>
        {prefs.locked ? <Lock className="size-[18px]" strokeWidth={1.5} /> : <LockOpen className="size-[18px]" strokeWidth={1.5} />}
      </Toggle>
      <Toggle testId="pref-hidden" label={prefs.hidden ? 'Show all drawings' : 'Hide all drawings'} on={prefs.hidden} onChange={(on) => onPref('hidden', on)}>
        {prefs.hidden ? <EyeOff className="size-[18px]" strokeWidth={1.5} /> : <Eye className="size-[18px]" strokeWidth={1.5} />}
      </Toggle>
      <Divider />
      <Menu modal={false}>
        <Tip label="Remove objects" side="right">
          <MenuTrigger asChild>
            <button type="button" data-testid="rail-remove" aria-label="Remove objects" className={RAIL_BUTTON}>
              <Trash2 className="size-[18px]" strokeWidth={1.5} />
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
  return <span aria-hidden="true" className="my-1 h-px w-6 bg-panel-edge" />;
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
