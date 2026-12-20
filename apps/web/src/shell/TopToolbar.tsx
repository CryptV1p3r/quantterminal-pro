import {
  AlarmClockPlus,
  AreaChart,
  BarChart3,
  CandlestickChart,
  ChevronDown,
  CirclePlus,
  LineChart,
  Redo2,
  Rewind,
  Search,
  Undo2,
  type LucideIcon,
} from 'lucide-react';
import type { ReactNode } from 'react';

import type { Badge } from '../live/controls.ts';
import { cn } from '../ui/cn.ts';
import { Menu, MenuCheckboxItem, MenuContent, MenuItem, MenuLabel, MenuRadioGroup, MenuRadioItem, MenuSeparator, MenuTrigger, Tip } from '../ui/primitives.tsx';
import { LAYOUTS } from '../workspace/layouts.ts';
import { CHART_TYPES, CHART_TYPE_LABELS, type ChartType } from '../workspace/state.ts';
import { LayoutIcon } from './icons.tsx';

const BUTTON = 'flex h-8 items-center gap-1.5 rounded-md px-2 text-[13px] text-ink hover:bg-panel-hover disabled:pointer-events-none disabled:opacity-40 data-[state=open]:bg-panel-hover';
const ICON_BUTTON = 'grid size-8 place-items-center rounded-md text-ink-muted hover:bg-panel-hover hover:text-ink disabled:pointer-events-none disabled:opacity-35 data-[state=open]:bg-panel-hover';

export const CHART_TYPE_ICONS: Record<ChartType, LucideIcon> = {
  candles: CandlestickChart,
  hollow: CandlestickChart,
  heikin_ashi: CandlestickChart,
  bars: BarChart3,
  line: LineChart,
  area: AreaChart,
};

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
  live: 'bg-up shadow-[0_0_0_3px_rgba(38,166,154,0.18)]',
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
  layoutId: string;
  onLayout: (id: string) => void;
  onTrade: () => void;
  /** The `⋯` menu. */
  dataMenu: ReactNode;
  /** The OMS connection menu (sign-in, status and workstation-wide actions). */
  account: ReactNode;
}

/**
 * The one toolbar above the charts: Live switch with its status dot (latency in its tooltip and the
 * `⋯` menu's status lines), symbol search,
 * compare, timeframe, chart type, indicators, alert, replay, undo and redo, the layout picker,
 * the `⋯` menu and the Trade button.
 */
