import type { NormalizedBar } from '@quantterminal/sdk';
import { Braces, ChevronDown, ChevronUp, CircleAlert, Eye, EyeOff, Settings2, X, type LucideIcon } from 'lucide-react';
import { useImperativeHandle, useRef, useState, type MouseEvent, type ReactNode, type Ref } from 'react';

import { PairMark } from '../coins/PairMark.tsx';
import { venueLabel } from '../live/markets.ts';
import { intervalLabel } from '../shell/intervalGroups.ts';
import { cn } from '../ui/cn.ts';
import { compactNumber } from './compactNumber.ts';
import { priceFormatter } from './priceFormat.ts';
import type { ChartSettings } from './settings.ts';

/** Where the pane's data comes from, shown as a dot beside the symbol. */
export type LegendStatus = 'live' | 'connecting' | 'reconnecting' | 'offline' | 'replay' | null;

/** What the legend says about the pane's series. */
export interface LegendInfo {
  symbol: string;
  venue: string;
  timeframe: string | null;
  /** A longer name, such as `Bitcoin / TetherUS`. */
  title?: string | null;
  status: LegendStatus;
}

/** One indicator or compared instrument in the legend. */
export interface LegendRow {
  key: string;
  /** The catalog id, or `compare`. */
  id: string;
  name: string;
  inputs: string;
  fullName: string;
  hidden: boolean;
  /** Values and their colours, in the order they arrive. */
  outputs: { name: string; color: string }[];
  /** Top of the indicator's own pane, or `null` on the price pane. */
  top: number | null;
  /** Compared instruments can only be removed. */
  removeOnly?: boolean;
  /** Set for the user's own scripts: whether it is still running, and why it stopped. */
  script?: { pending: boolean; error: string | null };
}

export type LegendAction = 'hide' | 'settings' | 'source' | 'remove';

/** Updates the numbers without a React render (crosshair moves and live ticks). */
export interface LegendHandle {
  /** `pointed`: the bar is the one under the crosshair, not the newest. */
  set(bar: NormalizedBar | null, previous: NormalizedBar | null, decimals: number, values: readonly string[], pointed: boolean): void;
}

const STATUS: Record<Exclude<LegendStatus, null>, { color: string; label: string }> = {
  live: { color: 'bg-up', label: 'Streaming live' },
  connecting: { color: 'bg-warn', label: 'Connecting' },
  reconnecting: { color: 'bg-warn', label: 'Reconnecting' },
  offline: { color: 'bg-down', label: 'Offline' },
  replay: { color: 'bg-mark', label: 'Replay' },
};

/** The change takes the colour of its direction; the prices stay neutral. */
const CHANGE = 'group-data-[tone=up]/legend:text-up group-data-[tone=down]/legend:text-down';
const ROW_BUTTON =
  'grid size-[18px] place-items-center rounded-sm text-ink-faint opacity-0 transition-opacity group-hover/row:opacity-100 hover:bg-panel-hover hover:text-ink focus-visible:opacity-100 phone:size-9 phone:text-ink phone:opacity-100';

type LegendSettings = Pick<ChartSettings, 'legendTitle' | 'legendValues' | 'legendChange' | 'legendVolume' | 'indicatorInputs' | 'indicatorValues'>;

interface ChartLegendProps {
  info: LegendInfo;
  rows: readonly LegendRow[];
  settings: LegendSettings;
  /** The phone's legend: larger, and a row shows its buttons after a tap. */
  phone?: boolean;
  onAction?: ((key: string, action: LegendAction) => void) | undefined;
  onMenu?: ((key: string, event: MouseEvent) => void) | undefined;
  children?: ReactNode;
  ref?: Ref<LegendHandle>;
}

/**
 * The top-left overlay of a chart pane: symbol, venue, timeframe, a status dot and the OHLCV of
 * the bar under the crosshair (the newest bar otherwise), then one line per indicator on the
 * price. Indicators with a pane of their own have their line at the top of that pane. Numbers
 * are written straight into the DOM.
 */
