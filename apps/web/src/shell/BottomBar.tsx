import { CalendarSearch, ChevronDown, ChevronUp } from 'lucide-react';
import { useEffect, useState } from 'react';

import { clockText } from '../chart/dateStyle.ts';
import { partsAt } from '../chart/timeFormat.ts';
import type { PriceScale } from '../chart/types.ts';
import { cn } from '../ui/cn.ts';
import { Menu, MenuContent, MenuLabel, MenuRadioGroup, MenuRadioItem, MenuTrigger, Tip } from '../ui/primitives.tsx';
import { DAY_MS } from './quotes.ts';

/** Quick date ranges: how far back from the newest bar (`null`: the whole series, `ytd`: since 1 January). */
export const RANGES = [
  { id: '1D', ms: DAY_MS },
  { id: '5D', ms: 5 * DAY_MS },
  { id: '1M', ms: 30 * DAY_MS },
  { id: '3M', ms: 91 * DAY_MS },
  { id: '6M', ms: 182 * DAY_MS },
  { id: 'YTD', ms: 'ytd' },
  { id: '1Y', ms: 365 * DAY_MS },
  { id: '5Y', ms: 5 * 365 * DAY_MS },
  { id: 'ALL', ms: null },
] as const satisfies readonly { id: string; ms: number | 'ytd' | null }[];
export type RangeId = (typeof RANGES)[number]['id'];

/** The first instant a range shows, counted back from `newestMs`; `null` for the whole series. */
export function rangeStart(id: RangeId, newestMs: number): number | null {
  const range = RANGES.find((r) => r.id === id);
  if (range === undefined || range.ms === null) return null;
  if (range.ms === 'ytd') return Date.UTC(new Date(newestMs).getUTCFullYear(), 0, 1);
  return newestMs - range.ms;
}

export type DockId = 'tester' | 'agent' | 'trade' | 'replay';
export const DOCK_TABS: readonly { id: Exclude<DockId, 'replay'>; label: string }[] = [
  { id: 'tester', label: 'Strategy Tester' },
  { id: 'agent', label: 'Chart → Backtest' },
  { id: 'trade', label: 'Paper OMS' },
];

/** Time zones the clock and the chart's time labels can follow. */
export function zoneChoices(): { id: string; label: string }[] {
  const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const zones = [{ id: 'UTC', label: 'UTC' }];
  if (local && local !== 'UTC' && local !== 'Etc/UTC') zones.push({ id: local, label: local.replaceAll('_', ' ') });
  for (const z of ['America/New_York', 'Europe/London', 'Asia/Tokyo']) if (z !== local) zones.push({ id: z, label: z.replaceAll('_', ' ') });
  return zones;
}

/** `UTC+1`, `UTC−5`: the zone's offset at `ms`. */
export function zoneOffset(zone: string, ms: number): string {
  if (zone === 'UTC') return 'UTC';
  const part = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'shortOffset' }).formatToParts(ms).find((p) => p.type === 'timeZoneName')?.value;
  return (part ?? 'GMT').replace('GMT', 'UTC').replace('-', '−') || 'UTC';
}

interface BottomBarProps {
  rangeEnabled: boolean;
  onRange: (id: RangeId) => void;
  dock: DockId | null;
  onDock: (id: DockId | null) => void;
  replayOpen: boolean;
  timeZone: string;
  onTimeZone: (zone: string) => void;
  /** A clock of twelve hours with AM and PM. */
  hours12: boolean;
  sessionsOn: boolean;
  onSessions: () => void;
  onGoTo: () => void;
  /** The active chart's price scale; compared instruments hold it in percent. */
  scale: PriceScale;
  comparing: boolean;
  autoScale: boolean;
  onScale: (change: Partial<PriceScale>) => void;
  onAutoScale: (on: boolean) => void;
}

/**
 * The bar under the charts: quick date ranges on the left, the dock's tabs (Strategy Tester,
 * Chart → Backtest, Paper OMS, and Replay while it runs), and the clock with its time zone
 * the session shading switch and the active chart's scale switches on the right.
 */
