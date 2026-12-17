import type { MacroEvent, MarketStore } from '@quantterminal/sdk';
import { useEffect, useState } from 'react';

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
  return (
    <div data-testid="calendar-panel" className="flex flex-col gap-2 p-3 text-xs">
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
        <span className="text-ink-muted">
          No events. Load the FRED release calendar with <code>quantterminal market LAKE calendar --export calendar.parquet</code> and import it.
        </span>
      ) : (
        <table data-testid="calendar-table" className="self-start border-collapse">
          <thead>
            <tr className="text-ink-muted">
              <th className="px-2 text-left font-normal">Time (UTC)</th>
              <th className="px-2 text-left font-normal">Country</th>
              <th className="px-2 text-left font-normal">Event</th>
              <th className="px-2 text-left font-normal">Impact</th>
              <th className="px-2 text-right font-normal">Actual</th>
              <th className="px-2 text-right font-normal">Forecast</th>
              <th className="px-2 text-right font-normal">Previous</th>
              <th className="px-2 text-right font-normal">Surprise</th>
            </tr>
          </thead>
          <tbody>
            {events.map((e) => {
              const s = surprise(e);
              return (
                <tr key={e.event_id} data-testid="calendar-event" data-id={e.event_id} className={e.ts > now ? '' : 'text-ink-muted'}>
                  <td className="px-2 py-0.5 tabular-nums">{formatTime(e.ts)}</td>
                  <td className="px-2 py-0.5">{e.country}</td>
                  <td className="px-2 py-0.5 text-ink">{e.name}</td>
                  <td className="px-2 py-0.5">
                    <span className="inline-block h-2 w-2 rounded-sm" style={{ background: IMPORTANCE_COLORS[e.importance] }} /> {IMPORTANCE_LABELS[e.importance]}
                  </td>
                  <td className="px-2 py-0.5 text-right tabular-nums text-ink">{value(e.actual, e.unit)}</td>
                  <td className="px-2 py-0.5 text-right tabular-nums">{value(e.forecast, e.unit)}</td>
                  <td className="px-2 py-0.5 text-right tabular-nums">{value(e.previous, e.unit)}</td>
                  <td className={`px-2 py-0.5 text-right tabular-nums ${s === null ? '' : s > 0 ? 'text-up' : s < 0 ? 'text-down' : ''}`}>
                    {s === null ? '' : `${s > 0 ? '+' : ''}${formatNumber(s, 2)}`}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}
