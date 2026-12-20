import type { MacroEvent, MarketStore } from '@quantterminal/sdk';
import { CalendarX } from 'lucide-react';
import { Fragment, useEffect, useState } from 'react';

import { cn } from '../ui/cn.ts';
import { EMPTY_ACTION, EmptyState } from '../ui/EmptyState.tsx';
import { formatNumber, formatTime } from '../ui/format.ts';
import { IMPORTANCE_COLORS, IMPORTANCE_LABELS, surprise } from './calendar.ts';
import { MarketImport } from './MarketImport.tsx';

interface CalendarPanelProps {
  store: MarketStore | null;
  /** Whether events are drawn on the charts. */
  showOnCharts: boolean;
  onShowOnCharts: (show: boolean) => void;
  /** The events matching the filters (drawn on the charts when shown). */
  onEvents: (events: MacroEvent[]) => void;
  version: number;
  onWritten: () => void;
}

const select = 'rounded border border-panel-edge bg-panel px-2 py-0.5';

const value = (v: number | null, unit: string | null) => (v === null ? '—' : `${formatNumber(v, Math.abs(v) >= 1000 ? 0 : 2)}${unit === '%' ? '%' : ''}`);

const DAY = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const CLOCK = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'UTC' });

/** Events grouped by UTC day, in the order given. */
function byDay(events: readonly MacroEvent[]): [string, MacroEvent[]][] {
  const days = new Map<string, MacroEvent[]>();
  for (const e of events) {
    const day = DAY.format(e.ts);
    days.set(day, [...(days.get(day) ?? []), e]);
  }
  return [...days];
}

export const CALENDAR_CLI = 'uv run quantterminal market LAKE calendar --start 2026-01-01 --end 2026-12-31 --export calendar.parquet';

