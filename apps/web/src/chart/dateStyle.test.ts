import { describe, expect, it } from 'vitest';

import { clockText, DATE_FORMATS, dateText } from './dateStyle.ts';

describe('dates and hours', () => {
  it('writes a day in every format', () => {
    const day = { year: 2026, month: 3, day: 7 };
    expect(DATE_FORMATS.map((f) => dateText(day, f))).toEqual(["7 Mar '26", '7 Mar 2026', 'Mar 7, 2026', '2026-03-07', '07/03/2026', '03/07/2026', '07.03.2026', '07-03-2026']);
    expect(dateText({ year: 2005, month: 12, day: 31 }, "d MMM 'yy")).toBe("31 Dec '05");
  });

  it('counts twelve hours from midnight and from noon', () => {
    const at = (hour: number, minute = 5) => clockText({ hour, minute, second: 9 }, true);
    expect([at(0), at(1), at(11, 59), at(12), at(13), at(23)]).toEqual(['12:05 AM', '1:05 AM', '11:59 AM', '12:05 PM', '1:05 PM', '11:05 PM']);
    expect(clockText({ hour: 0, minute: 5, second: 9 }, false)).toBe('00:05');
    expect(clockText({ hour: 14, minute: 5, second: 9 }, false, true)).toBe('14:05:09');
    expect(clockText({ hour: 14, minute: 5, second: 9 }, true, true)).toBe('2:05:09 PM');
  });
});
