import { ChevronDown, ChevronUp } from 'lucide-react';
import { useEffect, useState } from 'react';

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
  sessionsOn: boolean;
  onSessions: () => void;
}

/**
 * The bar under the charts: quick date ranges on the left, the dock's tabs (Strategy Tester,
 * Chart → Backtest, Paper OMS, and Replay while it runs), and the clock with its time zone
 * and the session shading switch on the right.
 */
export function BottomBar({ rangeEnabled, onRange, dock, onDock, replayOpen, timeZone, onTimeZone, sessionsOn, onSessions }: BottomBarProps) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const clock = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(now);
  const tabs = replayOpen || dock === 'replay' ? [...DOCK_TABS, { id: 'replay' as const, label: 'Replay' }] : DOCK_TABS;
  return (
    <div data-testid="bottom-bar" className="@container/bottom flex h-[30px] shrink-0 items-center gap-0.5 overflow-hidden border-t border-panel-edge bg-panel px-1.5 text-[12px] whitespace-nowrap">
      <div role="group" aria-label="Date range" className="hidden items-center @[800px]/bottom:flex">
        {RANGES.map((r) => (
          <button
            key={r.id}
            type="button"
            data-testid={`range-${r.id}`}
            disabled={!rangeEnabled}
            className="tnum h-6 rounded px-1.5 text-ink-muted hover:bg-panel-hover hover:text-ink disabled:opacity-35"
            onClick={() => onRange(r.id)}
          >
            {r.id}
          </button>
        ))}
      </div>
      <span aria-hidden="true" className="mx-1.5 hidden h-4 w-px bg-panel-edge @[800px]/bottom:block" />
      <div role="tablist" aria-label="Bottom panels" className="flex items-center">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            data-testid={t.id === 'replay' ? 'dock-tab-replay' : `panel-${t.id}`}
            aria-selected={dock === t.id}
            aria-pressed={dock === t.id}
            className={cn('h-6 rounded px-2 text-ink-muted hover:bg-panel-hover hover:text-ink', dock === t.id && 'text-ink shadow-[inset_0_-2px_0_var(--color-accent)]')}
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
        className={cn('h-6 rounded px-2 hover:bg-panel-hover', sessionsOn ? 'text-accent' : 'text-ink-muted hover:text-ink')}
        title="Shade trading sessions on the charts"
        onClick={onSessions}
      >
        Sessions
      </button>
      <span aria-hidden="true" className="mx-1 h-4 w-px bg-panel-edge" />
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
                <span className="text-[11px] text-ink-faint">{zoneOffset(z.id, now)}</span>
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuContent>
      </Menu>
    </div>
  );
}