export function TopToolbar(p: TopToolbarProps) {
  const symbol = p.instrument?.split('@')[0] ?? null;
  const venue = p.instrument?.split('@')[1] ?? null;
  const ChartIcon = CHART_TYPE_ICONS[p.chartType];
  const groups = new Map<string, typeof p.timeframes>();
  for (const t of p.timeframes) groups.set(unitOf(t.tf), [...(groups.get(unitOf(t.tf)) ?? []), t]);
  const layout = LAYOUTS.find((l) => l.id === p.layoutId) ?? LAYOUTS[0];
  const latency = p.live.badge === 'live' && p.live.latencyMs !== null ? Math.max(0, Math.round(p.live.latencyMs)) : null;
  return (
    <div data-testid="toolbar" role="toolbar" aria-label="Chart toolbar" className="flex h-10 shrink-0 items-center gap-0.5 border-b border-panel-edge bg-panel px-1.5">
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
        <div className="flex h-8 items-center gap-2 rounded-md px-2 hover:bg-panel-hover">
          <button
            type="button"
            data-testid="live-toggle"
            role="switch"
            aria-checked={p.live.enabled}
            aria-label="Live market data"
            className={cn('relative h-4 w-7 rounded-full transition-colors', p.live.enabled ? 'bg-up/70' : 'bg-edge-strong')}
            onClick={p.live.onToggle}
          >
            <span className={cn('absolute top-0.5 size-3 rounded-full bg-ink transition-[left]', p.live.enabled ? 'left-3.5' : 'left-0.5')} />
          </button>
          <span className="text-[13px] text-ink">Live</span>
          <span data-testid="live-badge" data-state={p.live.badge} aria-label={BADGE_TEXT[p.live.badge]} className={cn('size-1.5 rounded-full', BADGE_DOT[p.live.badge])} />
        </div>
      </Tip>
      <Sep />
      <button
        type="button"
        data-testid="symbol-search"
        data-instrument={p.instrument ?? ''}
        aria-label="Symbol search"
        className="flex h-8 min-w-36 items-center gap-2 rounded-full border border-panel-edge bg-panel-raised px-3 text-[13px] hover:border-edge-strong hover:bg-panel-hover"
        onClick={p.onSymbolSearch}
      >
        <Search className="size-3.5 text-ink-muted" strokeWidth={2} />
        <span className="font-semibold text-ink">{symbol ?? 'Symbol'}</span>
        {venue !== null && <span className="text-[12px] text-ink-faint">{venue}</span>}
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
              <span className="font-medium">{c.split('@')[0]}</span>
              <span className="text-ink-faint">{c.split('@')[1]}</span>
            </MenuCheckboxItem>
          ))}
        </MenuContent>
      </Menu>
      <Sep />
      <Menu modal={false}>
        <Tip label="Interval">
          <MenuTrigger asChild>
            <button type="button" data-testid="timeframe-button" data-timeframe={p.timeframe ?? ''} aria-label="Interval" className={cn(BUTTON, 'tnum min-w-10 justify-center font-medium')} disabled={p.timeframes.length === 0}>
              {p.timeframe ?? '—'}
            </button>
          </MenuTrigger>
        </Tip>
        <MenuContent className="min-w-44">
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
                    className="tnum data-[state=checked]:bg-accent/12 data-[state=checked]:font-medium data-[state=checked]:shadow-[inset_2px_0_0_var(--color-accent)]"
                  >
                    <span className="flex-1">{t.tf}</span>
                    {t.live && <span className="text-[11px] text-up">live</span>}
                    {!t.live && t.loaded && <span className="text-[11px] text-ink-faint">lake</span>}
                  </MenuRadioItem>
                ))}
              </div>
            ))}
          </MenuRadioGroup>
        </MenuContent>
      </Menu>
      <Sep />
      <Menu modal={false}>
        <Tip label={CHART_TYPE_LABELS[p.chartType]}>
          <MenuTrigger asChild>
            <button type="button" data-testid="chart-type-button" data-chart-type={p.chartType} aria-label="Chart type" className={ICON_BUTTON}>
              <ChartIcon className="size-[18px]" strokeWidth={1.5} />
            </button>
          </MenuTrigger>
        </Tip>
        <MenuContent className="min-w-48">
          <MenuRadioGroup value={p.chartType} onValueChange={(v) => p.onChartType(v as ChartType)}>
            {CHART_TYPES.map((t) => {
              const I = CHART_TYPE_ICONS[t];
              return (
                <MenuRadioItem key={t} value={t} data-testid={`chart-type-${t}`}>
                  <I strokeWidth={1.5} />
                  {CHART_TYPE_LABELS[t]}
                </MenuRadioItem>
              );
            })}
          </MenuRadioGroup>
        </MenuContent>
      </Menu>
      <Sep />
      <button type="button" data-testid="indicators-button" className={BUTTON} disabled={!p.indicatorsReady} onClick={p.onIndicators}>
        <svg viewBox="0 0 24 24" className="size-[18px] text-ink-muted" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3 17c2.5 0 3.5-8 6-8s3 6 5.5 6S18 5 21 5" />
          <path d="M3 21h18" opacity="0.5" />
        </svg>
        Indicators
      </button>
      <Sep />
      <button type="button" data-testid="alert-button" className={BUTTON} onClick={p.onAlert}>
        <AlarmClockPlus className="size-[18px] text-ink-muted" strokeWidth={1.5} />
        Alert
      </button>
      <button type="button" data-testid="panel-replay" aria-pressed={p.replayOn} className={cn(BUTTON, 'aria-pressed:text-accent [&[aria-pressed=true]_svg]:text-accent')} onClick={p.onReplay}>
        <Rewind className="size-[18px] text-ink-muted" strokeWidth={1.5} />
        Replay
      </button>
      <Sep />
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
      <Menu modal={false}>
        <Tip label="Layout">
          <MenuTrigger asChild>
            <button type="button" data-testid="layout-button" data-layout={p.layoutId} aria-label="Layout" className={cn(BUTTON, 'gap-1 px-1.5 text-ink-muted hover:text-ink')}>
              {layout !== undefined && <LayoutIcon layout={layout} />}
              <ChevronDown className="size-3" />
            </button>
          </MenuTrigger>
        </Tip>
        <MenuContent align="end" className="w-[292px] p-2">
          <MenuLabel className="px-1 pt-0">Layout</MenuLabel>
          <div className="grid grid-cols-6 gap-1">
            {LAYOUTS.map((l) => (
              <MenuItem
                key={l.id}
                data-testid={`layout-option-${l.id}`}
                aria-checked={l.id === p.layoutId}
                title={l.label}
                className={cn('h-10 justify-center px-0 [&_svg]:size-5', l.id === p.layoutId && 'bg-accent/12 [&_svg]:text-accent')}
                onSelect={() => p.onLayout(l.id)}
              >
                <LayoutIcon layout={l} className="size-5" />
              </MenuItem>
            ))}
          </div>
        </MenuContent>
      </Menu>
      {p.dataMenu}
      <Sep />
      {p.account}
      <button
        type="button"
        data-testid="trade-button"
        className="ml-1.5 h-8 rounded-full bg-accent px-4 text-[13px] font-semibold text-[#0b1218] hover:bg-accent-strong"
        onClick={p.onTrade}
      >
        Trade
      </button>
    </div>
  );
}

function Sep() {
  return <span aria-hidden="true" className="mx-1 h-5 w-px shrink-0 bg-panel-edge" />;
}
