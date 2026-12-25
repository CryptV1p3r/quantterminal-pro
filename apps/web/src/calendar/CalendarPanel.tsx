import type { MacroEvent, MarketStore } from '@quantterminal/sdk';
import { ArrowDown, ArrowUp, CalendarX, ChartCandlestick, ChevronDown, ChevronLeft, ChevronRight, CloudOff, ExternalLink, Globe, LoaderCircle, RefreshCw, Shapes } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { clockText } from '../chart/dateStyle.ts';
import { partsAt } from '../chart/timeFormat.ts';
import { CountryMark } from '../coins/PairMark.tsx';
import { marketFeeds } from '../heatmap/feeds.ts';
import { MarketImport } from '../market/MarketImport.tsx';
import { zoneChoices, zoneOffset } from '../shell/BottomBar.tsx';
import { cn } from '../ui/cn.ts';
import { EMPTY_ACTION, EmptyState } from '../ui/EmptyState.tsx';
import { formatTime } from '../ui/format.ts';
import { Menu, MenuCheckboxItem, MenuContent, MenuItem, MenuLabel, MenuRadioGroup, MenuRadioItem, MenuSeparator, MenuTrigger, Popover, PopoverContent, PopoverTrigger, Tip } from '../ui/primitives.tsx';
import { Segments } from '../ui/Segments.tsx';
import { eventIndicator, isLive, readingOf, WEEK_SOURCE } from './events.ts';
import { HistoryChart } from './HistoryChart.tsx';
import { CATEGORIES, type Category } from './indicators.ts';
import { IMPORTANCE_COLORS, IMPORTANCE_LABELS, surprise } from './markers.ts';
import { OFFICES, officeOf, type Office } from './sources.ts';
import { knownOf, type SyncState } from './sync.ts';
import type { EconomicCalendar } from './useCalendar.ts';
import { comparison, countdown, countryName, dayIn, dayLabel, DEFAULT_SETTINGS, eventCategory, eventFigure, isHoliday, mondayOf, nearestWeek, periodLabel, shortWeekLabel, toggled, weekDays, weekLabel, addDays, type Day } from './view.ts';

interface CalendarPanelProps {
  calendar: EconomicCalendar;
  store: MarketStore | null;
  timeZone: string;
  onTimeZone: (zone: string) => void;
  hours12: boolean;
  /** A file was imported. */
  onWritten: () => void;
}

const CALENDAR_CLI = 'uv run quantterminal market LAKE calendar --start 2026-01-01 --end 2026-12-31 --export calendar.parquet';

const TOOL = 'flex h-7 shrink-0 items-center gap-1.5 rounded-md bg-panel-raised px-2.5 text-[13px] whitespace-nowrap text-ink-muted hover:bg-panel-hover hover:text-ink data-[state=open]:bg-panel-hover data-[state=open]:text-ink';
const CHOSEN = 'bg-edge-strong text-ink hover:bg-edge-strong';
const ARROW = 'grid size-7 shrink-0 place-items-center rounded-md text-ink-muted hover:bg-panel-hover hover:text-ink phone:size-10';

/** One line per release from 600 px of width; below that the figures get a line of their own. */
const ROW = 'grid w-full grid-cols-[44px_18px_14px_minmax(0,1fr)] items-center gap-x-2.5 px-3 @[600px]:grid-cols-[64px_44px_14px_minmax(0,1fr)_92px_84px_84px]';

const IMPORTANCE = [
  { id: '1', label: 'All' },
  { id: '2', label: 'Medium and high' },
  { id: '3', label: 'High' },
] as const;

/** Milliseconds since the epoch, again every second while something is about to happen, otherwise every ten. */
function useNow(next: number | null): number {
  const [now, setNow] = useState(Date.now);
  const soon = next !== null && next - now < 3_600_000;
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), soon ? 1_000 : 10_000);
    return () => window.clearInterval(timer);
  }, [soon]);
  return now;
}

/**
 * The economic calendar: a week of releases with their actual, forecast and previous figures. It
 * fills itself from public sources (`sync.ts`); a file can still be imported beside them.
 */
