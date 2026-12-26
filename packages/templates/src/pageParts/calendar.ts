/**
 * The calendar arithmetic behind the Monthly Calendar Page Part (#490).
 *
 * A calendar grid is two facts: which weekday the first of the month falls on, and how many days
 * the month has. Both are computed here in closed form — proleptic Gregorian, no `Date`, no local
 * timezone, no wall clock — because a Page Part must build byte-identically from the same
 * `(month, year, weekStart)` on every machine and at every instant. `new Date(y, m, 1).getDay()`
 * would answer with the *host's* offset near midnight, which is exactly the non-determinism a
 * template must not have.
 *
 * The grid is always {@link CALENDAR_WEEK_ROWS} week rows: six rows of seven hold every possible
 * month (the worst case is 6 blank offset cells plus 31 days = 37 cells), so the part's design box
 * and its table height never change with the month. Trailing cells stay blank.
 */

/** Which day the calendar's week starts on. */
export type CalendarWeekStart = "sunday" | "monday";

/** The month a calendar grid describes. */
export interface CalendarMonth {
  /** Calendar month, `1` (January) through `12` (December). */
  readonly month: number;
  /** Four-digit year, `1..9999`. */
  readonly year: number;
  /** First column of every week row. */
  readonly weekStart: CalendarWeekStart;
}

/** The grid the gallery shows before the user picks another month: July 2026. */
export const DEFAULT_CALENDAR_MONTH: CalendarMonth = {
  month: 7,
  year: 2026,
  weekStart: "sunday",
};

/** Week rows a grid always has; six covers every month, including a 31-day month starting Sunday. */
export const CALENDAR_WEEK_ROWS = 6;

/** Columns a grid always has: one per day of the week. */
export const CALENDAR_COLUMNS = 7;

/** The lowest and highest year {@link normalizeCalendarMonth} accepts. */
export const CALENDAR_MIN_YEAR = 1;
export const CALENDAR_MAX_YEAR = 9999;

const MONTH_NAMES: readonly string[] = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/** Short weekday labels, Sunday first; the grid reads them out from the week start. */
const WEEKDAY_LABELS: readonly string[] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** True when `year` is a leap year in the proleptic Gregorian calendar. */
export function isLeapYear(year: number): boolean {
  if (!Number.isInteger(year)) return false;
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

/** Days in `month` (`1..12`) of `year`; `0` when the month is out of range. */
export function daysInMonth(month: number, year: number): number {
  if (!Number.isInteger(month) || month < 1 || month > 12) return 0;
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

/** The English name of `month` (`1..12`), or `""` when out of range. */
export function monthName(month: number): string {
  return MONTH_NAMES[month - 1] ?? "";
}

/**
 * Days since 1970-01-01 for a proleptic Gregorian date (Howard Hinnant's `days_from_civil`).
 *
 * Integer arithmetic only, so it is exact for any year in `1..9999` and independent of the host's
 * clock, calendar and timezone.
 */
function daysFromCivil(year: number, month: number, day: number): number {
  const shifted = month <= 2 ? year - 1 : year;
  const era = Math.floor(shifted / 400);
  const yearOfEra = shifted - era * 400;
  const dayOfYear = Math.floor((153 * ((month + 9) % 12) + 2) / 5) + day - 1;
  const dayOfEra =
    yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear;
  return era * 146097 + dayOfEra - 719468;
}

/**
 * Weekday of a date, `0` (Sunday) through `6` (Saturday). Verified against
 * `Date.UTC(year, month - 1, day).getUTCDay()` by the unit test across a century of dates.
 */
export function weekdayOf(year: number, month: number, day: number): number {
  const days = daysFromCivil(year, month, day);
  // `%` keeps the sign of its left operand; shift into `0..6` before adding four.
  const mod = ((days % 7) + 7) % 7;
  return (mod + 4) % 7;
}

/** The column a `0..6` weekday occupies in a week row that starts on `weekStart`. */
export function columnOfWeekday(weekday: number, weekStart: CalendarWeekStart): number {
  return weekStart === "monday" ? (weekday + 6) % 7 : weekday;
}

/** Clamps a caller's month/year/weekStart into a grid the part can actually draw. */
export function normalizeCalendarMonth(input: Partial<CalendarMonth>): CalendarMonth {
  const month =
    Number.isFinite(input.month) && input.month !== undefined
      ? Math.min(12, Math.max(1, Math.round(input.month)))
      : DEFAULT_CALENDAR_MONTH.month;
  const year =
    Number.isFinite(input.year) && input.year !== undefined
      ? Math.min(CALENDAR_MAX_YEAR, Math.max(CALENDAR_MIN_YEAR, Math.round(input.year)))
      : DEFAULT_CALENDAR_MONTH.year;
  const weekStart: CalendarWeekStart =
    input.weekStart === "monday"
      ? "monday"
      : input.weekStart === "sunday"
        ? "sunday"
        : DEFAULT_CALENDAR_MONTH.weekStart;
  return { month, year, weekStart };
}

/** One month's grid: the header labels, the six week rows, and where the month starts. */
export interface CalendarGrid {
  /** Seven weekday labels, in the order the grid reads them. */
  readonly header: readonly string[];
  /** Six rows of seven cells; `null` is a blank cell (before the 1st, or after the last). */
  readonly weeks: readonly (readonly (number | null)[])[];
  /** Column the 1st lands in, `0..6`. */
  readonly startColumn: number;
  /** Days the month has, `28..31`. */
  readonly dayCount: number;
  /** `"JULY 2026"` — the grid's own title, uppercase and in that order. */
  readonly title: string;
}

/**
 * The grid for one month. Deterministic in `(month, year, weekStart)`: every day number appears
 * exactly once, at the column its real weekday puts it in, and blank cells carry `null`.
 */
export function calendarGrid(input: CalendarMonth): CalendarGrid {
  const { month, year, weekStart } = normalizeCalendarMonth(input);
  const dayCount = daysInMonth(month, year);
  const startColumn = columnOfWeekday(weekdayOf(year, month, 1), weekStart);
  const header =
    weekStart === "monday"
      ? [...WEEKDAY_LABELS.slice(1), WEEKDAY_LABELS[0] ?? "Sun"]
      : [...WEEKDAY_LABELS];

  const weeks: (number | null)[][] = [];
  for (let week = 0; week < CALENDAR_WEEK_ROWS; week += 1) {
    const row: (number | null)[] = [];
    for (let column = 0; column < CALENDAR_COLUMNS; column += 1) {
      const dateNumber = week * CALENDAR_COLUMNS + column - startColumn + 1;
      row.push(dateNumber >= 1 && dateNumber <= dayCount ? dateNumber : null);
    }
    weeks.push(row);
  }

  return {
    header,
    weeks,
    startColumn,
    dayCount,
    title: `${(monthName(month) || "January").toUpperCase()} ${String(year)}`,
  };
}
