import type { NormalizedBar } from '@quantterminal/sdk';
import { X } from 'lucide-react';
import { useImperativeHandle, useRef, type ReactNode, type Ref } from 'react';

import { PairMark } from '../coins/PairMark.tsx';
import { venueLabel } from '../live/markets.ts';
import { cn } from '../ui/cn.ts';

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

/** One indicator line in the legend. */
export interface LegendIndicator {
  id: string;
  name: string;
  /** Output names and their line colours, in the order values arrive. */
  outputs: { name: string; color: string }[];
}

/** Updates the numbers without a React render (crosshair moves and live ticks). */
export interface LegendHandle {
  set(bar: NormalizedBar | null, previous: NormalizedBar | null, decimals: number, values: readonly (number | null)[]): void;
}

const STATUS: Record<Exclude<LegendStatus, null>, { color: string; label: string }> = {
  live: { color: 'bg-up', label: 'Streaming live' },
  connecting: { color: 'bg-warn', label: 'Connecting' },
  reconnecting: { color: 'bg-warn', label: 'Reconnecting' },
  offline: { color: 'bg-down', label: 'Offline' },
  replay: { color: 'bg-mark', label: 'Replay' },
};

/** `1.23K`, `4.5M`, `6.78B`: volume in at most four significant figures. */
export function compactNumber(value: number): string {
  const abs = Math.abs(value);
  for (const [unit, size] of [
    ['T', 1e12],
    ['B', 1e9],
    ['M', 1e6],
    ['K', 1e3],
  ] as const) {
    if (abs >= size) return `${(value / size).toFixed(abs / size >= 100 ? 1 : 2)}${unit}`;
  }
  return abs >= 100 ? value.toFixed(0) : value.toFixed(abs >= 1 ? 2 : 4);
}

/** The change takes the colour of its direction; the prices stay neutral. */
const CHANGE = 'group-data-[tone=up]/legend:text-up group-data-[tone=down]/legend:text-down';

const formatPrice = (value: number, decimals: number) =>
  value.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });

interface ChartLegendProps {
  info: LegendInfo;
  indicators: readonly LegendIndicator[];
  onRemoveIndicator?: ((id: string, index: number) => void) | undefined;
  children?: ReactNode;
  ref?: Ref<LegendHandle>;
}

/**
 * The top-left overlay of a chart pane: symbol, venue, timeframe, a status dot and the OHLCV of
 * the bar under the crosshair (the newest bar otherwise), then one line per indicator with its
 * values and a remove button. Numbers are written straight into the DOM.
 */
export function ChartLegend({ info, indicators, onRemoveIndicator, children, ref }: ChartLegendProps) {
  const fields = useRef<Record<string, HTMLSpanElement | null>>({});
  const valueRefs = useRef<(HTMLSpanElement | null)[]>([]);
  const rootRef = useRef<HTMLDivElement>(null);

  useImperativeHandle(
    ref,
    () => ({
      set(bar, previous, decimals, values) {
        const f = fields.current;
        const text = (key: string, value: string) => {
          const el = f[key];
          if (el && el.textContent !== value) el.textContent = value;
        };
        if (bar === null) {
          for (const key of ['o', 'h', 'l', 'c', 'v', 'd']) text(key, '');
        } else {
          text('o', formatPrice(bar.open, decimals));
          text('h', formatPrice(bar.high, decimals));
          text('l', formatPrice(bar.low, decimals));
          text('c', formatPrice(bar.close, decimals));
          text('v', compactNumber(bar.volume));
          const base = previous?.close ?? bar.open;
          const change = bar.close - base;
          const pct = base === 0 ? 0 : (change / base) * 100;
          const sign = change > 0 ? '+' : change < 0 ? '−' : '';
          text('d', `${sign}${formatPrice(Math.abs(change), decimals)} (${sign}${Math.abs(pct).toFixed(2)}%)`);
          const tone = change > 0 ? 'up' : change < 0 ? 'down' : 'flat';
          if (rootRef.current !== null && rootRef.current.dataset.tone !== tone) rootRef.current.dataset.tone = tone;
        }
        valueRefs.current.forEach((el, i) => {
          if (el === null) return;
          const v = values[i];
          const next = v === null || v === undefined || !Number.isFinite(v) ? '∅' : formatPrice(v, Math.max(2, Math.min(decimals, 6)));
          if (el.textContent !== next) el.textContent = next;
        });
      },
    }),
    [],
  );

  const status = info.status === null ? null : STATUS[info.status];
  let output = 0;
  valueRefs.current.length = indicators.reduce((n, i) => n + i.outputs.length, 0);
  return (
    <div
      ref={rootRef}
      data-testid="chart-legend"
      data-tone="flat"
      className="group/legend pointer-events-none absolute top-2.5 left-3 z-[2] flex max-w-[calc(100%-5rem)] flex-col gap-0.5 text-[12px] leading-[18px] select-none"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2">
        <span className="flex items-center gap-1.5 font-medium text-ink" title={info.title ?? undefined}>
          <PairMark instrument={`${info.symbol}@${info.venue}`} size={18} className="mr-0.5" />
          <span data-testid="legend-symbol" className="text-[13px] font-semibold">
            {info.symbol}
          </span>
          {info.timeframe !== null && <span className="text-ink-muted">{info.timeframe}</span>}
          <span className="text-ink-muted">{venueLabel(info.venue)}</span>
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
        <span className="tnum flex items-center gap-x-2 text-ink-muted">
          <span>
            <b className="font-normal text-ink-faint">O</b> <span className="text-ink" ref={(el) => void (fields.current.o = el)} />
          </span>
          <span>
            <b className="font-normal text-ink-faint">H</b> <span className="text-ink" ref={(el) => void (fields.current.h = el)} />
          </span>
          <span>
            <b className="font-normal text-ink-faint">L</b> <span className="text-ink" ref={(el) => void (fields.current.l = el)} />
          </span>
          <span>
            <b className="font-normal text-ink-faint">C</b> <span className="text-ink" data-testid="legend-close" ref={(el) => void (fields.current.c = el)} />
          </span>
          <span className={CHANGE} data-testid="legend-change" ref={(el) => void (fields.current.d = el)} />
          <span>
            <b className="font-normal text-ink-faint">Vol</b> <span ref={(el) => void (fields.current.v = el)} className="text-ink-muted" />
          </span>
        </span>
      </div>
      {indicators.map((indicator, row) => (
        <div key={`${indicator.id}:${row}`} data-testid="legend-indicator" data-indicator={indicator.id} className="group/row flex items-center gap-x-2">
          <span className="text-ink-muted">{indicator.name}</span>
          <span className="tnum flex gap-x-2">
            {indicator.outputs.map((o) => {
              const at = output++;
              return (
                <span key={o.name} title={o.name} style={{ color: o.color }} ref={(el) => void (valueRefs.current[at] = el)} />
              );
            })}
          </span>
          {onRemoveIndicator !== undefined && (
            <button
              type="button"
              data-testid="legend-indicator-remove"
              aria-label={`Remove ${indicator.name}`}
              title="Remove"
              className="pointer-events-auto rounded-sm p-0.5 text-ink-faint opacity-0 transition-opacity group-hover/row:opacity-100 hover:bg-panel-hover hover:text-ink focus-visible:opacity-100"
              onClick={() => onRemoveIndicator(indicator.id, row)}
            >
              <X className="size-3" />
            </button>
          )}
        </div>
      ))}
      {children !== undefined && <div className="pointer-events-auto mt-1 self-start">{children}</div>}
    </div>
  );
}
