import type { NormalizedBar } from '@quantterminal/sdk';
import { Eye, EyeOff, Lock, LockOpen, Settings2, Trash2, type LucideIcon } from 'lucide-react';
import { useState, useSyncExternalStore, type ReactNode } from 'react';

import { compactNumber } from '../chart/compactNumber.ts';
import type { DateStyle } from '../chart/dateStyle.ts';
import type { HoverStore } from '../chart/hover.ts';
import { priceFormatter } from '../chart/priceFormat.ts';
import { axisTimeLabel } from '../chart/timeFormat.ts';
import { PairMark } from '../coins/PairMark.tsx';
import { DRAWING_LABELS, styleOf, type Drawing } from '../drawings/model.ts';
import { valueFormatter } from '../indicators/format.ts';
import { outputLabel, type ChartIndicator } from '../indicators/instance.ts';
import { cn } from '../ui/cn.ts';
import { ToolIcon } from './toolIcons.tsx';

export type ObjectAction = 'settings' | 'hide' | 'lock' | 'delete' | 'select';

interface ObjectsPanelProps {
  instrument: string | null;
  bars: readonly NormalizedBar[];
  decimals: number;
  timeZone: string;
  dates: DateStyle;
  indicators: readonly ChartIndicator[];
  drawings: readonly Drawing[];
  selected: string | null;
  hover: HoverStore;
  onIndicator: (key: string, action: 'settings' | 'hide' | 'remove') => void;
  onDrawing: (drawing: Drawing, action: ObjectAction) => void;
  onSymbol: () => void;
}

const TABS = [
  { id: 'objects', label: 'Objects' },
  { id: 'data', label: 'Data' },
] as const;