export function CalendarPanel({ calendar, store, timeZone, onTimeZone, hours12, onWritten }: CalendarPanelProps) {
  const { events, shown, settings, change, sync, refresh, open } = calendar;
  useEffect(open, [open]);

  const [next, setNext] = useState<number | null>(null);
  const now = useNow(next);
  const today = dayIn(now, timeZone);
  const thisWeek = mondayOf(today);
  /** The Monday of the week on screen; `null` follows the present one. */
  const [picked, setPicked] = useState<string | null>(null);
  const monday = picked ?? thisWeek;
  const go = (week: string) => setPicked(week === thisWeek ? null : week);
  const days = useMemo(() => weekDays(shown, monday, timeZone), [shown, monday, timeZone]);
  const count = days.reduce((n, d) => n + d.events.length, 0);
  const upcoming = useMemo(() => shown.find((e) => e.ts > now && !isHoliday(e))?.ts ?? null, [shown, now]);
  useEffect(() => setNext(upcoming), [upcoming]);
  const [unfolded, setUnfolded] = useState<string | null>(null);

  // The present week opens at the present moment, once its events are there and whenever the user comes back to it.
  const list = useRef<HTMLDivElement>(null);
  const filled = count > 0;
  useEffect(() => {
    const box = list.current;
    if (box === null) return;
    const mark = picked === null ? box.querySelector<HTMLElement>('[data-now]') : null;
    box.scrollTop = mark === null ? 0 : Math.max(0, mark.offsetTop - box.clientHeight / 3);
  }, [picked, filled]);

  // An imported file shows what it brought.
  const before = useRef<ReadonlySet<string> | null>(null);
  useEffect(() => {
    const known = before.current;
    if (known === null || events === null) return;
    const brought = events.filter((e) => !isLive(e) && !known.has(e.event_id));
    if (brought.length === 0) return;
    before.current = null;
    const nearest = brought.reduce((a, b) => (Math.abs(b.ts - Date.now()) < Math.abs(a.ts - Date.now()) ? b : a));
    setPicked(mondayOf(dayIn(nearest.ts, timeZone)));
  }, [events, timeZone]);

  const countries = useMemo(() => [...new Set([...(events ?? []).map((e) => e.country), ...settings.countries])].sort((a, b) => countryName(a).localeCompare(countryName(b))), [events, settings.countries]);
  const categories = useMemo(() => {
    const present = new Set((events ?? []).map(eventCategory));
    return (Object.keys(CATEGORIES) as Category[]).filter((c) => present.has(c) || settings.categories.includes(c));
  }, [events, settings.categories]);

  const clock = (ms: number) => clockText(partsAt(ms, timeZone), hours12);
  const body = () => {
    if (filled) return days.map((d) => <DayBlock key={d.day} {...d} today={today} now={now} clock={clock} unfolded={unfolded} onUnfold={(id) => setUnfolded(id === unfolded ? null : id)} />);
    if (events === null || (events.length === 0 && sync?.running === true)) return <Loading error={calendar.error} />;
    if (events.length === 0) return <Nothing sync={sync} onRetry={refresh} />;
    if (weekDays(events, monday, timeZone).some((d) => d.events.length > 0)) {
      return (
        <EmptyState
          icon={CalendarX}
          title="No events match these filters"
          testId="calendar-empty"
          action={
            <button type="button" className={EMPTY_ACTION} onClick={() => change({ ...DEFAULT_SETTINGS, onCharts: settings.onCharts })}>
              Show all events
            </button>
          }
        >
          This week has events of other countries, kinds or importance.
        </EmptyState>
      );
    }
    const [earlier, later] = [nearestWeek(shown, monday, timeZone, -1), nearestWeek(shown, monday, timeZone, 1)];
    // On in the direction the user was going; "Today" is the way back.
    const nearest = monday < thisWeek ? (earlier ?? later) : (later ?? earlier);
    return (
      <EmptyState
        icon={CalendarX}
        title="No events in this week"
        testId="calendar-empty"
        action={
          nearest !== null && (
            <button type="button" className={EMPTY_ACTION} onClick={() => go(nearest)}>
              Go to {weekLabel(nearest)}
            </button>
          )
        }
      >
        Release dates are known about three months ahead. Past weeks are kept from the day you first opened the calendar.
      </EmptyState>
    );
  };

  return (
    <div data-testid="calendar-panel" data-week={monday} className="@container flex h-full flex-col text-[13px]">
      <header className="flex shrink-0 flex-col gap-2 border-b border-panel-edge px-3 pt-2.5 pb-2.5">
        <div className="flex items-center gap-1">
          <button type="button" data-testid="calendar-today" disabled={monday === thisWeek} className={cn(TOOL, 'mr-1 disabled:opacity-45')} onClick={() => setPicked(null)}>
            Today
          </button>
          <button type="button" data-testid="calendar-earlier" aria-label="Week before" className={ARROW} onClick={() => go(addDays(monday, -7))}>
            <ChevronLeft className="size-4" />
          </button>
          <button type="button" data-testid="calendar-later" aria-label="Week after" className={ARROW} onClick={() => go(addDays(monday, 7))}>
            <ChevronRight className="size-4" />
          </button>
          <DatePick value={monday} label={weekLabel(monday)} short={shortWeekLabel(monday)} onPick={(day) => go(mondayOf(day))} />
          <span className="flex-1" />
          <Status sync={sync} clock={clock} onRefresh={refresh} />
        </div>
        <div className="no-scrollbar -mx-3 flex items-center gap-1.5 overflow-x-auto px-3 @[480px]:mx-0 @[480px]:flex-wrap @[480px]:overflow-visible @[480px]:px-0">
          <Picks
            testId="calendar-countries"
            icon={<Globe className="size-3.5" />}
            all="All countries"
            options={countries.map((c) => ({ id: c, label: countryName(c), mark: <CountryMark country={c} size={18} /> }))}
            value={settings.countries}
            onChange={(chosen) => change({ countries: chosen })}
          />
          <Picks
            testId="calendar-categories"
            icon={<Shapes className="size-3.5" />}
            all="All kinds"
            options={categories.map((c) => ({ id: c, label: CATEGORIES[c] }))}
            value={settings.categories}
            onChange={(chosen) => change({ categories: chosen })}
          />
          <div className="shrink-0 whitespace-nowrap">
            <Segments label="Importance" testId="calendar-importance" options={IMPORTANCE} value={String(settings.minImportance) as '1' | '2' | '3'} onChange={(id) => change({ minImportance: Number(id) as 1 | 2 | 3 })} />
          </div>
          <button type="button" data-testid="calendar-show" aria-pressed={settings.onCharts} className={cn(TOOL, settings.onCharts && CHOSEN)} onClick={() => change({ onCharts: !settings.onCharts })}>
            <ChartCandlestick className="size-3.5" />
            {settings.onCharts ? 'Shown on charts' : 'Show on charts'}
          </button>
          <Menu modal={false}>
            <MenuTrigger asChild>
              <button type="button" data-testid="calendar-zone" aria-label="Time zone" className={TOOL}>
                {zoneOffset(timeZone, now)}
                <ChevronDown className="size-3.5" />
              </button>
            </MenuTrigger>
            <MenuContent align="end" className="min-w-56">
              <MenuLabel>Time zone, of the charts too</MenuLabel>
              <MenuRadioGroup value={timeZone} onValueChange={onTimeZone}>
                {zoneChoices().map((z) => (
                  <MenuRadioItem key={z.id} value={z.id} data-testid={`calendar-zone-${z.id}`}>
                    <span className="flex-1">{z.label}</span>
                    <span className="text-[12px] text-ink-faint">{zoneOffset(z.id, now)}</span>
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
            </MenuContent>
          </Menu>
        </div>
      </header>

      <div ref={list} data-testid="calendar-list" data-count={count} className="tnum relative min-h-0 flex-1 overflow-y-auto">
        {filled && (
          <div aria-hidden="true" className={cn(ROW, 'sticky top-0 z-[2] hidden h-8 bg-panel text-ink-faint @[600px]:grid')}>
            <span>Time</span>
            <span className="col-span-3">Event</span>
            <span className="text-right">Actual</span>
            <span className="text-right">Forecast</span>
            <span className="text-right">Previous</span>
          </div>
        )}
        {body()}
        <footer className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 pt-4 pb-5 text-ink-faint">
          <p className="min-w-[240px] flex-1 leading-relaxed">Forecasts and this week’s events come from Forex Factory, actual figures and later dates from the offices that publish them.</p>
          <MarketImport
            store={store}
            label="Import a file"
            testId="calendar-import"
            onImported={() => {
              before.current = new Set((events ?? []).map((e) => e.event_id));
              onWritten();
            }}
          />
        </footer>
      </div>
    </div>
  );
}

// -- the list --------------------------------------------------------------------------------------------

interface DayBlockProps extends Day {
  today: string;
  now: number;
  clock: (ms: number) => string;
  unfolded: string | null;
  onUnfold: (id: string) => void;
}

function DayBlock({ day, events, today, now, clock, unfolded, onUnfold }: DayBlockProps) {
  const isToday = day === today;
  /** The first event still to come today: the line of the present moment lies above it. */
  const coming = events.findIndex((e) => e.ts > now && !isHoliday(e));
  const line = isToday && events.length > 0 && <NowLine now={now} next={coming < 0 ? null : (events[coming]?.ts ?? null)} clock={clock} />;
  return (
    <section data-testid="calendar-day" data-day={day} aria-label={dayLabel(day)}>
      <h3 {...(isToday && events.length === 0 ? { 'data-now': '' } : {})} className="sticky top-0 z-[1] flex h-8 items-center gap-2 bg-panel px-3 font-medium text-ink @[600px]:top-8">
        {dayLabel(day)}
        {isToday && <span className="rounded bg-edge-strong px-1.5 text-[11.5px] leading-[18px] text-ink">Today</span>}
      </h3>
      {events.length === 0 && <p className="px-3 pb-2 text-ink-faint">No events</p>}
      <ul>
        {events.map((e, i) => (
          <li key={e.event_id}>
            {i === coming && line}
            <Row event={e} first={events[i - 1]?.ts !== e.ts || i === coming || isHoliday(e)} now={now} clock={clock} open={unfolded === e.event_id} onOpen={() => onUnfold(e.event_id)} />
          </li>
        ))}
        {coming < 0 && line !== false && <li>{line}</li>}
      </ul>
    </section>
  );
}

/** Where the present moment lies between the events of the day, and how long until the next. */
function NowLine({ now, next, clock }: { now: number; next: number | null; clock: (ms: number) => string }) {
  return (
    <div data-now="" data-testid="calendar-now" className="flex items-center gap-2 px-3 py-1">
      <span className="rounded bg-ink px-1.5 text-[12px] leading-[18px] font-medium text-canvas">{clock(now)}</span>
      <span className="h-px flex-1 bg-ink/60" />
      {next !== null && (
        <span data-testid="calendar-countdown" className="text-[12.5px] text-ink">
          Next in {countdown(next - now)}
        </span>
      )}
    </div>
  );
}

interface RowProps {
  event: MacroEvent;
  /** The first of those at the same time: it says when. */
  first: boolean;
  now: number;
  clock: (ms: number) => string;
  open: boolean;
  onOpen: () => void;
}

/** A figure is awaited from its release until the office has it; after a day it is no longer about to come. */
const AWAITED_MS = 86_400_000;

function Row({ event, first, now, clock, open, onOpen }: RowProps) {
  const holiday = isHoliday(event);
  const past = !holiday && event.ts <= now;
  const awaited = past && event.actual === null && now - event.ts < AWAITED_MS && eventIndicator(event)?.series !== undefined;
  const silent = event.actual === null && event.forecast === null && event.previous === null;
  const gap = surprise(event);
  return (
    <>
      <button
        type="button"
        data-testid="calendar-event"
        data-id={event.event_id}
        data-utc={formatTime(event.ts)}
        data-country={event.country}
        aria-expanded={open}
        className={cn(ROW, 'min-h-8 py-1 text-left hover:bg-panel-raised', open && 'bg-panel-raised')}
        onClick={onOpen}
      >
        <span className={cn(first ? 'text-ink-muted' : 'opacity-0')}>{holiday ? 'All day' : clock(event.ts)}</span>
        <span className="flex items-center gap-1.5" title={countryName(event.country)}>
          <CountryMark country={event.country} size={18} />
          <span className="sr-only text-ink-muted @[600px]:not-sr-only">{event.country}</span>
        </span>
        <Importance level={event.importance} />
        <span className={cn('py-px leading-snug', past ? 'text-ink-muted' : 'text-ink')}>{event.name}</span>
        <span className={silent && !awaited ? 'hidden' : 'col-span-2 col-start-3 grid grid-cols-3 gap-x-2.5 pt-0.5 @[600px]:contents'}>
          <Figure label="Actual" testId="actual">
            {awaited ? (
              <span className="animate-pulse text-ink-faint" title="Waiting for the figure">
                due
              </span>
            ) : (
              <span className={cn('inline-flex items-baseline gap-0.5', event.actual === null ? 'text-ink-faint' : 'font-medium text-ink')} title={comparison(event) ?? undefined}>
                {gap !== null && gap !== 0 && (gap > 0 ? <ArrowUp className="size-3 self-center text-up" /> : <ArrowDown className="size-3 self-center text-down" />)}
                {eventFigure(event, event.actual)}
              </span>
            )}
          </Figure>
          <Figure label="Forecast" testId="forecast">
            {eventFigure(event, event.forecast)}
          </Figure>
          <Figure label="Previous" testId="previous">
            {eventFigure(event, event.previous)}
          </Figure>
        </span>
      </button>
      {open && <Details event={event} past={past} />}
    </>
  );
}

function Figure({ label, testId, children }: { label: string; testId: string; children: ReactNode }) {
  return (
    <span data-testid={`calendar-${testId}`} className="flex items-baseline gap-1.5 text-ink-muted @[600px]:justify-end">
      <span className="text-[12px] text-ink-faint @[600px]:sr-only">{label}</span>
      {children}
    </span>
  );
}

/** One to three bars. */
function Importance({ level }: { level: 1 | 2 | 3 }) {
  return (
    <span className="flex items-end gap-[2px]" title={`${IMPORTANCE_LABELS[level]} importance`}>
      {[1, 2, 3].map((n) => (
        <span key={n} className="w-[3px] rounded-[1px] bg-edge-strong" style={{ height: 3 + n * 3, ...(n <= level ? { background: IMPORTANCE_COLORS[level] } : {}) }} />
      ))}
      <span className="sr-only">{IMPORTANCE_LABELS[level]} importance</span>
    </span>
  );
}

/** Figures drawn beside an event: a year and a half of months. */
const HISTORY = 18;

/** What an event measures, how it came out, and the figures before it. */
function Details({ event, past }: { event: MacroEvent; past: boolean }) {
  const indicator = eventIndicator(event);
  const { period, points } = readingOf(knownOf(marketFeeds), event);
  const office: Office | null = indicator?.series !== undefined ? officeOf(indicator.series.feed) : (indicator?.release?.office ?? null);
  const verdict = comparison(event);
  const figures = event.forecast !== null || event.previous !== null || event.actual !== null;
  return (
    <div data-testid="calendar-details" className="flex flex-col gap-3 bg-panel-raised px-3 pt-1 pb-3.5 @[600px]:flex-row @[600px]:gap-6 @[600px]:pl-[86px]">
      <div className="flex min-w-0 flex-1 flex-col gap-1.5 leading-relaxed">
        {indicator !== null && <p>{indicator.about}</p>}
        {verdict !== null && <p>{verdict}.</p>}
        {period !== null && indicator?.lag !== 'day' && <p className="text-ink-muted">Figure for {periodLabel(period)}.</p>}
        {indicator?.series === undefined && isLive(event) && figures && (
          <p className="text-ink-muted">{past ? 'No free source publishes this figure as it comes out, so the actual one stays empty.' : 'Forecast and previous figure only: no free source publishes the actual one as it comes out.'}</p>
        )}
        <p className="text-ink-muted">
          {office !== null ? (
            <a href={OFFICES[office].site} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 underline-offset-2 hover:text-ink hover:underline">
              {OFFICES[office].name}
              <ExternalLink className="size-3" />
            </a>
          ) : (
            `Source: ${event.source === WEEK_SOURCE ? 'Forex Factory' : event.source}`
          )}
        </p>
      </div>
      {indicator !== null && points.length > 2 && (
        <div className="@[600px]:w-[300px]">
          <HistoryChart points={points.slice(-HISTORY)} unit={indicator.unit} decimals={indicator.decimals} name={indicator.name} />
        </div>
      )}
    </div>
  );
}

// -- controls --------------------------------------------------------------------------------------------

/** The week as a button that opens the browser's own date picker. */
function DatePick({ value, label, short, onPick }: { value: string; label: string; short: string; onPick: (day: string) => void }) {
  const field = useRef<HTMLInputElement>(null);
  return (
    <span className="relative min-w-0">
      <button
        type="button"
        data-testid="calendar-week"
        className="flex h-7 max-w-full items-center rounded-md px-1.5 text-[14.5px] font-semibold text-ink hover:bg-panel-hover"
        onClick={() => {
          try {
            field.current?.showPicker();
          } catch {
            field.current?.focus();
          }
        }}
      >
        <span className="hidden truncate @[480px]:inline">{label}</span>
        <span className="whitespace-nowrap @[480px]:hidden">{short}</span>
      </button>
      <input
        ref={field}
        type="date"
        data-testid="calendar-date"
        aria-label="Go to a date"
        tabIndex={-1}
        value={value}
        className="pointer-events-none absolute bottom-0 left-0 size-px opacity-0"
        onChange={(e) => /^\d{4}-\d{2}-\d{2}$/.test(e.target.value) && onPick(e.target.value)}
      />
    </span>
  );
}

interface PicksProps<T extends string> {
  testId: string;
  icon: ReactNode;
  /** What the button says while nothing is chosen, which means everything. */
  all: string;
  options: readonly { id: T; label: string; mark?: ReactNode }[];
  value: readonly T[];
  onChange: (value: T[]) => void;
}

/** A choice of several; the menu stays open while they are ticked. */
function Picks<T extends string>({ testId, icon, all, options, value, onChange }: PicksProps<T>) {
  const [chosen] = options.filter((o) => value.includes(o.id));
  return (
    <Menu modal={false}>
      <MenuTrigger asChild>
        <button type="button" data-testid={testId} className={cn(TOOL, value.length > 0 && CHOSEN)}>
          {value.length === 1 && chosen?.mark !== undefined ? chosen.mark : icon}
          {value.length === 0 ? all : value.length === 1 ? (chosen?.label ?? value[0]) : `${chosen?.label ?? value[0]} +${value.length - 1}`}
          <ChevronDown className="size-3.5" />
        </button>
      </MenuTrigger>
      <MenuContent className="min-w-52">
        <MenuItem disabled={value.length === 0} onSelect={() => onChange([])}>
          {all}
        </MenuItem>
        <MenuSeparator />
        {options.map((o) => (
          <MenuCheckboxItem
            key={o.id}
            data-testid={`${testId}-${o.id}`}
            checked={value.includes(o.id)}
            onSelect={(e) => {
              e.preventDefault();
              onChange(toggled(value, o.id));
            }}
          >
            {o.mark}
            {o.label}
          </MenuCheckboxItem>
        ))}
      </MenuContent>
    </Menu>
  );
}

const SOURCES: readonly { name: string; of: (id: string) => boolean }[] = [
  { name: 'Forex Factory', of: (id) => id === 'week' },
  ...(Object.keys(OFFICES) as Office[]).map((office) => ({ name: OFFICES[office].name, of: (id: string) => id !== 'week' && officeOf(id as `dates-${Office}`) === office })),
];

/** When the sources were last read, one line each behind it. */
function Status({ sync, clock, onRefresh }: { sync: SyncState | null; clock: (ms: number) => string; onRefresh: () => void }) {
  if (sync === null) return null;
  const rows = SOURCES.map(({ name, of }) => {
    const mine = sync.sources.filter((s) => of(s.id));
    const times = mine.flatMap((s) => (s.at === null ? [] : [s.at]));
    return { name, at: times.length === 0 ? null : Math.max(...times), error: mine.find((s) => s.error !== null)?.error ?? null };
  });
  const latest = rows.reduce<number | null>((best, r) => (r.at !== null && (best === null || r.at > best) ? r.at : best), null);
  const failed = rows.filter((r) => r.error !== null).length + (sync.lake === null ? 0 : 1);
  const words = sync.running ? 'Updating' : latest === null ? 'Offline' : `Updated ${clock(latest)}`;
  return (
    <span className="flex shrink-0 items-center">
      <Popover>
        <PopoverTrigger asChild>
          <button type="button" data-testid="calendar-status" data-running={sync.running} data-failed={failed} className="flex h-7 items-center gap-1.5 rounded-md px-1.5 text-[13px] text-ink-muted hover:bg-panel-hover hover:text-ink">
            {failed > 0 && !sync.running && <CloudOff className="size-3.5 text-warn" />}
            {words}
          </button>
        </PopoverTrigger>
        <PopoverContent align="end" className="flex w-[320px] flex-col gap-2 p-3 text-[13px]">
          <p className="font-medium">Sources</p>
          <ul className="flex flex-col gap-1.5">
            {rows.map((r) => (
              <li key={r.name} className="flex flex-col">
                <span className="flex justify-between gap-3">
                  <span>{r.name}</span>
                  <span className="tnum text-ink-muted">{r.at === null ? '—' : clock(r.at)}</span>
                </span>
                {r.error !== null && <span className="text-[12.5px] text-warn">{r.error.replace(/^Economic calendar: /, '')}</span>}
              </li>
            ))}
          </ul>
          {sync.lake !== null && <p className="text-down">{sync.lake}</p>}
          <p className="border-t border-panel-edge pt-2 leading-relaxed text-ink-muted">After a release its office is asked every few seconds, then less often, until the figure is there.</p>
        </PopoverContent>
      </Popover>
      <Tip label="Ask the sources again">
        <button type="button" data-testid="calendar-refresh" aria-label="Refresh" disabled={sync.running} className={cn(ARROW, 'disabled:opacity-60')} onClick={onRefresh}>
          <RefreshCw className={cn('size-3.5', sync.running && 'animate-spin')} />
        </button>
      </Tip>
    </span>
  );
}

function Loading({ error }: { error: string | null }) {
  return error === null ? (
    <p data-testid="calendar-loading" className="flex items-center justify-center gap-2 py-16 text-ink-muted">
      <LoaderCircle className="size-4 animate-spin" />
      Reading this week’s releases
    </p>
  ) : (
    <p className="px-3 py-10 text-center text-down">{error}</p>
  );
}

/** No event at all: the sources could not be reached, or the page has no server that asks them. */
function Nothing({ sync, onRetry }: { sync: SyncState | null; onRetry: () => void }) {
  const reason = sync?.sources.find((s) => s.id === 'week')?.error?.replace(/^Economic calendar: /, '');
  return (
    <EmptyState
      icon={CloudOff}
      title={sync === null ? 'The desktop app has no live calendar' : 'The calendar could not be loaded'}
      testId="calendar-empty"
      cli={CALENDAR_CLI}
      action={
        sync === null ? (
          <label htmlFor="calendar-import" className={EMPTY_ACTION}>
            Import a file
          </label>
        ) : (
          <button type="button" data-testid="calendar-retry" className={EMPTY_ACTION} onClick={onRetry}>
            Try again
          </button>
        )
      }
    >
      {sync === null ? 'Open QuantTerminal in the browser for live data, or import a release calendar (Parquet or CSV) here.' : `${reason ?? 'The sources did not answer'}. It tries again by itself.`}
    </EmptyState>
  );
}
