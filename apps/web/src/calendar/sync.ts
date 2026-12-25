/**
 * Keeps the stored calendar up to date while the page is open: the week every hour, release dates
 * once a day, and an office's figures within seconds of the time it publishes them. What the sources
 * answered goes through `plan` into the lake, so the calendar and the marks on the charts are there
 * before any source answers, and without a connection.
 */

import type { MacroEvent, MarketStore } from '@quantterminal/sdk';

import type { Feed, MarketFeeds } from '../heatmap/feeds.ts';
import { plan, wakeAt, wanted, type Known } from './events.ts';
import type { Published, Release, WeekRow } from './parse.ts';
import { CALENDAR_FEEDS, DATE_FEEDS, mannersOf, officeOf, VALUE_FEEDS, type CalendarFeedId, type FeedAnswer, type ValueFeed } from './sources.ts';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Stored events older than this are no longer compared with the sources. */
const LOOK_BACK_MS = 45 * DAY;
/** A feed that failed is asked again after this long, twice as long each time, up to an hour. */
const RETRY_MS = 15 * SECOND;
/** Requests to the app's server at once; a browser opens six connections to one address. */
const AT_ONCE = 4;

/** Said where the page is served by something other than the app's own server. */
export const NO_SERVER = 'live data needs the app’s own server';

function readAnswer(body: string): FeedAnswer {
  let answer: FeedAnswer;
  try {
    answer = JSON.parse(body) as FeedAnswer;
  } catch {
    throw new Error(NO_SERVER);
  }
  if (answer.at === null) throw new Error(answer.error ?? 'no answer');
  return answer;
}

/** The app's server puts a feed together from up to a hundred small requests, so it may take a while. */
const feedOf = (id: CalendarFeedId, after: number | null = null): Feed<FeedAnswer> => ({
  key: `calendar:${id}`,
  ttlMs: mannersOf(id).keepMs,
  source: 'calendar',
  url: `/feeds/calendar/${id}.json${after === null ? '' : `?after=${after}`}`,
  timeoutMs: 90_000,
  parse: readAnswer,
});

/** What one source last said. */
export interface SourceState {
  id: CalendarFeedId;
  /** When it was asked, epoch ms; `null` if it never answered. */
  at: number | null;
  error: string | null;
}

export interface SyncState {
  running: boolean;
  sources: SourceState[];
  /** Why the lake could not take the events. */
  lake: string | null;
}

export interface SyncDeps {
  store: Pick<MarketStore, 'macroEvents' | 'upsert' | 'removeMacroEvents'>;
  feeds: Pick<MarketFeeds, 'read' | 'recall' | 'ensure'>;
  now: () => number;
  /** Runs `turn` after `ms`; the answer calls it off. */
  later: (turn: () => void, ms: number) => () => void;
  /** Events were written to the lake. */
  onWritten: () => void;
  onState: (state: SyncState) => void;
}

/** What the feeds hold at the moment. */
export function knownOf(feeds: Pick<MarketFeeds, 'read'>): Known {
  const value = (id: CalendarFeedId) => feeds.read(feedOf(id)).value?.value;
  return {
    week: (value('week') as WeekRow[] | undefined) ?? null,
    releases: Object.fromEntries(DATE_FEEDS.flatMap((id) => (value(id) === undefined ? [] : [[officeOf(id), value(id) as Release[]]]))),
    values: Object.fromEntries(VALUE_FEEDS.flatMap((id) => (value(id) === undefined ? [] : [[id, value(id) as Record<string, Published>]]))),
  };
}

export class CalendarSync {
  private events: MacroEvent[] = [];
  private readonly failures = new Map<CalendarFeedId, { count: number; until: number }>();
  private turning: Promise<void> | null = null;
  private merging: Promise<void> = Promise.resolve();
  private callOff: () => void = () => undefined;
  private stopped = false;
  private recalled = false;
  private lake: string | null = null;

  constructor(private readonly deps: SyncDeps) {}

  /** Shows what was kept from the last visit, then asks for what is due. */
  start(): Promise<void> {
    return this.turn();
  }

  stop(): void {
    this.stopped = true;
    this.callOff();
  }

