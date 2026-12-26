/**
 * The built-in Page Parts (#263) — eight composed blocks, as data.
 *
 * Each spec places its blocks in its own design box (origin top-left, points). The palette is a set
 * of tokens resolved by the builder, so the gallery can hand every part the same accent while the
 * specs stay literal geometry:
 *
 * | token           | meaning                                              |
 * | --------------- | ---------------------------------------------------- |
 * | `$accent`       | the one colour a caller may override at insert time   |
 * | `$accent-soft`  | a wash of the accent, for quote plates                |
 * | `$ink`          | body and headline text                                |
 * | `$muted`        | secondary text                                        |
 * | `$rule`         | hairlines, card outlines and table borders            |
 * | `$tint`         | the card fill behind text                             |
 * | `$paper`        | white                                              |
 * | `$white`        | text painted on the accent                            |
 * | `$white-soft`   | secondary text painted on the accent                  |
 *
 * Family choices follow the bundled faces (`Inter`, `Lora`, `JetBrains Mono`), so a part renders in
 * the same fonts the templates ship and the PDF exporter embeds.
 */
import {
  DEFAULT_CALENDAR_MONTH,
  calendarGrid,
  type CalendarGrid,
  type CalendarMonth,
} from "./calendar.js";
import type { PagePartSpec, PartParagraph, PartTableCell, PartTableBlock } from "./spec.js";

/** Font families the parts draw with; all three ship in `packages/templates/fonts`. */
const SANS = "Inter";
const SERIF = "Lora";
const MONO = "JetBrains Mono";

/** Body copy at the sizes the parts use, so a spec reads as design, not as a run object. */
function body(text: string, sizePt: number, extra: Partial<PartParagraph> = {}): PartParagraph {
  return {
    text,
    fontFamily: SANS,
    fontSizePt: sizePt,
    color: "$muted",
    lineHeight: 1.35,
    ...extra,
  };
}

/** A bold headline or figure. */
function heading(
  text: string,
  sizePt: number,
  family: string,
  extra: Partial<PartParagraph> = {},
): PartParagraph {
  return {
    text,
    fontFamily: family,
    fontSizePt: sizePt,
    fontWeight: 700,
    color: "$ink",
    lineHeight: 1.15,
    ...extra,
  };
}

/** A small label: dates, captions and column labels. */
function label(text: string, extra: Partial<PartParagraph> = {}): PartParagraph {
  return { text, fontFamily: MONO, fontSizePt: 8, color: "$muted", lineHeight: 1.2, ...extra };
}

/** A calendar cell; the header row is the only bold, filled one. */
function dayCell(text: string): PartTableCell {
  return {
    text,
    align: "right",
    fontFamily: SANS,
    fontSizePt: 9,
    color: "$ink",
    fillColor: null,
  };
}

function weekdayCell(text: string): PartTableCell {
  return {
    text,
    align: "center",
    fontFamily: SANS,
    fontSizePt: 8,
    fontWeight: 700,
    color: "$white",
    fillColor: "$accent",
  };
}

/**
 * The week rows of a grid: six rows of seven cells, day numbers where the month has a day and blank
 * cells elsewhere (#490). The offsets are the real weekday of the 1st, so February 2028 opens on
 * Tuesday and its 29th lands in the last row — the properties the grid test pins.
 */
function monthWeeks(grid: CalendarGrid): PartTableCell[][] {
  return grid.weeks.map((row) =>
    row.map((dateNumber) => (dateNumber === null ? dayCell("") : dayCell(String(dateNumber)))),
  );
}

/** The seven-column grid: one header row plus six week rows, laid out from `grid`. */
function calendarTable(grid: CalendarGrid): PartTableBlock {
  const columnWidth = 60;
  const headerHeight = 22;
  const weekHeight = 25;
  const weeks = monthWeeks(grid);
  return {
    kind: "table",
    name: "Calendar grid",
    box: { x: 0, y: 18, width: columnWidth * 7, height: headerHeight + weekHeight * 6 },
    columnWidthsPt: Array.from({ length: 7 }, () => columnWidth),
    rowHeightsPt: [headerHeight, ...Array.from({ length: 6 }, () => weekHeight)],
    rows: [grid.header.map(weekdayCell), ...weeks],
    borderColor: "$rule",
    borderWidthPt: 0.75,
    headerRowFill: "$accent",
    alternatingRowFill: null,
  };
}

