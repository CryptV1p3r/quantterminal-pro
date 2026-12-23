/** How the charts write dates and hours: the order of day, month and year, the weekday, and a clock of 24 hours or of 12 with AM and PM. */

export const DATE_FORMATS = ["d MMM 'yy", 'd MMM yyyy', 'MMM d, yyyy', 'yyyy-MM-dd', 'dd/MM/yyyy', 'MM/dd/yyyy', 'dd.MM.yyyy', 'dd-MM-yyyy'] as const;
export type DateFormat = (typeof DATE_FORMATS)[number];

export interface DateStyle {
  dateFormat: DateFormat;
  /** The day of the week before the date. */
  weekday: boolean;
  /** `2:35 PM` in place of `14:35`. */
  hours12: boolean;
}

export const DEFAULT_DATE_STYLE: DateStyle = { dateFormat: "d MMM 'yy", weekday: true, hours12: false };

/** The parts of a moment in some time zone. */
export interface DateParts {
  year: number;
  /** 1 to 12. */
  month: number;
  day: number;
  /** `Mon`. */
  weekday: string;
  /** 0 to 23. */
  hour: number;
  minute: number;
  second: number;
}

export const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;
const two = (n: number): string => String(n).padStart(2, '0');

/** `29 Sep '97`, or the same day in another format. */
export function dateText({ year, month, day }: Pick<DateParts, 'year' | 'month' | 'day'>, format: DateFormat): string {
  const name = MONTHS[month - 1] ?? '';
  switch (format) {
    case "d MMM 'yy":
      return `${day} ${name} '${two(year % 100)}`;
    case 'd MMM yyyy':
      return `${day} ${name} ${year}`;
    case 'MMM d, yyyy':
      return `${name} ${day}, ${year}`;
    case 'yyyy-MM-dd':
      return `${year}-${two(month)}-${two(day)}`;
    case 'dd/MM/yyyy':
      return `${two(day)}/${two(month)}/${year}`;
    case 'MM/dd/yyyy':
      return `${two(month)}/${two(day)}/${year}`;
    case 'dd.MM.yyyy':
      return `${two(day)}.${two(month)}.${year}`;
    case 'dd-MM-yyyy':
      return `${two(day)}-${two(month)}-${year}`;
  }
}

/** `14:35`, `14:35:10`, `2:35 PM` or `2:35:10 PM`. */
export function clockText({ hour, minute, second }: Pick<DateParts, 'hour' | 'minute' | 'second'>, hours12: boolean, seconds = false): string {
  const rest = `:${two(minute)}${seconds ? `:${two(second)}` : ''}`;
  return hours12 ? `${hour % 12 === 0 ? 12 : hour % 12}${rest} ${hour < 12 ? 'AM' : 'PM'}` : `${two(hour)}${rest}`;
}
