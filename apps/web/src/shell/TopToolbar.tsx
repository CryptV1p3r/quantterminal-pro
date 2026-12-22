import {
  AlarmClockPlus,
  Camera,
  ChevronDown,
  CirclePlus,
  ClipboardCopy,
  Download,
  Plus,
  Redo2,
  Rewind,
  Star,
  Undo2,
  X,
} from 'lucide-react';
import type { ReactNode } from 'react';

import type { Badge } from '../live/controls.ts';
import { venueLabel } from '../live/markets.ts';
import { PairMark } from '../coins/PairMark.tsx';
import { cn } from '../ui/cn.ts';
import { Menu, MenuCheckboxItem, MenuContent, MenuItem, MenuLabel, MenuRadioGroup, MenuRadioItem, MenuSeparator, MenuShortcut, MenuTrigger, Tip } from '../ui/primitives.tsx';
import { CHART_TYPE_GROUPS, CHART_TYPE_LABELS, type ChartType } from '../chart/types.ts';
import type { IntervalBook } from './intervals.ts';
import { ChartTypeIcon } from './toolIcons.tsx';

const BUTTON = 'flex h-8 items-center gap-1.5 rounded-md px-2 text-[13px] text-ink hover:bg-panel-hover disabled:pointer-events-none disabled:opacity-40 data-[state=open]:bg-panel-hover';
const ICON_BUTTON = 'grid size-8 place-items-center rounded-md text-ink-muted hover:bg-panel-hover hover:text-ink disabled:pointer-events-none disabled:opacity-35 data-[state=open]:bg-panel-hover';

const UNIT_GROUPS: Record<string, string> = { s: 'Seconds', m: 'Minutes', h: 'Hours', d: 'Days', w: 'Weeks', M: 'Months' };

/** `30s` → Seconds, `1m` → Minutes, `4h` → Hours, `1d` → Days, `1w` → Weeks, `1M` → Months. */
function unitOf(tf: string): string {
  return UNIT_GROUPS[tf.at(-1) ?? ''] ?? 'Other';
}

const BADGE_TEXT: Record<Badge, string> = {
  off: 'Live data off',
  idle: 'This chart is not a live market',
  connecting: 'Connecting',
  live: 'Live',
  reconnecting: 'Reconnecting',
  offline: 'Offline',
};
const BADGE_DOT: Record<Badge, string> = {
  off: 'bg-ink-faint',
  idle: 'bg-ink-faint',
  connecting: 'bg-warn',
  live: 'bg-up',
  reconnecting: 'bg-warn',
  offline: 'bg-down',
};

export interface LiveControl {
  enabled: boolean;
  badge: Badge;
  latencyMs: number | null;
  /** `event-age`: trade arrival minus the exchange's event stamp (Binance); `rtt`: ping round trip. */
  latencyKind: 'event-age' | 'rtt';
  /** Connection details or the last error, for the tooltip. */
  detail: string;
  onToggle: () => void;
}

interface TopToolbarProps {
  live: LiveControl;
  instrument: string | null;
  onSymbolSearch: () => void;
  compareChoices: readonly string[];
  compare: readonly string[];
  onCompare: (instrument: string, on: boolean) => void;
  timeframe: string | null;
  /** Timeframes of loaded bars and of the live venue's streams. */
  timeframes: readonly { tf: string; live: boolean; loaded: boolean }[];
  onTimeframe: (tf: string) => void;
  /** Starred and hand-made intervals. */
  intervals: IntervalBook;
  onCustomInterval: () => void;
  chartType: ChartType;
  onChartType: (type: ChartType) => void;
  indicatorsReady: boolean;
  onIndicators: () => void;
  onAlert: () => void;
  replayOn: boolean;
  onReplay: () => void;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  /** Saves the active chart as a picture, to a file or the clipboard. */
  onSnapshot: (to: 'file' | 'clipboard') => void;
  canSnapshot: boolean;
  onTrade: () => void;
  /** The layout picker. */
  layoutMenu: ReactNode;
  /** The `⋯` menu. */
  dataMenu: ReactNode;
  /** The OMS connection menu (sign-in, status and workstation-wide actions). */
  account: ReactNode;
}

