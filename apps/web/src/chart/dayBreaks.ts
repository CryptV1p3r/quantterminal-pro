/** Lines on a chart where one day ends and the next begins, in the chart's time zone. */

import { PluginBase } from '@tradingview/lwc-toolkit/plugin-base';
import type { IPrimitivePaneRenderer, IPrimitivePaneView, Logical } from 'lightweight-charts';

import { PALETTE } from '../ui/palette.ts';
import type { LineDash } from '../ui/style.tsx';
import { partsAt } from './timeFormat.ts';

const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;

/**
 * When the day after the one of `ms` begins. A day is 23 or 25 hours long when the clocks change,
 * and in some places it starts at one o'clock then, so the date is asked for rather than counted.
 */
export function nextDay(ms: number, timeZone: string): number {
  const now = partsAt(ms, timeZone);
  const start = ms - (((now.hour * 60 + now.minute) * 60 + now.second) * 1000 + (((ms % 1000) + 1000) % 1000));
  // If the clocks changed since midnight, `start` is off by as much, which the hours checked here allow for.
  let at = start + DAY_MS - HOUR_MS;
  while (at <= ms || partsAt(at, timeZone).day === now.day) at += HOUR_MS / 2;
  return at;
}

/** Finds the bars that begin a new day, reading only what was added since the last look. */
export class DayStarts {
  private zone = '';
  private read: { count: number; first: number; last: number; next: number } | null = null;
  private starts: number[] = [];

  /** Indexes into `times` (bar opens, epoch ms, ascending). The first bar begins no day: nothing is known of the one before. */
  of(times: readonly number[], timeZone: string): readonly number[] {
    const known = this.read;
    const goesOn = known !== null && this.zone === timeZone && times.length >= known.count && times[0] === known.first && times[known.count - 1] === known.last;
    if (goesOn && times.length === known.count) return this.starts;
    const [first, last] = [times[0], times.at(-1)];
    this.zone = timeZone;
    if (!goesOn) this.starts = [];
    if (first === undefined || last === undefined) {
      this.read = null;
      return this.starts;
    }
    const starts = [...this.starts];
    let next = goesOn ? known.next : nextDay(first, timeZone);
    for (let i = goesOn ? known.count : 0; i < times.length; i += 1) {
      const time = times[i] ?? 0;
      if (time < next) continue;
      starts.push(i);
      next = nextDay(time, timeZone);
    }
    this.read = { count: times.length, first, last, next };
    this.starts = starts;
    return starts;
  }
}

export interface DayBreakScene {
  /** The first bar of each day. */
  starts: readonly number[];
  color: string;
  dash: LineDash;
}

const DASHES: Record<LineDash, number[]> = { solid: [], dashed: [5, 4], dotted: [1, 3] };

export class DayBreakLayer extends PluginBase {
  private scene: DayBreakScene = { starts: [], color: PALETTE.faint, dash: 'dashed' };
  private readonly pane: IPrimitivePaneView;

  constructor() {
    super();
    const renderer: IPrimitivePaneRenderer = { draw: (target) => this.lines(target) };
    this.pane = { zOrder: () => 'bottom', renderer: () => renderer };
  }

  setScene(scene: DayBreakScene): void {
    this.scene = scene;
    this.requestUpdate();
  }

  paneViews(): readonly IPrimitivePaneView[] {
    return [this.pane];
  }

  private lines(target: Parameters<IPrimitivePaneRenderer['draw']>[0]): void {
    const { starts, color, dash } = this.scene;
    const scale = this.chart.timeScale();
    const range = starts.length === 0 ? null : scale.getVisibleLogicalRange();
    if (range === null) return;
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = 1;
      ctx.setLineDash(DASHES[dash]);
      for (const i of starts) {
        if (i < range.from || i > range.to + 1) continue;
        // Between the last bar of one day and the first of the next; the library knows places of whole bars only.
        const [last, first] = [scale.logicalToCoordinate((i - 1) as Logical), scale.logicalToCoordinate(i as Logical)];
        if (last === null || first === null) continue;
        const x = Math.round((last + first) / 2) + 0.5;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, mediaSize.height);
        ctx.stroke();
      }
    });
  }
}