export function BottomBar({ rangeEnabled, onRange, dock, onDock, replayOpen, timeZone, onTimeZone, hours12, sessionsOn, onSessions, onGoTo, scale, comparing, autoScale, onScale, onAutoScale }: BottomBarProps) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const clock = clockText(partsAt(now, timeZone), hours12, true);
  const tabs = replayOpen || dock === 'replay' ? [...DOCK_TABS, { id: 'replay' as const, label: 'Replay' }] : DOCK_TABS;
  return (
    <div data-testid="bottom-bar" className="@container/bottom flex h-10 shrink-0 items-center gap-0.5 overflow-hidden border-t border-panel-edge px-1.5 text-[13px] whitespace-nowrap">
      <div role="group" aria-label="Date range" className="hidden items-center @[800px]/bottom:flex">
        {RANGES.map((r) => (
          <button
            key={r.id}
            type="button"
            data-testid={`range-${r.id}`}
            disabled={!rangeEnabled}
            className="tnum h-6 rounded-md px-1.5 text-ink-muted hover:bg-panel-hover hover:text-ink disabled:opacity-35"
            onClick={() => onRange(r.id)}
          >
            {r.id}
          </button>
        ))}
        <Tip label="Go to a date" shortcut="Alt G" side="top">
          <button type="button" data-testid="go-to-button" aria-label="Go to a date" disabled={!rangeEnabled} className="grid size-6 place-items-center rounded-md text-ink-muted hover:bg-panel-hover hover:text-ink disabled:opacity-35" onClick={onGoTo}>
            <CalendarSearch className="size-3.5" />
          </button>
        </Tip>
      </div>
      <span aria-hidden="true" className="hidden w-4 @[800px]/bottom:block" />
      <div role="tablist" aria-label="Bottom panels" className="flex items-center">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            data-testid={t.id === 'replay' ? 'dock-tab-replay' : `panel-${t.id}`}
            aria-selected={dock === t.id}
            aria-pressed={dock === t.id}
            className={cn('h-6 rounded-md px-2 text-ink-muted hover:bg-panel-hover hover:text-ink', dock === t.id && 'bg-panel-raised text-ink')}
            onClick={() => onDock(dock === t.id ? null : t.id)}
          >
            {t.label}
          </button>
        ))}
        <Tip label={dock === null ? 'Open the bottom panel' : 'Collapse the bottom panel'} side="top">
          <button
            type="button"
            data-testid="dock-toggle"
            aria-label={dock === null ? 'Open the bottom panel' : 'Collapse the bottom panel'}
            className="grid size-6 place-items-center rounded text-ink-muted hover:bg-panel-hover hover:text-ink"
            onClick={() => onDock(dock === null ? 'tester' : null)}
          >
            {dock === null ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
          </button>
        </Tip>
      </div>
      <div className="flex-1" />
      <button
        type="button"
        data-testid="session-toggle"
        role="switch"
        aria-checked={sessionsOn}
        className={cn('h-6 rounded-md px-2 hover:bg-panel-hover', sessionsOn ? 'bg-panel-raised text-ink' : 'text-ink-muted hover:text-ink')}
        title="Shade trading sessions on the charts"
        onClick={onSessions}
      >
        Sessions
      </button>
      <Menu modal={false}>
        <MenuTrigger asChild>
          <button type="button" data-testid="clock" data-zone={timeZone} aria-label="Time zone" className="tnum flex h-6 items-center gap-1.5 rounded px-2 text-ink-muted hover:bg-panel-hover hover:text-ink data-[state=open]:bg-panel-hover">
            <span className="text-ink">{clock}</span>
            <span>{zoneOffset(timeZone, now)}</span>
          </button>
        </MenuTrigger>
        <MenuContent side="top" align="end" className="min-w-56">
          <MenuLabel>Clock and chart time</MenuLabel>
          <MenuRadioGroup value={timeZone} onValueChange={onTimeZone}>
            {zoneChoices().map((z) => (
              <MenuRadioItem key={z.id} value={z.id} data-testid={`zone-${z.id}`}>
                <span className="flex-1">{z.label}</span>
                <span className="text-[12px] text-ink-faint">{zoneOffset(z.id, now)}</span>
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuContent>
      </Menu>
      <div role="group" aria-label="Price scale" className="flex items-center">
        <ScaleSwitch label="%" title="Percent scale" shortcut="Alt P" testId="scale-percent" on={scale.mode === 'percent' || (comparing && scale.mode !== 'indexed')} disabled={!rangeEnabled || comparing} onClick={() => onScale({ mode: scale.mode === 'percent' ? 'normal' : 'percent' })} />
        <ScaleSwitch label="log" title="Logarithmic scale" shortcut="Alt L" testId="scale-log" on={!comparing && scale.mode === 'log'} disabled={!rangeEnabled || comparing} onClick={() => onScale({ mode: scale.mode === 'log' ? 'normal' : 'log' })} />
        <ScaleSwitch label="auto" title="Fit the bars on screen" testId="scale-auto" on={autoScale} disabled={!rangeEnabled} onClick={() => onAutoScale(!autoScale)} />
      </div>
    </div>
  );
}

function ScaleSwitch({ label, title, shortcut, testId, on, disabled, onClick }: { label: string; title: string; shortcut?: string; testId: string; on: boolean; disabled: boolean; onClick: () => void }) {
  return (
    <Tip label={title} side="top" {...(shortcut === undefined ? {} : { shortcut })}>
      <button
        type="button"
        data-testid={testId}
        aria-label={title}
        aria-pressed={on}
        disabled={disabled}
        className="h-6 rounded-md px-1.5 text-ink-muted hover:bg-panel-hover hover:text-ink disabled:opacity-35 aria-pressed:bg-panel-raised aria-pressed:text-ink"
        onClick={onClick}
      >
        {label}
      </button>
    </Tip>
  );
}