/**
 * The one toolbar above the charts: symbol search, compare, timeframe, chart type, indicators,
 * alert, replay, undo and redo; on the right the layout picker, snapshots, the `⋯` menu, the account, the Live
 * switch (its dot is the connection; latency in its tooltip and the `⋯` menu) and the Trade button.
 */
export function TopToolbar(p: TopToolbarProps) {
  const symbol = p.instrument?.split('@')[0] ?? null;
  const venue = p.instrument?.split('@')[1] ?? null;
  const groups = new Map<string, typeof p.timeframes>();
  for (const t of p.timeframes) groups.set(unitOf(t.tf), [...(groups.get(unitOf(t.tf)) ?? []), t]);
  const starred = p.intervals.favorites.filter((tf) => p.timeframes.some((t) => t.tf === tf));
  /** The strip already says which interval is on, where it fits. */
  const onStrip = p.timeframe !== null && starred.includes(p.timeframe);
  const latency = p.live.badge === 'live' && p.live.latencyMs !== null ? Math.max(0, Math.round(p.live.latencyMs)) : null;
  return (
    <div data-testid="toolbar" role="toolbar" aria-label="Chart toolbar" className="@container/toolbar flex h-10 shrink-0 items-center gap-0.5 px-1.5 pb-1.5">
      <Tip
        label={
          <span data-testid="live-tooltip" className="block max-w-72">
            {BADGE_TEXT[p.live.badge]}
            {latency !== null && (
              <span className="tnum block text-ink-muted">
                {p.live.latencyKind === 'event-age' ? `Trades arrive ${latency} ms after the exchange stamps them` : `${latency} ms round trip to the exchange`}
              </span>
            )}
            {p.live.detail ? <span className="block text-ink-muted">{p.live.detail}</span> : null}
          </span>
        }
      >
        <button
          type="button"
          data-testid="live-toggle"
          role="switch"
          aria-checked={p.live.enabled}
          aria-label="Live market data"
          className={cn(BUTTON, 'order-last ml-1 aria-[checked=false]:text-ink-muted')}
          onClick={p.live.onToggle}
        >
          <span data-testid="live-badge" data-state={p.live.badge} aria-label={BADGE_TEXT[p.live.badge]} className={cn('size-1.5 rounded-full', BADGE_DOT[p.live.badge])} />
          Live
        </button>
      </Tip>
      <button
        type="button"
        data-testid="symbol-search"
        data-instrument={p.instrument ?? ''}
        aria-label="Symbol search"
        className="flex h-8 items-center gap-2 rounded-md pr-1.5 pl-1.5 text-[14px] hover:bg-panel-hover"
        onClick={p.onSymbolSearch}
      >
        {p.instrument !== null && <PairMark instrument={p.instrument} size={22} />}
        <span className="font-semibold text-ink">{symbol ?? 'Pick a symbol'}</span>
        {venue !== null && <span className="text-[12px] text-ink-faint">{venueLabel(venue)}</span>}
        <ChevronDown className="size-3.5 text-ink-faint" />
      </button>
      <Menu modal={false}>
        <Tip label="Compare symbol">
          <MenuTrigger asChild>
            <button type="button" data-testid="compare-button" aria-label="Compare symbol" className={ICON_BUTTON}>
              <CirclePlus className="size-[18px]" strokeWidth={1.5} />
            </button>
          </MenuTrigger>
        </Tip>
        <MenuContent className="min-w-60">
          <MenuLabel>Compare in percent</MenuLabel>
          {p.compareChoices.length === 0 && <MenuItem disabled>Load another series to compare it</MenuItem>}
          {p.compareChoices.map((c) => (
            <MenuCheckboxItem key={c} data-testid="compare-option" data-instrument={c} checked={p.compare.includes(c)} onSelect={(e) => e.preventDefault()} onCheckedChange={(on) => p.onCompare(c, on === true)}>
              <PairMark instrument={c} size={18} />
              <span className="font-medium">{c.split('@')[0]}</span>
              <span className="text-ink-faint">{c.split('@')[1]}</span>
            </MenuCheckboxItem>
          ))}
        </MenuContent>
      </Menu>
      <Sep />
      {starred.length > 0 && (
        <div role="group" aria-label="Favorite intervals" className="hidden items-center @[1100px]/toolbar:flex">
          {starred.map((tf) => (
            <button
              key={tf}
              type="button"
              data-testid={`favorite-interval-${tf}`}
              aria-pressed={tf === p.timeframe}
              className="tnum h-8 rounded-md px-2 text-[13px] text-ink-muted hover:bg-panel-hover hover:text-ink aria-pressed:bg-panel-raised aria-pressed:font-medium aria-pressed:text-ink"
              onClick={() => p.onTimeframe(tf)}
            >
              {tf}
            </button>
          ))}
        </div>
      )}
      <Menu modal={false}>
        <Tip label="Interval">
          <MenuTrigger asChild>
            <button type="button" data-testid="timeframe-button" data-timeframe={p.timeframe ?? ''} aria-label="Interval" className={cn(BUTTON, 'tnum min-w-10 justify-center font-medium', onStrip && '@[1100px]/toolbar:min-w-0 @[1100px]/toolbar:px-1')} disabled={p.timeframes.length === 0}>
              <span className={cn(onStrip && '@[1100px]/toolbar:hidden')}>{p.timeframe ?? '—'}</span>
              {onStrip && <ChevronDown className="hidden size-4 text-ink-muted @[1100px]/toolbar:block" />}
            </button>
          </MenuTrigger>
        </Tip>
        <MenuContent className="min-w-52">
          <MenuRadioGroup value={p.timeframe ?? ''} onValueChange={p.onTimeframe}>
            {[...groups].map(([unit, list], i) => (
              <div key={unit}>
                {i > 0 && <MenuSeparator />}
                <MenuLabel>{unit}</MenuLabel>
                {list.map((t) => (
                  <MenuRadioItem
                    key={t.tf}
                    value={t.tf}
                    data-testid={`timeframe-option-${t.tf}`}
                    className="group tnum data-[state=checked]:bg-edge-strong data-[state=checked]:font-medium"
                  >
                    <span className="flex-1">{t.tf}</span>
                    {t.live && <span className="text-[11px] text-up">live</span>}
                    {!t.live && t.loaded && <span className="text-[11px] text-ink-faint">lake</span>}
                    {p.intervals.custom.includes(t.tf) && (
                      <button
                        type="button"
                        data-testid={`interval-remove-${t.tf}`}
                        aria-label={`Remove ${t.tf}`}
                        className="grid size-6 place-items-center rounded text-ink-muted opacity-0 group-hover:opacity-100 hover:bg-edge-strong hover:text-ink focus-visible:opacity-100"
                        onClick={(e) => {
                          e.stopPropagation();
                          p.intervals.remove(t.tf);
                        }}
                      >
                        <X className="size-3.5!" />
                      </button>
                    )}
                    <IntervalStar tf={t.tf} on={p.intervals.favorites.includes(t.tf)} onStar={p.intervals.star} />
                  </MenuRadioItem>
                ))}
              </div>
            ))}
          </MenuRadioGroup>
          <MenuSeparator />
          <MenuItem data-testid="interval-custom" onSelect={p.onCustomInterval}>
            <Plus />
            Other interval
            <MenuShortcut>Type a number</MenuShortcut>
          </MenuItem>
        </MenuContent>
      </Menu>
      <Menu modal={false}>
        <Tip label={CHART_TYPE_LABELS[p.chartType]}>
          <MenuTrigger asChild>
            <button type="button" data-testid="chart-type-button" data-chart-type={p.chartType} aria-label="Chart type" className={ICON_BUTTON}>
              <ChartTypeIcon type={p.chartType} />
            </button>
          </MenuTrigger>
        </Tip>
        <MenuContent className="min-w-48">
          <MenuRadioGroup value={p.chartType} onValueChange={(v) => p.onChartType(v as ChartType)}>
            {CHART_TYPE_GROUPS.map((group, i) => (
              <div key={group[0]}>
                {i > 0 && <MenuSeparator />}
                {group.map((t) => (
                  <MenuRadioItem key={t} value={t} data-testid={`chart-type-${t}`}>
                    <ChartTypeIcon type={t} />
                    {CHART_TYPE_LABELS[t]}
                  </MenuRadioItem>
                ))}
              </div>
            ))}
          </MenuRadioGroup>
        </MenuContent>
      </Menu>
      <button type="button" data-testid="indicators-button" className={BUTTON} disabled={!p.indicatorsReady} onClick={p.onIndicators}>
        <svg viewBox="0 0 24 24" className="size-[18px] text-ink-muted" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3 17c2.5 0 3.5-8 6-8s3 6 5.5 6S18 5 21 5" />
          <path d="M3 21h18" opacity="0.5" />
        </svg>
        Indicators
      </button>
      <Tip label="New alert" shortcut="Alt A">
        <button type="button" data-testid="alert-button" aria-label="New alert" className={ICON_BUTTON} onClick={p.onAlert}>
          <AlarmClockPlus className="size-[18px]" strokeWidth={1.5} />
        </button>
      </Tip>
      <Tip label="Replay">
        <button type="button" data-testid="panel-replay" aria-label="Replay" aria-pressed={p.replayOn} className={cn(ICON_BUTTON, 'aria-pressed:bg-panel-raised aria-pressed:text-ink')} onClick={p.onReplay}>
          <Rewind className="size-[18px]" strokeWidth={1.5} />
        </button>
      </Tip>
      <Tip label="Undo" shortcut="Ctrl Z">
        <button type="button" data-testid="undo-button" aria-label="Undo" className={ICON_BUTTON} disabled={!p.canUndo} onClick={p.onUndo}>
          <Undo2 className="size-[18px]" strokeWidth={1.5} />
        </button>
      </Tip>
      <Tip label="Redo" shortcut="Ctrl Y">
        <button type="button" data-testid="redo-button" aria-label="Redo" className={ICON_BUTTON} disabled={!p.canRedo} onClick={p.onRedo}>
          <Redo2 className="size-[18px]" strokeWidth={1.5} />
        </button>
      </Tip>
      <div className="flex-1" />
      {p.layoutMenu}
      <Menu modal={false}>
        <Tip label="Chart image">
          <MenuTrigger asChild>
            <button type="button" data-testid="snapshot-button" aria-label="Chart image" className={ICON_BUTTON} disabled={!p.canSnapshot}>
              <Camera className="size-[18px]" strokeWidth={1.5} />
            </button>
          </MenuTrigger>
        </Tip>
        <MenuContent align="end" className="min-w-52">
          <MenuItem data-testid="snapshot-file" onSelect={() => p.onSnapshot('file')}>
            <Download />
            Save image
            <MenuShortcut>Ctrl+Alt+S</MenuShortcut>
          </MenuItem>
          <MenuItem data-testid="snapshot-copy" onSelect={() => p.onSnapshot('clipboard')}>
            <ClipboardCopy />
            Copy image
          </MenuItem>
        </MenuContent>
      </Menu>
      {p.dataMenu}
      {p.account}
      <button
        type="button"
        data-testid="trade-button"
        className="order-last ml-1.5 h-8 rounded-md bg-accent px-3.5 text-[13px] font-semibold text-canvas hover:bg-accent-strong"
        onClick={p.onTrade}
      >
        Trade
      </button>
    </div>
  );
}

function Sep() {
  return <span aria-hidden="true" className="w-3 shrink-0" />;
}

function IntervalStar({ tf, on, onStar }: { tf: string; on: boolean; onStar: (tf: string, on: boolean) => void }) {
  return (
    <button
      type="button"
      data-testid={`interval-star-${tf}`}
      aria-pressed={on}
      aria-label={on ? `Take ${tf} off the toolbar` : `Keep ${tf} on the toolbar`}
      title={on ? 'Take off the toolbar' : 'Keep on the toolbar'}
      className={cn('grid size-6 place-items-center rounded hover:bg-edge-strong focus-visible:opacity-100', on ? 'text-warn' : 'text-ink-faint opacity-0 group-hover:opacity-100')}
      onClick={(e) => {
        e.stopPropagation();
        onStar(tf, !on);
      }}
    >
      <Star className={cn('size-3.5!', on && 'fill-warn text-warn!')} strokeWidth={1.75} />
    </button>
  );
}
