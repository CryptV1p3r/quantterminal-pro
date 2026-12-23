import {
  AlarmClock,
  ArrowDownUp,
  Bot,
  CircleArrowDown,
  CirclePlus,
  CircleUserRound,
  Database,
  FlaskConical,
  FolderOpen,
  Info,
  Layers,
  LayoutPanelTop,
  Redo2,
  Rewind,
  Settings2,
  Share,
  Undo2,
} from 'lucide-react';
import type { ReactNode } from 'react';

import { CHART_TYPE_LABELS, type ChartType } from '../chart/types.ts';
import { LayoutIcon } from '../shell/icons.tsx';
import { MODULES, type ModuleId } from '../shell/RightDock.tsx';
import { ChartTypeIcon } from '../shell/toolIcons.tsx';
import { cn } from '../ui/cn.ts';
import type { Layout } from '../workspace/layouts.ts';
import { ROUND_BUTTON } from './DrawSheet.tsx';
import type { PhonePage } from './phonePages.ts';
import { Sheet, Switch } from './Sheet.tsx';

/** What a tile does: opens a page, or one of these. */
export type ToolAction = { page: PhonePage } | 'grid' | 'type' | 'chart-settings' | 'new-layout' | 'save-layout' | 'layouts' | 'live' | 'indicators' | 'compare' | 'replay' | 'share';

interface ToolsSheetProps {
  onAction: (action: ToolAction) => void;
  onClose: () => void;
  layout: Layout;
  /** The named layout that is open. */
  layoutName: string | null;
  chartType: ChartType;
  live: { on: boolean; text: string; dot: string };
  /** Whether a chart with bars is on screen. */
  charted: boolean;
  indicatorsReady: boolean;
  account: string;
  badges: ReadonlySet<ModuleId>;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
}

const ICON = 'size-6';
const iconOf = (id: ModuleId): ReactNode => {
  const Icon = MODULES.find((m) => m.id === id)?.icon ?? Info;
  return <Icon className={ICON} strokeWidth={1.5} />;
};

