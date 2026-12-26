/**
 * The Monthly Calendar Page Part's dates (#490).
 *
 * A calendar is only right if two independent facts agree: the weekday the month opens on, and how
 * many days it has. Both are pinned here against known dates (Feb 2028 opens on a Tuesday and has
 * 29 days; Feb 1900 has 28), against `Date.UTC(...).getUTCDay()` across a century of months, and
 * against the built part itself — the same grid must reach the table, in the same six rows.
 */
import { describe, expect, it } from "vitest";

import type { PageSetup } from "@opub/core";
import {
  CALENDAR_WEEK_ROWS,
  DEFAULT_CALENDAR_MONTH,
  buildPagePart,
  calendarGrid,
  daysInMonth,
  isLeapYear,
  pagePartSpec,
  weekdayOf,
  type CalendarMonth,
} from "@opub/templates";

const LETTER: PageSetup = {
  widthPt: 612,
  heightPt: 792,
  facingPages: false,
  margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
  bleedPt: 0,
  columns: { count: 1, gutterPt: 12 },
};

function month(
  monthNumber: number,
  year: number,
  weekStart: "sunday" | "monday" = "sunday",
): CalendarMonth {
  return { month: monthNumber, year, weekStart };
}

/** Every day number a grid places, in reading order. */
function daysOf(grid: ReturnType<typeof calendarGrid>): number[] {
  return grid.weeks.flat().filter((value): value is number => value !== null);
}

/** The table object a built calendar carries. */
function calendarTable(calendar: CalendarMonth) {
  const part = buildPagePart({
    partId: "monthly-calendar",
    id: "cal",
    pageSetup: LETTER,
    calendar,
  });
  const table = part.group.children.find((child) => child.type === "table");
  if (table?.type !== "table") throw new Error("expected a table");
  return table;
}

describe("daysInMonth", () => {
  it("counts a leap February at 29 and a common one at 28", () => {
    expect(daysInMonth(2, 2028)).toBe(29);
    expect(daysInMonth(2, 2027)).toBe(28);
    // Century rule: divisible by 100 but not by 400 is a common year.
    expect(daysInMonth(2, 2000)).toBe(29);
    expect(daysInMonth(2, 1900)).toBe(28);
    expect(daysInMonth(2, 2100)).toBe(28);
  });

  it("counts the 30- and 31-day months", () => {
    expect(daysInMonth(4, 2026)).toBe(30);
    expect(daysInMonth(6, 2026)).toBe(30);
    expect(daysInMonth(9, 2026)).toBe(30);
    expect(daysInMonth(11, 2026)).toBe(30);
    expect(daysInMonth(1, 2026)).toBe(31);
    expect(daysInMonth(7, 2026)).toBe(31);
    expect(daysInMonth(12, 2026)).toBe(31);
  });

  it("is not a leap year for a non-integer year", () => {
    expect(isLeapYear(2028.5)).toBe(false);
  });
});

describe("weekdayOf", () => {
  it("matches the UTC day of week for a century of first-of-months", () => {
    for (let year = 1990; year <= 2090; year += 1) {
      for (let monthIndex = 1; monthIndex <= 12; monthIndex += 1) {
        expect(weekdayOf(year, monthIndex, 1)).toBe(
          new Date(Date.UTC(year, monthIndex - 1, 1)).getUTCDay(),
        );
      }
    }
  });

  it("knows the dates the grids below are built from", () => {
    // 1 July 2026 is a Wednesday; 1 February 2028 is a Tuesday.
    expect(weekdayOf(2026, 7, 1)).toBe(3);
    expect(weekdayOf(2028, 2, 1)).toBe(2);
    expect(weekdayOf(2028, 2, 29)).toBe(2);
  });
});