export const PULL_QUOTE_ID = "pull-quote";
export const SIDEBAR_CALLOUT_ID = "sidebar-callout";
export const EVENT_INFO_BOX_ID = "event-info-box";
export const TEAR_OFF_COUPON_ID = "tear-off-coupon";
export const HEADER_BANNER_ID = "header-banner";
export const MONTHLY_CALENDAR_ID = "monthly-calendar";
export const FACT_BOX_ID = "fact-box";
export const STAT_STRIP_ID = "stat-strip";

const PULL_QUOTE: PagePartSpec<PagePartId> = {
  id: PULL_QUOTE_ID,
  title: "Pull Quote",
  description: "An accent bar beside a large italic quotation and its attribution.",
  groupName: "Pull quote",
  widthPt: 240,
  heightPt: 132,
  blocks: [
    {
      kind: "shape",
      name: "Quote plate",
      box: { x: 0, y: 0, width: 240, height: 132 },
      fillColor: "$accent-soft",
      cornerRadiusPt: 3,
    },
    {
      kind: "shape",
      name: "Accent bar",
      box: { x: 0, y: 0, width: 4, height: 132 },
      fillColor: "$accent",
    },
    {
      kind: "text",
      name: "Quote",
      box: { x: 22, y: 16, width: 200, height: 84 },
      paragraphs: [
        {
          text: "“Good design is obvious. Great design is transparent.”",
          fontFamily: SERIF,
          fontSizePt: 15,
          italic: true,
          color: "$ink",
          lineHeight: 1.3,
        },
      ],
    },
    {
      kind: "text",
      name: "Attribution",
      box: { x: 22, y: 102, width: 200, height: 18 },
      paragraphs: [
        label("— Joe Sparano, designer", { fontFamily: SANS, fontSizePt: 8.5, color: "$ink" }),
      ],
    },
  ],
};

const SIDEBAR_CALLOUT: PagePartSpec<PagePartId> = {
  id: SIDEBAR_CALLOUT_ID,
  title: "Sidebar Callout",
  description: "A tinted card with an accent rule, a heading and two paragraphs of body copy.",
  groupName: "Sidebar callout",
  widthPt: 190,
  heightPt: 150,
  blocks: [
    {
      kind: "shape",
      name: "Callout card",
      box: { x: 0, y: 0, width: 190, height: 150 },
      fillColor: "$tint",
      cornerRadiusPt: 6,
    },
    {
      kind: "shape",
      name: "Accent rule",
      box: { x: 0, y: 0, width: 190, height: 3 },
      fillColor: "$accent",
    },
    {
      kind: "text",
      name: "Callout heading",
      box: { x: 14, y: 12, width: 162, height: 22 },
      paragraphs: [heading("What this means", 12, SANS)],
    },
    {
      kind: "text",
      name: "Callout body",
      box: { x: 14, y: 36, width: 162, height: 104 },
      paragraphs: [
        body(
          "The consultation closes on the last Friday of the month. Every response is published alongside the final design.",
          9.5,
          { spaceAfterPt: 6 },
        ),
        body("Comments can be left at the town hall or sent by post.", 9.5),
      ],
    },
  ],
};

const EVENT_INFO_BOX: PagePartSpec<PagePartId> = {
  id: EVENT_INFO_BOX_ID,
  title: "Event Info Box",
  description: "A card that states the date, the time and the venue in their own lines.",
  groupName: "Event info",
  widthPt: 220,
  heightPt: 140,
  blocks: [
    {
      kind: "shape",
      name: "Info card",
      box: { x: 0, y: 0, width: 220, height: 140 },
      fillColor: "$tint",
      strokeColor: "$rule",
      strokeWidthPt: 0.75,
      cornerRadiusPt: 4,
    },
    {
      kind: "shape",
      name: "Accent bar",
      box: { x: 0, y: 0, width: 4, height: 140 },
      fillColor: "$accent",
    },
    {
      kind: "text",
      name: "Event title",
      box: { x: 16, y: 12, width: 190, height: 18 },
      paragraphs: [heading("Summer Social", 11.5, SANS)],
    },
    {
      kind: "text",
      name: "Date",
      box: { x: 16, y: 34, width: 190, height: 14 },
      paragraphs: [label("THURSDAY 12 JUNE", { color: "$accent" })],
    },
    {
      kind: "text",
      name: "Time",
      box: { x: 16, y: 50, width: 190, height: 20 },
      paragraphs: [heading("7:00 – 9:30 PM", 13, SANS)],
    },
    {
      kind: "text",
      name: "Venue",
      box: { x: 16, y: 76, width: 190, height: 14 },
      paragraphs: [body("Riverside Boathouse", 9.5, { color: "$ink", lineHeight: 1.2 })],
    },
    {
      kind: "text",
      name: "Address",
      box: { x: 16, y: 92, width: 190, height: 30 },
      paragraphs: [body("East Bank Road, Mill Lane", 8.5, { lineHeight: 1.3 })],
    },
  ],
};