/** Everything the workstation does, one tap from the chart. */
export function ToolsSheet(p: ToolsSheetProps) {
  const page = (id: Exclude<ModuleId, 'watchlist'>, label: string) => <Tile testId={`tool-${id}`} label={label} icon={iconOf(id)} badge={p.badges.has(id)} onClick={() => p.onAction({ page: id })} />;
  return (
    <Sheet
      title="Tools"
      testId="tools-sheet"
      onClose={p.onClose}
      actions={
        <>
          <button type="button" data-testid="undo-button" aria-label="Undo" disabled={!p.canUndo} className={ROUND_BUTTON} onClick={p.onUndo}>
            <Undo2 className="size-[22px]" strokeWidth={1.6} />
          </button>
          <button type="button" data-testid="redo-button" aria-label="Redo" disabled={!p.canRedo} className={ROUND_BUTTON} onClick={p.onRedo}>
            <Redo2 className="size-[22px]" strokeWidth={1.6} />
          </button>
        </>
      }
    >
      <div className="grid grid-cols-3 gap-2.5 px-4 pt-1">
        <Outlined testId="tool-grid" label="Split screen" icon={<LayoutIcon layout={p.layout} className="size-7" />} onClick={() => p.onAction('grid')} />
        <Outlined testId="tool-type" label={CHART_TYPE_LABELS[p.chartType]} icon={<ChartTypeIcon type={p.chartType} className={ICON} />} disabled={!p.charted} onClick={() => p.onAction('type')} />
        <Outlined testId="tool-settings" label="Chart settings" icon={<Settings2 className={ICON} strokeWidth={1.5} />} onClick={() => p.onAction('chart-settings')} />
        <Outlined testId="tool-new-layout" label="New layout" icon={<LayoutPanelTop className={ICON} strokeWidth={1.5} />} onClick={() => p.onAction('new-layout')} />
        <Outlined testId="tool-save-layout" label={p.layoutName === null ? 'Save layout' : `Save ${p.layoutName}`} icon={<CircleArrowDown className={ICON} strokeWidth={1.5} />} onClick={() => p.onAction('save-layout')} />
        <Outlined testId="tool-layouts" label="Open layout" icon={<FolderOpen className={ICON} strokeWidth={1.5} />} onClick={() => p.onAction('layouts')} />
      </div>
      <hr className="my-5 border-edge-strong/60" />
      <div className="flex flex-col gap-2.5 px-4">
        <button
          type="button"
          data-testid="tool-trade"
          className="flex h-[76px] flex-col items-center justify-center gap-1.5 rounded-2xl border border-ink-faint bg-panel-raised text-[15px] text-ink active:bg-panel-hover"
          onClick={() => p.onAction({ page: 'trade' })}
        >
          <ArrowDownUp className={ICON} strokeWidth={1.5} />
          Trade on paper or with your venue
        </button>
        <button type="button" role="switch" data-testid="live-toggle" aria-checked={p.live.on} className="flex h-[60px] items-center gap-3 rounded-2xl bg-panel-raised px-4 text-left active:bg-panel-hover" onClick={() => p.onAction('live')}>
          <span className={cn('size-2.5 shrink-0 rounded-full', p.live.dot)} />
          <span className="min-w-0 flex-1">
            <span className="block text-[15px] text-ink">Live prices</span>
            <span data-testid="phone-live-status" className="block truncate text-[13px] text-ink-muted">
              {p.live.text}
            </span>
          </span>
          <Switch on={p.live.on} />
        </button>
      </div>
      <Group label="Chart">
        <Tile testId="indicators-button" label="Indicators" icon={<IndicatorsGlyph />} disabled={!p.indicatorsReady} onClick={() => p.onAction('indicators')} />
        <Tile testId="tool-compare" label="Compare" icon={<CirclePlus className={ICON} strokeWidth={1.5} />} disabled={!p.charted} onClick={() => p.onAction('compare')} />
        <Tile testId="tool-alerts" label="Alerts" icon={<AlarmClock className={ICON} strokeWidth={1.5} />} badge={p.badges.has('alerts')} onClick={() => p.onAction({ page: 'alerts' })} />
        <Tile testId="tool-replay" label="Bar replay" icon={<Rewind className={ICON} strokeWidth={1.5} />} disabled={!p.charted} onClick={() => p.onAction('replay')} />
      </Group>
      <Group three>
        <Tile testId="tool-tester" label="Strategy tester" icon={<FlaskConical className={ICON} strokeWidth={1.5} />} onClick={() => p.onAction({ page: 'tester' })} />
        {page('scripts', 'Indicator editor')}
        <Tile testId="tool-objects" label="Objects" icon={<Layers className={ICON} strokeWidth={1.5} />} onClick={() => p.onAction({ page: 'objects' })} />
      </Group>
      <Group label="This symbol">
        <Tile testId="tool-details" label="Details and rating" icon={<Info className={ICON} strokeWidth={1.5} />} onClick={() => p.onAction({ page: 'details' })} />
        <Tile testId="tool-fundamentals" label="Fundamentals" icon={iconOf('fundamentals')} onClick={() => p.onAction({ page: 'fundamentals' })} />
      </Group>
      <Group three>
        {page('book', 'Order book')}
        {page('orderflow', 'Order flow')}
        {page('seasonals', 'Seasonals')}
      </Group>
      <Group label="Markets" three>
        {page('heatmap', 'Heatmap')}
        {page('screener', 'Screener')}
        {page('calendar', 'Calendar')}
      </Group>
      <Group label="More" three>
        <Tile testId="tool-agent" label="Chart to backtest" icon={<Bot className={ICON} strokeWidth={1.5} />} onClick={() => p.onAction({ page: 'agent' })} />
        {page('sessions', 'Sessions')}
        {page('risk', 'Risk cockpit')}
        {page('collab', 'Multiplayer')}
        {page('social', 'Social ledger')}
        {page('market', 'Marketplace')}
        {page('workspace', 'Offline and sync')}
        <Tile testId="tool-data" label="Data and files" icon={<Database className={ICON} strokeWidth={1.5} />} onClick={() => p.onAction({ page: 'data' })} />
        <Tile testId="oms-menu" label={p.account} icon={<CircleUserRound className={ICON} strokeWidth={1.5} />} onClick={() => p.onAction({ page: 'account' })} />
      </Group>
      <div className="px-4 pt-2.5">
        <Tile testId="tool-share" label="Share the chart" icon={<Share className={ICON} strokeWidth={1.5} />} disabled={!p.charted} onClick={() => p.onAction('share')} />
      </div>
    </Sheet>
  );
}

function Group({ label, three = false, children }: { label?: string; three?: boolean; children: ReactNode }) {
  return (
    <section>
      {label === undefined ? <div className="h-2.5" /> : <h3 className="px-6 pt-5 pb-2 text-[14px] text-ink-muted">{label}</h3>}
      <div className={cn('grid gap-2.5 px-4', three ? 'grid-cols-3' : 'grid-cols-2')}>{children}</div>
    </section>
  );
}

interface TileProps {
  testId: string;
  label: string;
  icon: ReactNode;
  disabled?: boolean;
  badge?: boolean;
  onClick: () => void;
}

const TILE = 'relative flex w-full min-w-0 flex-col items-center justify-center gap-2 rounded-2xl px-2 text-[14px] leading-[17px] text-ink active:bg-panel-hover disabled:text-ink-faint/70';

function Tile({ testId, label, icon, disabled = false, badge = false, onClick }: TileProps) {
  return (
    <button type="button" data-testid={testId} disabled={disabled} className={cn(TILE, 'h-[78px] bg-panel-raised disabled:bg-panel-raised/50')} onClick={onClick}>
      {icon}
      <span className="line-clamp-2 text-center">{label}</span>
      {badge && <span className="absolute top-2.5 right-2.5 size-2 rounded-full bg-warn" />}
    </button>
  );
}

function Outlined({ testId, label, icon, disabled = false, onClick }: TileProps) {
  return (
    <button type="button" data-testid={testId} disabled={disabled} className={cn(TILE, 'h-[64px] gap-1 border border-edge-strong')} onClick={onClick}>
      {icon}
      <span className="w-full truncate text-center">{label}</span>
    </button>
  );
}

function IndicatorsGlyph() {
  return (
    <svg viewBox="0 0 24 24" className={ICON} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 17c2.5 0 3.5-8 6-8s3 6 5.5 6S18 5 21 5" />
      <path d="M3 21h18" opacity="0.5" />
    </svg>
  );
}