describe("calendarGrid", () => {
  it("places February 2028 (leap) with a two-cell offset on a Sunday start", () => {
    const grid = calendarGrid(month(2, 2028));
    expect(grid.dayCount).toBe(29);
    expect(grid.startColumn).toBe(2);
    expect(grid.header).toEqual(["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]);
    expect(grid.weeks).toHaveLength(CALENDAR_WEEK_ROWS);
    expect(grid.weeks[0]).toEqual([null, null, 1, 2, 3, 4, 5]);
    // 29 days from column 2 end in row 4, column 2; the rest of that row and the 6th stay blank.
    expect(grid.weeks[4]).toEqual([27, 28, 29, null, null, null, null]);
    expect(grid.weeks[5]).toEqual([null, null, null, null, null, null, null]);
    // Every day exactly once, 1..29, and no day outside the month.
    expect(daysOf(grid)).toEqual(Array.from({ length: 29 }, (_, index) => index + 1));
  });

  it("shifts February 2028 by one column on a Monday start", () => {
    const sunday = calendarGrid(month(2, 2028, "sunday"));
    const monday = calendarGrid(month(2, 2028, "monday"));
    expect(monday.startColumn).toBe(1);
    expect(monday.header).toEqual(["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]);
    // Monday-starting weeks put Tuesday (the 1st) second: same day, one column earlier.
    expect(monday.weeks[0]).toEqual([null, 1, 2, 3, 4, 5, 6]);
    expect(daysOf(monday)).toEqual(daysOf(sunday));
    expect(monday.dayCount).toBe(sunday.dayCount);
  });

  it("puts a 31-day month starting on Sunday in exactly six rows", () => {
    // 1 March 2026 is a Sunday: the widest grid a month can need is 6 blanks-free rows of 31 days.
    expect(weekdayOf(2026, 3, 1)).toBe(0);
    const grid = calendarGrid(month(3, 2026));
    expect(grid.startColumn).toBe(0);
    expect(grid.weeks[0]).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(grid.weeks[4]).toEqual([29, 30, 31, null, null, null, null]);
    expect(daysOf(grid)).toHaveLength(31);
  });

  it("puts a 28-day month starting on Sunday in four rows and leaves the rest blank", () => {
    // 1 February 2026 is a Sunday, and February 2026 has 28 days.
    expect(weekdayOf(2026, 2, 1)).toBe(0);
    const grid = calendarGrid(month(2, 2026));
    expect(grid.weeks[3]).toEqual([22, 23, 24, 25, 26, 27, 28]);
    expect(
      grid.weeks
        .slice(4)
        .flat()
        .every((value) => value === null),
    ).toBe(true);
    expect(daysOf(grid)).toHaveLength(28);
  });

  it("titles the grid with the month and year it drew", () => {
    expect(calendarGrid(month(2, 2028)).title).toBe("FEBRUARY 2028");
    expect(calendarGrid(month(12, 2026)).title).toBe("DECEMBER 2026");
  });

  it("is deterministic for identical inputs", () => {
    expect(calendarGrid(month(2, 2028, "monday"))).toEqual(calendarGrid(month(2, 2028, "monday")));
    // And the default is July 2026, the month the gallery card has always shown.
    const byDefault = calendarGrid(DEFAULT_CALENDAR_MONTH);
    expect(byDefault.title).toBe("JULY 2026");
    expect(byDefault.dayCount).toBe(31);
    expect(byDefault.startColumn).toBe(3);
  });

  it("clamps a malformed month into a drawable grid", () => {
    const clamped = calendarGrid({ month: 13, year: -4, weekStart: "sunday" });
    expect(clamped.title).toBe("DECEMBER 1");
    expect(clamped.dayCount).toBe(31);
  });
});

describe("the calendar Page Part", () => {
  it("carries the drawn month's grid into the table", () => {
    const table = calendarTable(month(2, 2028));
    expect(table.rows).toBe(7);
    expect(table.cols).toBe(7);
    expect(table.cells[0]!.map((cell) => cell.text)).toEqual([
      "Sun",
      "Mon",
      "Tue",
      "Wed",
      "Thu",
      "Fri",
      "Sat",
    ]);
    expect(table.cells[1]!.map((cell) => cell.text)).toEqual(["", "", "1", "2", "3", "4", "5"]);
    const days = table.cells
      .slice(1)
      .flat()
      .map((cell) => cell.text)
      .filter((text) => text !== "")
      .map(Number);
    expect(days).toEqual(Array.from({ length: 29 }, (_, index) => index + 1));
  });

  it("titles the part from the month it was built for", () => {
    const part = buildPagePart({
      partId: "monthly-calendar",
      id: "cal",
      pageSetup: LETTER,
      calendar: month(2, 2028, "monday"),
    });
    const story = Object.values(part.stories)[0];
    expect(story?.paragraphs[0]?.runs[0]?.text).toBe("FEBRUARY 2028");
    const table = part.group.children.find((child) => child.type === "table");
    expect(table?.type === "table" ? table.cells[0]![0]!.text : "").toBe("Mon");
  });

  it("builds byte-identically for the same month twice", () => {
    const first = buildPagePart({
      partId: "monthly-calendar",
      id: "cal",
      pageSetup: LETTER,
      calendar: month(2, 2028),
    });
    const second = buildPagePart({
      partId: "monthly-calendar",
      id: "cal",
      pageSetup: LETTER,
      calendar: month(2, 2028),
    });
    expect(second.group).toEqual(first.group);
    expect(second.stories).toEqual(first.stories);
  });

  it("keeps the gallery's spec when no month is asked for", () => {
    const spec = pagePartSpec("monthly-calendar");
    expect(spec?.widthPt).toBe(420);
    expect(spec?.heightPt).toBe(190);
    expect(spec?.description).not.toContain("$");
    const other = pagePartSpec("pull-quote", { calendar: month(2, 2028) });
    expect(other).toBe(pagePartSpec("pull-quote"));
  });
});