/** What is on the active chart, as a list to hide, lock, change or remove; and every value of the bar under the crosshair. */
export function ObjectsPanel(p: ObjectsPanelProps) {
  const [tab, setTab] = useState<(typeof TABS)[number]['id']>('objects');
  return (
    <div data-testid="objects-panel" className="flex min-h-0 flex-1 flex-col">
      <div role="tablist" className="mx-3 mb-2 flex shrink-0 gap-1 rounded-lg bg-panel-raised p-0.5">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            data-testid={`objects-tab-${t.id}`}
            aria-selected={tab === t.id}
            className="h-7 flex-1 rounded-md text-[14px] text-ink-muted hover:text-ink aria-selected:bg-edge-strong aria-selected:text-ink"
            onClick={() => setTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">{tab === 'objects' ? <Objects {...p} /> : <DataWindow {...p} />}</div>
    </div>
  );
}

const ROW = 'group flex h-8 items-center gap-2 rounded-md px-2 text-[14px] hover:bg-panel-hover';

function Heading({ children }: { children: ReactNode }) {
  return <h3 className="px-2 pt-3 pb-1 text-[13px] text-ink-faint">{children}</h3>;
}

function Act({ icon: Icon, label, on = false, testId, onClick }: { icon: LucideIcon; label: string; on?: boolean; testId: string; onClick: () => void }) {
  return (
    <button
      type="button"
      data-testid={testId}
      aria-label={label}
      title={label}
      className={cn('grid size-6 shrink-0 place-items-center rounded text-ink-muted hover:bg-edge-strong hover:text-ink focus-visible:opacity-100', !on && 'opacity-0 group-hover:opacity-100')}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
    >
      <Icon className="size-3.5" />
    </button>
  );
}

function Objects({ instrument, indicators, drawings, selected, onIndicator, onDrawing, onSymbol }: ObjectsPanelProps) {
  if (instrument === null) return <p className="px-2 py-6 text-center text-[14px] text-ink-muted">Pick a symbol to see what is on its chart.</p>;
  return (
    <>
      <button type="button" className={cn(ROW, 'w-full text-left')} onClick={onSymbol}>
        <PairMark instrument={instrument} size={18} />
        <span className="font-medium">{instrument.split('@')[0]}</span>
      </button>
      <Heading>Indicators</Heading>
      {indicators.length === 0 && <p className="px-2 py-1 text-[13.5px] text-ink-muted">None on this chart</p>}
      {indicators.map((i) => (
        <div key={i.key} data-testid="object-indicator" data-indicator={i.spec.id} data-hidden={i.hidden} className={ROW} onDoubleClick={() => onIndicator(i.key, 'settings')}>
          <span className="size-2 shrink-0 rounded-full" style={{ background: Object.values(i.look.plots)[0]?.color }} />
          <span title={i.spec.name} className={cn('min-w-0 flex-1 truncate', i.hidden && 'text-ink-faint')}>
            {i.title.short} <span className="text-ink-faint">{i.title.inputs}</span>
          </span>
          <Act icon={Settings2} label="Settings" testId="object-settings" onClick={() => onIndicator(i.key, 'settings')} />
          <Act icon={i.hidden ? EyeOff : Eye} label={i.hidden ? 'Show' : 'Hide'} on={i.hidden} testId="object-hide" onClick={() => onIndicator(i.key, 'hide')} />
          <Act icon={Trash2} label="Remove" testId="object-remove" onClick={() => onIndicator(i.key, 'remove')} />
        </div>
      ))}
      <Heading>Drawings</Heading>
      {drawings.length === 0 && <p className="px-2 py-1 text-[13.5px] text-ink-muted">None on this chart</p>}
      {drawings.toReversed().map((d) => {
        const hidden = d.hidden === true;
        const locked = d.locked === true;
        return (
          <div
            key={d.id}
            data-testid="object-drawing"
            data-kind={d.kind}
            data-hidden={hidden}
            aria-current={selected === d.id}
            className={cn(ROW, 'cursor-default aria-current:bg-edge-strong')}
            onClick={() => onDrawing(d, 'select')}
            onDoubleClick={() => onDrawing(d, 'settings')}
          >
            <span className="shrink-0" style={{ color: styleOf(d).color }}>
              <ToolIcon tool={d.kind} className="size-4" />
            </span>
            <span className={cn('min-w-0 flex-1 truncate', hidden && 'text-ink-faint')}>
              {DRAWING_LABELS[d.kind]}
              {d.text !== undefined && d.text !== '' && <span className="text-ink-faint"> {d.text}</span>}
            </span>
            <Act icon={locked ? Lock : LockOpen} label={locked ? 'Unlock' : 'Lock'} on={locked} testId="object-lock" onClick={() => onDrawing(d, 'lock')} />
            <Act icon={hidden ? EyeOff : Eye} label={hidden ? 'Show' : 'Hide'} on={hidden} testId="object-hide" onClick={() => onDrawing(d, 'hide')} />
            <Act icon={Trash2} label="Remove" testId="object-remove" onClick={() => onDrawing(d, 'delete')} />
          </div>
        );
      })}
    </>
  );
}

function Value({ label, value, color }: { label: string; value: string; color?: string | undefined }) {
  return (
    <div className="flex min-h-7 items-center gap-3 px-2 text-[13.5px]">
      <dt className="min-w-0 flex-1 truncate text-ink-muted">{label}</dt>
      <dd className="tnum" style={color === undefined ? undefined : { color }}>
        {value}
      </dd>
    </div>
  );
}

function DataWindow({ bars, decimals, timeZone, dates, indicators, hover }: ObjectsPanelProps) {
  const index = useSyncExternalStore(hover.subscribe, hover.get);
  const at = index !== null && index < bars.length ? index : bars.length - 1;
  const bar = bars[at];
  if (bar === undefined) return <p className="px-2 py-6 text-center text-[14px] text-ink-muted">No bars on this chart.</p>;
  const price = priceFormatter(decimals);
  const base = bars[at - 1]?.close ?? bar.open;
  const change = bar.close - base;
  const sign = change > 0 ? '+' : change < 0 ? '−' : '';
  return (
    <dl data-testid="data-window" data-index={at}>
      <Value label={index === null ? 'Newest bar' : 'Bar'} value={axisTimeLabel(bar.ts_open, timeZone, dates)} />
      <Value label="Open" value={price(bar.open)} />
      <Value label="High" value={price(bar.high)} />
      <Value label="Low" value={price(bar.low)} />
      <Value label="Close" value={price(bar.close)} />
      <Value label="Change" value={`${sign}${price(Math.abs(change))} (${sign}${base === 0 ? '0.00' : Math.abs((change / base) * 100).toFixed(2)}%)`} color={change > 0 ? 'var(--color-up)' : change < 0 ? 'var(--color-down)' : undefined} />
      <Value label="Volume" value={compactNumber(bar.volume)} />
      {bar.trades_count > 0 && <Value label="Trades" value={bar.trades_count.toLocaleString('en-US')} />}
      {bar.funding_rate !== undefined && <Value label="Funding rate" value={`${(bar.funding_rate * 100).toFixed(4)}%`} />}
      {bar.open_interest !== undefined && <Value label="Open interest" value={compactNumber(bar.open_interest)} />}
      {indicators.map((i) => {
        const format = valueFormatter(i, decimals);
        return (
          <div key={i.key}>
            <Heading>
              {i.title.short} {i.title.inputs}
            </Heading>
            {i.series.map((s) => {
              if (i.spec.category !== 'pattern' && i.look.plots[s.name] === undefined) return null;
              const value = s.values[at - s.offset];
              return <Value key={s.name} label={outputLabel(i.spec, s.name)} value={value === undefined || !Number.isFinite(value) ? '∅' : format(value)} color={i.look.plots[s.name]?.color} />;
            })}
          </div>
        );
      })}
    </dl>
  );
}