export function ChartLegend({ info, rows, settings, phone = false, onAction, onMenu, children, ref }: ChartLegendProps) {
  const fields = useRef<Record<string, HTMLSpanElement | null>>({});
  const values = useRef(new Map<string, HTMLSpanElement>());
  const order = useRef<string[]>([]);
  const rootRef = useRef<HTMLDivElement>(null);
  const [collapsed, setCollapsed] = useState(false);
  /** The row whose buttons a tap brought up. */
  const [tapped, setTapped] = useState<string | null>(null);
  order.current = rows.flatMap((row) => row.outputs.map((o) => `${row.key}/${o.name}`));

  useImperativeHandle(
    ref,
    () => ({
      set(bar, previous, decimals, texts, pointed) {
        if (rootRef.current !== null) rootRef.current.dataset.pointed = String(pointed);
        const f = fields.current;
        const text = (key: string, value: string) => {
          const el = f[key];
          if (el && el.textContent !== value) el.textContent = value;
        };
        if (bar === null) {
          for (const key of ['o', 'h', 'l', 'c', 'v', 'd']) text(key, '');
        } else {
          const price = priceFormatter(decimals);
          text('o', price(bar.open));
          text('h', price(bar.high));
          text('l', price(bar.low));
          text('c', price(bar.close));
          text('v', compactNumber(bar.volume));
          const base = previous?.close ?? bar.open;
          const change = bar.close - base;
          const pct = base === 0 ? 0 : (change / base) * 100;
          const sign = change > 0 ? '+' : change < 0 ? '−' : '';
          text('d', `${sign}${price(Math.abs(change))} (${sign}${Math.abs(pct).toFixed(2)}%)`);
          const tone = change > 0 ? 'up' : change < 0 ? 'down' : 'flat';
          if (rootRef.current !== null && rootRef.current.dataset.tone !== tone) rootRef.current.dataset.tone = tone;
        }
        order.current.forEach((key, i) => {
          const el = values.current.get(key);
          const next = texts[i] ?? '';
          if (el !== undefined && el.textContent !== next) el.textContent = next;
        });
      },
    }),
    [],
  );

  const field = (key: string) => (el: HTMLSpanElement | null) => void (fields.current[key] = el);
  const status = info.status === null ? null : STATUS[info.status];
  const onPrice = rows.filter((row) => row.top === null);
  const line = (row: LegendRow) => (
    <div
      key={row.key}
      data-testid="legend-indicator"
      data-indicator={row.id}
      data-key={row.key}
      data-hidden={row.hidden}
      className={cn('group/row pointer-events-auto flex w-fit max-w-full items-center gap-x-2 rounded-sm bg-panel/65', phone && 'min-h-[26px]', phone && tapped === row.key && 'rounded-lg bg-panel-raised pl-2')}
      onClick={() => phone && setTapped((key) => (key === row.key ? null : row.key))}
      onDoubleClick={() => row.removeOnly !== true && onAction?.(row.key, 'settings')}
      onContextMenu={(e) => {
        if (onMenu === undefined || row.removeOnly === true) return;
        e.preventDefault();
        e.stopPropagation();
        onMenu(row.key, e);
      }}
    >
      <span title={row.fullName} className={cn('cursor-default whitespace-nowrap text-ink-muted', row.hidden && 'opacity-45')}>
        {row.name}
        {settings.indicatorInputs && row.inputs !== '' && <span className="text-ink-faint"> {row.inputs}</span>}
      </span>
      {phone && row.hidden && tapped !== row.key && <EyeOff role="img" aria-label="Hidden" className="size-4 text-ink-muted" strokeWidth={1.6} />}
      {settings.indicatorValues && !row.hidden && row.outputs.length > 0 && (
        <span className={cn('tnum flex gap-x-2 whitespace-nowrap', phone && 'overflow-hidden', phone && tapped === row.key && 'hidden')}>
          {row.outputs.map((o) => (
            <span
              key={o.name}
              title={o.name}
              style={{ color: o.color }}
              ref={(el) => {
                const key = `${row.key}/${o.name}`;
                if (el === null) values.current.delete(key);
                else values.current.set(key, el);
              }}
            />
          ))}
        </span>
      )}
      {row.script?.pending === true && <span role="status" aria-label={`${row.name} is running`} title="Running" className="size-2.5 animate-spin rounded-full border border-ink-faint border-t-transparent" />}
      {row.script?.error != null && (
        <button
          type="button"
          data-testid="legend-indicator-error"
          title={row.script.error}
          aria-label={`${row.name}: ${row.script.error}`}
          className="grid size-[18px] shrink-0 place-items-center rounded-sm text-down hover:bg-panel-hover"
          onClick={() => onAction?.(row.key, 'source')}
        >
          <CircleAlert className="size-3.5" />
        </button>
      )}
      {onAction !== undefined && (!phone || tapped === row.key) && (
        <span className="flex items-center" onClick={(e) => e.stopPropagation()}>
          {row.removeOnly !== true && (
            <>
              <RowButton icon={row.hidden ? EyeOff : Eye} testId="legend-indicator-hide" label={`${row.hidden ? 'Show' : 'Hide'} ${row.name}`} onClick={() => onAction(row.key, 'hide')} />
              <RowButton icon={Settings2} testId="legend-indicator-settings" label={`Settings of ${row.name}`} onClick={() => onAction(row.key, 'settings')} />
              {row.script !== undefined && <RowButton icon={Braces} testId="legend-indicator-source" label={`Code of ${row.name}`} onClick={() => onAction(row.key, 'source')} />}
            </>
          )}
          <RowButton icon={X} testId="legend-indicator-remove" label={`Remove ${row.name}`} onClick={() => onAction(row.key, 'remove')} />
        </span>
      )}
    </div>
  );

  return (
    <>
      <div className="pointer-events-none absolute inset-0 z-[2] [container-type:size]">
        <div
          ref={rootRef}
          data-testid="chart-legend"
          data-tone="flat"
          data-pointed="false"
          className="group/legend pointer-events-none absolute top-2.5 left-3 flex max-w-[calc(100%-7.5rem)] flex-col gap-0.5 text-[13px] leading-[18px] select-none phone:max-w-[calc(100%-5.75rem)]"
        >
          {phone ? (
            <>
              <div className={cn('flex min-w-0 items-center gap-2', !settings.legendTitle && 'hidden')}>
                <PairMark instrument={`${info.symbol}@${info.venue}`} size={20} />
                <span data-testid="legend-symbol" className="truncate text-[17px] leading-6 font-semibold text-ink">
                  {info.symbol}
                </span>
                {status !== null && (
                  <span data-testid="legend-status" data-state={info.status} aria-label={status.label} className="flex h-5 shrink-0 items-center gap-1.5 rounded-full bg-panel-raised px-1.5 text-[12px] text-ink-muted">
                    <span className={cn('size-2 rounded-full', status.color)} />
                    {info.status !== 'live' && <span className="hidden pr-0.5 roomy:inline">{status.label}</span>}
                  </span>
                )}
              </div>
              <div className="tnum flex min-w-0 flex-wrap items-baseline gap-x-2 text-[15px] leading-5 *:whitespace-nowrap">
                <span className={CHANGE} data-testid="legend-close" ref={field('c')} />
                <span className={cn('text-[13px]', CHANGE, !settings.legendChange && 'hidden')} data-testid="legend-change" ref={field('d')} />
              </div>
              {/* The rest of the bar, once the crosshair is on one. */}
              <div className={cn('tnum hidden flex-wrap gap-x-2 text-ink *:whitespace-nowrap', settings.legendValues && 'group-data-[pointed=true]/legend:flex')}>
                <span>
                  <b className="font-normal text-ink-faint">O</b> <span ref={field('o')} />
                </span>
                <span>
                  <b className="font-normal text-ink-faint">H</b> <span ref={field('h')} />
                </span>
                <span>
                  <b className="font-normal text-ink-faint">L</b> <span ref={field('l')} />
                </span>
                <span className={cn(!settings.legendVolume && 'hidden')}>
                  <b className="font-normal text-ink-faint">Vol</b> <span ref={field('v')} />
                </span>
              </div>
            </>
          ) : (
            <div className="flex min-w-0 flex-wrap items-center gap-x-2">
              <span className={cn('flex items-center gap-1.5 font-medium text-ink', !settings.legendTitle && 'hidden')} title={info.title ?? undefined}>
                <PairMark instrument={`${info.symbol}@${info.venue}`} size={18} className="mr-0.5" />
                <span data-testid="legend-symbol" className="text-[14px] font-semibold">
                  {info.symbol}
                </span>
                {info.timeframe !== null && <span className="text-ink-muted">{intervalLabel(info.timeframe)}</span>}
                <span className="hidden text-ink-muted roomy:inline">{venueLabel(info.venue)}</span>
                {status !== null && (
                  <span
                    data-testid="legend-status"
                    data-state={info.status}
                    aria-label={status.label}
                    title={status.label}
                    className={cn('pointer-events-auto inline-block size-1.5 rounded-full', status.color)}
                  />
                )}
              </span>
              <span className="tnum flex flex-wrap items-center gap-x-2 text-ink-muted *:whitespace-nowrap">
                <span className={cn('hidden flex-wrap gap-x-2', settings.legendValues && 'roomy:flex')}>
                  <span>
                    <b className="font-normal text-ink-faint">O</b> <span className="text-ink" ref={field('o')} />
                  </span>
                  <span>
                    <b className="font-normal text-ink-faint">H</b> <span className="text-ink" ref={field('h')} />
                  </span>
                  <span>
                    <b className="font-normal text-ink-faint">L</b> <span className="text-ink" ref={field('l')} />
                  </span>
                  <span>
                    <b className="font-normal text-ink-faint">C</b> <span className="text-ink" data-testid="legend-close" ref={field('c')} />
                  </span>
                </span>
                <span className={cn(CHANGE, !settings.legendChange && 'hidden')} data-testid="legend-change" ref={field('d')} />
                <span className={cn('hidden', settings.legendVolume && 'roomy:inline')}>
                  <b className="font-normal text-ink-faint">Vol</b> <span ref={field('v')} className="text-ink-muted" />
                </span>
              </span>
            </div>
          )}
          {children !== undefined && <div className="pointer-events-auto my-1 hidden self-start roomy:block">{children}</div>}
          {!collapsed && onPrice.map(line)}
          {onPrice.length > 1 && (
            <button
              type="button"
              data-testid="legend-collapse"
              aria-expanded={!collapsed}
              aria-label={collapsed ? 'Show indicator titles' : 'Hide indicator titles'}
              className="pointer-events-auto mt-0.5 flex h-[18px] w-fit items-center gap-1 rounded bg-panel-raised/80 px-1 text-[12px] text-ink-muted hover:bg-panel-hover hover:text-ink phone:mt-1 phone:h-7 phone:min-w-8 phone:justify-center phone:rounded-lg phone:border phone:border-edge-strong phone:bg-panel phone:text-[13px]"
              onClick={() => setCollapsed((c) => !c)}
            >
              {collapsed ? <ChevronDown className="size-3 phone:size-4" /> : <ChevronUp className="size-3 phone:size-4" />}
              {collapsed && onPrice.length}
            </button>
          )}
        </div>
      </div>
      {rows.map((row) =>
        row.top === null ? null : (
          <div key={row.key} className="pointer-events-none absolute left-3 z-[2] max-w-[calc(100%-5rem)] text-[13px] leading-[18px] select-none" style={{ top: row.top + 5 }}>
            {line(row)}
          </div>
        ),
      )}
    </>
  );
}

function RowButton({ icon: Icon, testId, label, onClick }: { icon: LucideIcon; testId: string; label: string; onClick: () => void }) {
  return (
    <button type="button" data-testid={testId} aria-label={label} title={label} className={ROW_BUTTON} onClick={onClick} onDoubleClick={(e) => e.stopPropagation()}>
      <Icon className="size-3 phone:size-[18px]" />
    </button>
  );
}