const TEAR_OFF_COUPON: PagePartSpec<PagePartId> = {
  id: TEAR_OFF_COUPON_ID,
  title: "Tear-Off Coupon",
  description: "A dashed coupon with a perforation, a discount headline and an expiry.",
  groupName: "Coupon",
  widthPt: 220,
  heightPt: 96,
  blocks: [
    {
      kind: "shape",
      name: "Coupon outline",
      box: { x: 0, y: 0, width: 220, height: 96 },
      fillColor: "$paper",
      strokeColor: "$ink",
      strokeWidthPt: 1.25,
      strokeDash: [6, 4],
      cornerRadiusPt: 2,
    },
    {
      kind: "shape",
      shape: "line",
      name: "Perforation",
      box: { x: 128, y: 8, width: 0, height: 80 },
      strokeColor: "$muted",
      strokeWidthPt: 0.75,
      strokeDash: [4, 3],
    },
    {
      kind: "text",
      name: "Discount",
      box: { x: 14, y: 14, width: 104, height: 38 },
      paragraphs: [heading("20% OFF", 24, SERIF, { color: "$accent", lineHeight: 1.05 })],
    },
    {
      kind: "text",
      name: "Terms",
      box: { x: 14, y: 54, width: 104, height: 30 },
      paragraphs: [
        body("One per customer. Cannot be combined with other offers.", 7.5, { lineHeight: 1.3 }),
      ],
    },
    {
      kind: "text",
      name: "Expiry",
      box: { x: 140, y: 16, width: 66, height: 60 },
      paragraphs: [
        heading("Expires 31 Dec", 9, SANS, { lineHeight: 1.25, spaceAfterPt: 4 }),
        label("CODE RIVER20", { fontSizePt: 7.5 }),
      ],
    },
  ],
};

const HEADER_BANNER: PagePartSpec<PagePartId> = {
  id: HEADER_BANNER_ID,
  title: "Header Banner",
  description: "A full-width colour bar carrying a title and a subtitle.",
  groupName: "Header banner",
  widthPt: 504,
  heightPt: 76,
  blocks: [
    {
      kind: "shape",
      name: "Banner bar",
      box: { x: 0, y: 0, width: 504, height: 76 },
      fillColor: "$accent",
    },
    {
      kind: "text",
      name: "Banner title",
      box: { x: 20, y: 14, width: 464, height: 30 },
      paragraphs: [heading("Riverside Gazette", 22, SERIF, { color: "$white" })],
    },
    {
      kind: "text",
      name: "Banner subtitle",
      box: { x: 20, y: 46, width: 464, height: 18 },
      paragraphs: [body("News, notices and the week ahead", 9.5, { color: "$white-soft" })],
    },
  ],
};

/**
 * The Monthly Calendar part for one `(month, year, weekStart)`.
 *
 * A calendar is the one part whose content is a function of its arguments, so its spec is built
 * rather than declared: same inputs, same grid, no clock and no randomness (#490). The design box
 * never changes — six week rows hold any month — so the gallery card, the inserted group and the
 * page all share one geometry.
 */
export function calendarPagePart(calendar: CalendarMonth): PagePartSpec<PagePartId> {
  const grid = calendarGrid(calendar);
  return {
    id: MONTHLY_CALENDAR_ID,
    title: "Monthly Calendar",
    description:
      "A seven-column calendar grid with day-of-week headers and the days of the chosen month.",
    groupName: "Monthly calendar",
    widthPt: 420,
    heightPt: 190,
    blocks: [
      {
        kind: "text",
        name: "Month title",
        box: { x: 0, y: 0, width: 420, height: 14 },
        paragraphs: [label(grid.title, { align: "right" })],
      },
      calendarTable(grid),
    ],
  };
}

const MONTHLY_CALENDAR: PagePartSpec<PagePartId> = calendarPagePart(DEFAULT_CALENDAR_MONTH);