/** Macro economic calendar: releases with actual, forecast and previous values, filters, and chart markers. */
export function CalendarPanel({ store, showOnCharts, onShowOnCharts, onEvents, version, onWritten }: CalendarPanelProps) {
  const [events, setEvents] = useState<MacroEvent[]>([]);
  const [countries, setCountries] = useState<string[]>([]);
  const [country, setCountry] = useState('');
  const [minImportance, setMinImportance] = useState<1 | 2 | 3>(1);
  const [local, setLocal] = useState(0);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (store === null) return;
    let live = true;
    Promise.all([store.macroEvents({ minImportance, ...(country === '' ? {} : { countries: [country] }) }), store.macroCountries()])
      .then(([e, c]) => {
        if (!live) return;
        setEvents(e);
        setCountries(c);
        onEvents(e);
      })
      .catch((e: unknown) => live && setError(String(e)));
    return () => {
      live = false;
    };
  }, [store, minImportance, country, version, local, onEvents]);

  const now = Date.now();
  const filtered = minImportance > 1 || country !== '';
  return (
    <div data-testid="calendar-panel" className="flex h-full flex-col gap-2 overflow-y-auto p-3 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-1">
          Importance
          <select data-testid="calendar-importance" className={select} value={minImportance} onChange={(e) => setMinImportance(Number(e.target.value) as 1 | 2 | 3)}>
            <option value={1}>All</option>
            <option value={2}>Medium and high</option>
            <option value={3}>High</option>
          </select>
        </label>
        <label className="flex items-center gap-1">
          Country
          <select data-testid="calendar-country" className={select} value={country} onChange={(e) => setCountry(e.target.value)}>
            <option value="">All</option>
            {countries.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          data-testid="calendar-show"
          aria-pressed={showOnCharts}
          className={`rounded border px-2 py-0.5 ${showOnCharts ? 'border-accent text-accent' : 'border-panel-edge text-ink-muted'}`}
          onClick={() => onShowOnCharts(!showOnCharts)}
        >
          {showOnCharts ? 'Shown on charts' : 'Show on charts'}
        </button>
        <span data-testid="calendar-count" className="text-ink-muted">
          {events.length} events
        </span>
        <span className="ml-auto">
          <MarketImport
            store={store}
            label="Import calendar"
            testId="calendar-import"
            onImported={() => {
              onWritten();
              setLocal((n) => n + 1);
            }}
          />
        </span>
      </div>
      {error !== null && <span className="text-down">{error}</span>}
      {events.length === 0 ? (
        filtered ? (
          <EmptyState
            icon={CalendarX}
            title="No events match these filters"
            testId="calendar-empty"
            action={
              <button
                type="button"
                className={EMPTY_ACTION}
                onClick={() => {
                  setMinImportance(1);
                  setCountry('');
                }}
              >
                Show all events
              </button>
            }
          >
            Lower the importance or pick another country.
          </EmptyState>
        ) : (
          <EmptyState
            icon={CalendarX}
            title="No economic events loaded"
            testId="calendar-empty"
            cli={CALENDAR_CLI}
            action={
              <label htmlFor="calendar-import" aria-disabled={store === null} className={cn(EMPTY_ACTION, store === null && 'pointer-events-none opacity-45')}>
                Import calendar
              </label>
            }
          >
            Import a release calendar (Parquet or CSV) to list releases and mark them on the charts.
          </EmptyState>
        )
      ) : (
        <table data-testid="calendar-table" className="tnum w-full border-collapse">
          <thead className="sticky top-0 z-10 bg-panel">
            <tr className="border-b border-panel-edge text-[11px] text-ink-faint">
              <th className="py-1.5 pr-2 pl-1 text-left font-normal">Time (UTC)</th>
              <th className="px-2 text-left font-normal">Country</th>
              <th className="px-2 text-left font-normal">Event</th>
              <th className="px-2 text-left font-normal">Impact</th>
              <th className="px-2 text-right font-normal">Actual</th>
              <th className="px-2 text-right font-normal">Forecast</th>
              <th className="px-2 text-right font-normal">Previous</th>
              <th className="py-1.5 pr-1 pl-2 text-right font-normal">Surprise</th>
            </tr>
          </thead>
          <tbody>
            {byDay(events).map(([day, list]) => (
              <Fragment key={day}>
                <tr data-testid="calendar-day">
                  <th colSpan={8} className="bg-panel-raised/70 px-1 pt-2.5 pb-1 text-left text-[11px] font-medium text-ink-muted">
                    {day}
                  </th>
                </tr>
                {list.map((e) => {
                  const s = surprise(e);
                  return (
                    <tr key={e.event_id} data-testid="calendar-event" data-id={e.event_id} data-utc={formatTime(e.ts)} className={cn('border-b border-panel-edge/60', e.ts > now ? '' : 'text-ink-muted')}>
                      <td className="py-1 pr-2 pl-1">{CLOCK.format(e.ts)}</td>
                      <td className="px-2 py-1">{e.country}</td>
                      <td className="px-2 py-1 text-ink">{e.name}</td>
                      <td className="px-2 py-1 whitespace-nowrap">
                        <span className="inline-block h-2 w-2 rounded-sm" style={{ background: IMPORTANCE_COLORS[e.importance] }} /> {IMPORTANCE_LABELS[e.importance]}
                      </td>
                      <td className="px-2 py-1 text-right text-ink">{value(e.actual, e.unit)}</td>
                      <td className="px-2 py-1 text-right">{value(e.forecast, e.unit)}</td>
                      <td className="px-2 py-1 text-right">{value(e.previous, e.unit)}</td>
                      <td className={cn('py-1 pr-1 pl-2 text-right', s === null ? 'text-ink-faint' : s > 0 ? 'text-up' : s < 0 ? 'text-down' : '')}>
                        {s === null ? '—' : `${s > 0 ? '+' : ''}${formatNumber(s, 2)}`}
                      </td>
                    </tr>
                  );
                })}
              </Fragment>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
