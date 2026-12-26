/**
 * Page Parts (#263): the reusable composed blocks the editor's gallery drops onto a page.
 *
 * The public surface is deliberately small — the catalogue, the builder and the one insert command.
 * Everything else (block specs, palette tokens, the fitting arithmetic) is an implementation detail
 * of `build.ts`, so a part can grow without widening the package's API.
 */
export {
  PAGE_PART_IDS,
  PAGE_PARTS,
  isPagePartId,
  pagePartSpec,
  type PagePartId,
  type PagePartOptions,
} from "./parts.js";

export {
  CALENDAR_COLUMNS,
  CALENDAR_MAX_YEAR,
  CALENDAR_MIN_YEAR,
  CALENDAR_WEEK_ROWS,
  DEFAULT_CALENDAR_MONTH,
  calendarGrid,
  columnOfWeekday,
  daysInMonth,
  isLeapYear,
  monthName,
  normalizeCalendarMonth,
  weekdayOf,
  type CalendarGrid,
  type CalendarMonth,
  type CalendarWeekStart,
} from "./calendar.js";

export {
  DEFAULT_PART_ACCENT,
  MIN_PART_SCALE,
  buildPagePart,
  marginBoxForPage,
  pagePartCommand,
  partObjects,
  type BuildPagePartRequest,
  type BuiltPagePart,
  type MarginBox,
  type PagePartInsertRequest,
} from "./build.js";

export type {
  PagePartSpec,
  PartAlign,
  PartBlock,
  PartBox,
  PartColor,
  PartParagraph,
  PartShapeBlock,
  PartTableCell,
  PartTableBlock,
  PartTextBlock,
} from "./spec.js";