const FACT_BOX: PagePartSpec<PagePartId> = {
  id: FACT_BOX_ID,
  title: "Fact Box",
  description: "An outlined panel with a heading and a short bulleted list of facts.",
  groupName: "Fact box",
  widthPt: 200,
  heightPt: 160,
  blocks: [
    {
      kind: "shape",
      name: "Fact card",
      box: { x: 0, y: 0, width: 200, height: 160 },
      fillColor: "$paper",
      strokeColor: "$rule",
      strokeWidthPt: 0.75,
      cornerRadiusPt: 3,
    },
    {
      kind: "shape",
      name: "Accent rule",
      box: { x: 0, y: 0, width: 200, height: 3 },
      fillColor: "$accent",
    },
    {
      kind: "text",
      name: "Fact heading",
      box: { x: 14, y: 14, width: 172, height: 20 },
      paragraphs: [heading("Key facts", 11, SANS)],
    },
    {
      kind: "text",
      name: "Fact list",
      box: { x: 14, y: 38, width: 172, height: 108 },
      paragraphs: [
        body("Opens 8 am – 6 pm, Monday to Saturday.", 9.5, {
          color: "$ink",
          listType: "bullet",
          spaceAfterPt: 5,
          lineHeight: 1.3,
        }),
        body("Free entry for under-12s.", 9.5, {
          color: "$ink",
          listType: "bullet",
          spaceAfterPt: 5,
          lineHeight: 1.3,
        }),
        body("Accessible entrance on Mill Lane.", 9.5, {
          color: "$ink",
          listType: "bullet",
          lineHeight: 1.3,
        }),
      ],
    },
  ],
};

const STAT_STRIP: PagePartSpec<PagePartId> = {
  id: STAT_STRIP_ID,
  title: "Stat Strip",
  description: "Three figures with captions, each under its own accent rule.",
  groupName: "Stat strip",
  widthPt: 300,
  heightPt: 90,
  blocks: [
    // Three equal columns of 96 pt with a 6 pt gutter, laid out left to right.
    ...["3.2×", "98%", "12k"].flatMap((figure, index) => {
      const x = index * 102;
      const captions = ["MORE READERS", "RETURN VISITORS", "COURSES RUN"];
      return [
        {
          kind: "shape" as const,
          name: `Column rule ${String(index + 1)}`,
          box: { x, y: 0, width: 96, height: 3 },
          fillColor: "$accent",
        },
        {
          kind: "text" as const,
          name: `Figure ${String(index + 1)}`,
          box: { x, y: 10, width: 96, height: 34 },
          paragraphs: [heading(figure, 24, SERIF, { color: "$accent" })],
        },
        {
          kind: "text" as const,
          name: `Caption ${String(index + 1)}`,
          box: { x, y: 50, width: 96, height: 14 },
          paragraphs: [label(captions[index]!)],
        },
      ];
    }),
  ],
};

/** Every built-in part, in gallery order. */
export const PAGE_PARTS: readonly PagePartSpec<PagePartId>[] = [
  PULL_QUOTE,
  SIDEBAR_CALLOUT,
  EVENT_INFO_BOX,
  TEAR_OFF_COUPON,
  HEADER_BANNER,
  MONTHLY_CALENDAR,
  FACT_BOX,
  STAT_STRIP,
];

/** Every part id, in gallery order. */
export const PAGE_PART_IDS = [
  PULL_QUOTE_ID,
  SIDEBAR_CALLOUT_ID,
  EVENT_INFO_BOX_ID,
  TEAR_OFF_COUPON_ID,
  HEADER_BANNER_ID,
  MONTHLY_CALENDAR_ID,
  FACT_BOX_ID,
  STAT_STRIP_ID,
] as const;

/** A built-in Page Part id. */
export type PagePartId = (typeof PAGE_PART_IDS)[number];

/** True when `value` is a built-in part id. */
export function isPagePartId(value: string): value is PagePartId {
  return (PAGE_PART_IDS as readonly string[]).includes(value);
}

/** Options a caller may pass when resolving a part's spec; only the calendar reads them (#490). */
export interface PagePartOptions {
  /** Which month the Monthly Calendar part draws; defaults to July 2026. */
  readonly calendar?: CalendarMonth;
}

/**
 * The spec for `id`, or `undefined` for an id this build does not know.
 *
 * `options.calendar` re-derives the Monthly Calendar's spec from that month; every other part has
 * one fixed spec, so omitting the options always answers with the gallery's default.
 */
export function pagePartSpec(
  id: string,
  options?: PagePartOptions,
): PagePartSpec<PagePartId> | undefined {
  if (id === MONTHLY_CALENDAR_ID && options?.calendar !== undefined) {
    return calendarPagePart(options.calendar);
  }
  return PAGE_PARTS.find((part) => part.id === id);
}
