/**
 * When the US Bureau of Labor Statistics publishes, as announced on its schedule for 2027
 * (https://www.bls.gov/schedule/2027/home.htm, last changed on 9 November 2026). Its website asks
 * programs to stay away, so nothing here ever loads it: the dates of a new year are typed in when
 * they are announced, each autumn. A date that moves is put right by the week's export when its week comes.
 */

import { zonedTime } from '../shell/zonedTime.ts';
import { periodBefore, type Release } from './parse.ts';

/** Name, time in New York, the period of the first date, and the dates: one a month or a quarter without a gap. */
const SCHEDULE: readonly (readonly [title: string, clock: string, first: string, dates: string])[] = [
  ['Job Openings and Labor Turnover Survey', '10:00', '2026-10', '2026-12-01 2027-01-05 2027-02-02 2027-03-09 2027-03-30 2027-05-04 2027-06-02 2027-06-29 2027-08-03 2027-08-31 2027-10-05 2027-11-02 2027-12-01'],
  ['Employment Situation', '08:30', '2026-11', '2026-12-04 2027-01-08 2027-02-05 2027-03-05 2027-04-02 2027-05-07 2027-06-04 2027-07-02 2027-08-06 2027-09-03 2027-10-08 2027-11-05 2027-12-03'],
  ['Consumer Price Index', '08:30', '2026-11', '2026-12-10 2027-01-13 2027-02-11 2027-03-10 2027-04-13 2027-05-12 2027-06-10 2027-07-14 2027-08-11 2027-09-14 2027-10-14 2027-11-10 2027-12-10'],
  ['Producer Price Index', '08:30', '2026-11', '2026-12-15 2027-01-14 2027-02-12 2027-03-12 2027-04-14 2027-05-13 2027-06-11 2027-07-15 2027-08-10 2027-09-10 2027-10-15 2027-11-12 2027-12-15'],
  ['U.S. Import and Export Price Indexes', '08:30', '2026-11', '2026-12-17 2027-01-15 2027-02-17 2027-03-17 2027-04-16 2027-05-14 2027-06-16 2027-07-16 2027-08-13 2027-09-17 2027-10-19 2027-11-16 2027-12-16'],
  ['Employment Cost Index', '08:30', '2026-Q4', '2027-01-29 2027-04-30 2027-07-30 2027-10-29'],
  ['Productivity and Costs (P)', '08:30', '2026-Q4', '2027-02-04 2027-05-06 2027-08-05 2027-11-04'],
];

export const BLS_RELEASES: readonly Release[] = SCHEDULE.flatMap(([title, clock, first, dates]) =>
  dates.split(' ').map((date, i): Release => ({ office: 'bls', title, ts: zonedTime(`${date}T${clock}`, 'America/New_York') ?? Number.NaN, period: periodBefore(first, -i) })),
).sort((a, b) => a.ts - b.ts);

/** The last day the schedule knows of: from then on it says so instead of showing nothing. */
export const BLS_KNOWN_UNTIL = BLS_RELEASES.at(-1)?.ts ?? 0;