  /** Asks for whatever is due. `fresh` asks for the week and the awaited figures whatever their age. */
  turn(fresh = false): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.turning ??= this.run(fresh)
      .catch((error: unknown) => {
        this.lake = error instanceof Error ? error.message : String(error);
        this.report(false);
      })
      .finally(() => {
        this.turning = null;
        this.schedule();
      });
    return this.turning;
  }

  private answer(id: CalendarFeedId): FeedAnswer | null {
    return this.deps.feeds.read(feedOf(id)).value;
  }

  /** The time from which an answer of `id` is wanted, or `null` when the one at hand will do. */
  private dueFrom(id: CalendarFeedId, awaited: ReadonlyMap<ValueFeed, number>): number | null {
    const at = this.answer(id)?.at ?? null;
    const release = awaited.get(id as ValueFeed);
    if (release !== undefined && (at === null || at < release)) return release;
    return at === null || this.deps.now() - at >= mannersOf(id).keepMs ? 0 : null;
  }

  private async run(fresh: boolean): Promise<void> {
    this.report(true);
    if (!this.recalled) {
      await Promise.all(CALENDAR_FEEDS.map((id) => this.deps.feeds.recall(feedOf(id))));
      this.recalled = true;
      await this.merge();
    }
    // Each group needs what the one before it brought: the events say which figures are awaited.
    for (const group of [['week'], DATE_FEEDS, VALUE_FEEDS] as const) {
      const now = this.deps.now();
      const awaited = wanted(now, this.events);
      const asks = group.flatMap((id): [CalendarFeedId, number | null][] => {
        if (fresh && (id === 'week' || awaited.has(id as ValueFeed))) return [[id, now]];
        const from = this.dueFrom(id, awaited);
        return from === null || (this.failures.get(id)?.until ?? 0) > now ? [] : [[id, from === 0 ? null : from]];
      });
      if (asks.length === 0) continue;
      const line = [...asks];
      await Promise.all(
        Array.from({ length: AT_ONCE }, async () => {
          for (let next = line.shift(); next !== undefined && !this.stopped; next = line.shift()) {
            await this.ask(...next);
            // An awaited figure is shown at once, not when the slowest source has answered too.
            if (awaited.has(next[0] as ValueFeed)) await this.merge();
          }
        }),
      );
      if (this.stopped) return;
      await this.merge();
      this.report(true);
    }
    this.report(false);
  }

  private async ask(id: CalendarFeedId, after: number | null): Promise<void> {
    await this.deps.feeds.ensure(feedOf(id, after), true);
    if (this.errorOf(id) === null) {
      this.failures.delete(id);
      return;
    }
    const count = (this.failures.get(id)?.count ?? 0) + 1;
    this.failures.set(id, { count, until: this.deps.now() + Math.min(HOUR, RETRY_MS * 2 ** (count - 1)) });
  }

  private errorOf(id: CalendarFeedId): string | null {
    const { value, error } = this.deps.feeds.read(feedOf(id));
    return error ?? value?.error ?? null;
  }

  private report(running: boolean): void {
    if (this.stopped) return;
    this.deps.onState({ running, lake: this.lake, sources: CALENDAR_FEEDS.map((id) => ({ id, at: this.answer(id)?.at ?? null, error: this.errorOf(id) })) });
  }

  /** Brings the stored calendar in line with what the sources say, one time after another. */
  private merge(): Promise<void> {
    this.merging = this.merging.catch(() => undefined).then(() => this.mergeOnce());
    return this.merging;
  }

  private async mergeOnce(): Promise<void> {
    const { store, now, onWritten } = this.deps;
    const from = now() - LOOK_BACK_MS;
    const { write, remove } = plan(now(), await store.macroEvents({ from }), knownOf(this.deps.feeds));
    if (remove.length > 0) await store.removeMacroEvents(remove);
    if (write.length > 0) await store.upsert('macro_events', write);
    this.events = await store.macroEvents({ from });
    this.lake = null;
    if (write.length + remove.length > 0) onWritten();
  }

  private schedule(): void {
    if (this.stopped) return;
    const now = this.deps.now();
    const awaited = wanted(now, this.events);
    const times = CALENDAR_FEEDS.flatMap((id) => {
      const answered = this.answer(id)?.at;
      const until = this.failures.get(id)?.until;
      if (until !== undefined) return [until];
      return answered == null || this.dueFrom(id, awaited) !== null ? [now + RETRY_MS] : [answered + mannersOf(id).keepMs];
    });
    const release = wakeAt(now, this.events);
    const at = Math.min(now + HOUR, ...times, ...(release === null ? [] : [release]));
    this.callOff();
    this.callOff = this.deps.later(() => void this.turn(), Math.max(SECOND, at - now));
  }
}
