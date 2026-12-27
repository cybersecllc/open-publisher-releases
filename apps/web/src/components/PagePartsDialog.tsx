/**
 * Insert → Page Parts… (issue #263).
 *
 * A gallery of ready-made composed blocks: pull quote, sidebar callout, event info box, tear-off
 * coupon, header banner, monthly calendar, and the two extras the catalogue ships (fact box, stat
 * strip). The dialog owns only the form — the parts are data and geometry in `@opub/templates`, so
 * every card previews the verifiable objects (see `../templates/pageParts.ts`) and an insert is ONE
 * undoable `AddObjects` through the single `useDocumentStore`; Ctrl+Z removes the whole group.
 */
import { useEffect, useState, type ReactElement } from "react";
import {
  CALENDAR_MAX_YEAR,
  CALENDAR_MIN_YEAR,
  DEFAULT_CALENDAR_MONTH,
  monthName,
  normalizeCalendarMonth,
  type CalendarMonth,
  type CalendarWeekStart,
} from "@opub/templates";

import { useDocumentStore } from "../state/documentStore.js";
import { newObjectId } from "../state/newDocument.js";
import {
  DEFAULT_PART_ACCENT,
  PAGE_PART_GALLERY,
  pagePartEntry,
  pagePartInsert,
  pagePartPreview,
  type PagePartPreview,
} from "../templates/pageParts.js";

/** The one part the month selectors apply to (#490). */
const CALENDAR_PART_ID = "monthly-calendar";

/** Swatches the card offers; the text field still accepts any `#RRGGBB`. */
const SWATCHES: ReadonlyArray<string> = [
  DEFAULT_PART_ACCENT,
  "#111827",
  "#7c2d12",
  "#0f766e",
  "#7e22ce",
  "#b91c1c",
];

/** `#RRGGBB`, the accent contract `buildPagePart` forwards to the schema's colours. */
const COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;

export interface PagePartsDialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
}

/**
 * One card's thumbnail, drawn from the objects the insert would produce. The SVG's view box is the
 * part's design box in points, so every shape and every glyph is the real geometry at its real size
 * — nothing here measures text (that belongs to `@opub/layout`).
 */
function previewSvg(preview: PagePartPreview): ReactElement {
  return (
    <svg
      aria-hidden="true"
      data-testid="page-part-preview"
      viewBox={`0 0 ${preview.widthPt} ${preview.heightPt}`}
      preserveAspectRatio="xMinYMin meet"
      className="h-24 w-full rounded bg-white"
    >
      {preview.shapes.map((shape) => (
        <rect
          key={shape.id}
          x={shape.x}
          y={shape.y}
          width={Math.max(0, shape.width)}
          height={Math.max(0, shape.height)}
          rx={shape.cornerRadiusPt}
          ry={shape.cornerRadiusPt}
          fill={shape.fill ?? "none"}
          stroke={shape.strokeWidthPt > 0 ? (shape.stroke ?? "none") : "none"}
          strokeWidth={shape.strokeWidthPt}
          strokeDasharray={shape.strokeDash === null ? undefined : shape.strokeDash.join(" ")}
        />
      ))}
      {preview.tables.map((table) => (
        <g key={table.id}>
          {table.cells.map((cell, index) => (
            <g key={`${table.id}-cell-${String(index)}`}>
              {cell.fill !== null && (
                <rect
                  x={cell.x}
                  y={cell.y}
                  width={cell.width}
                  height={cell.height}
                  fill={cell.fill}
                  stroke="#d1d5db"
                  strokeWidth={0.5}
                />
              )}
              {cell.text !== "" && (
                <text
                  x={
                    cell.align === "center"
                      ? cell.x + cell.width / 2
                      : cell.align === "right"
                        ? cell.x + cell.width - 2
                        : cell.x + 2
                  }
                  y={cell.y + cell.height / 2}
                  dominantBaseline="middle"
                  textAnchor={
                    cell.align === "center" ? "middle" : cell.align === "right" ? "end" : "start"
                  }
                  fontSize={cell.fontSizePt}
                  fontWeight={cell.fontWeight}
                  fill={cell.color}
                >
                  {cell.text}
                </text>
              )}
            </g>
          ))}
        </g>
      ))}
      {preview.labels.map((label) => (
        <text
          key={label.id}
          x={label.x}
          y={label.y}
          textAnchor="start"
          dominantBaseline="hanging"
          fontSize={label.fontSizePt}
          fontWeight={label.fontWeight}
          fontStyle={label.italic ? "italic" : undefined}
          fill={label.color}
          // One line per frame: the card is a shape cue, not a layout.
          xmlSpace="preserve"
        >
          {label.text}
        </text>
      ))}
    </svg>
  );
}

export function PagePartsDialog({ open, onClose }: PagePartsDialogProps) {
  const [partId, setPartId] = useState<string>(PAGE_PART_GALLERY[0]?.id ?? "pull-quote");
  const [accent, setAccent] = useState(DEFAULT_PART_ACCENT);
  const [calendar, setCalendar] = useState<CalendarMonth>(DEFAULT_CALENDAR_MONTH);
  const [insertError, setInsertError] = useState<string | null>(null);

  // A fresh open starts from the documented defaults; no half-typed colour or month is carried over.
  useEffect(() => {
    if (!open) return;
    setPartId(PAGE_PART_GALLERY[0]?.id ?? "pull-quote");
    setAccent(DEFAULT_PART_ACCENT);
    setCalendar(DEFAULT_CALENDAR_MONTH);
    setInsertError(null);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const accentValid = COLOR_PATTERN.test(accent);
  const entry = pagePartEntry(partId);
  const preview = entry === undefined ? null : pagePartPreview(entry.id, accent, calendar);

  const insert = (): void => {
    if (!accentValid) {
      setInsertError("Enter an accent color as #RRGGBB.");
      return;
    }
    if (entry === undefined) return;
    setInsertError(null);
    const state = useDocumentStore.getState();
    const page = state.document.pages[state.activePageIndex];
    if (page === undefined) return;
    const idPrefix = newObjectId(`pagepart_${entry.id}`);
    try {
      const { command, groupId } = pagePartInsert({
        partId: entry.id,
        pageId: page.id,
        pageSetup: state.document.pageSetup,
        pageIndex: state.activePageIndex,
        idPrefix,
        accentColor: accent,
        ...(entry.id === CALENDAR_PART_ID ? { calendar } : {}),
      });
      state.executeCommand(command);
      // The group's id is the whole part: selecting it selects every frame the group carries.
      state.setSelection([groupId]);
      onClose();
    } catch (error) {
      setInsertError(error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      onClick={onClose}
    >
      <div
        data-testid="page-parts-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="page-parts-dialog-title"
        className="max-h-[90vh] w-full max-w-3xl overflow-auto rounded-lg border border-neutral-700 bg-neutral-800 p-5 text-sm whitespace-normal text-neutral-200 shadow-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="mb-4 flex items-baseline justify-between">
          <h2 id="page-parts-dialog-title" className="text-base font-semibold">
            Insert Page Part
          </h2>
          <span className="text-xs text-neutral-400">
            Ready-made groups, sized to the margin box
          </span>
        </div>

        <div
          data-testid="page-part-gallery"
          role="radiogroup"
          aria-label="Page parts"
          className="grid grid-cols-2 gap-2 sm:grid-cols-3"
        >
          {PAGE_PART_GALLERY.map((card) => {
            const cardPreview =
              card.id === entry?.id && preview !== null
                ? preview
                : pagePartPreview(card.id, accentValid ? accent : DEFAULT_PART_ACCENT);
            return (
              <button
                key={card.id}
                type="button"
                role="radio"
                aria-checked={card.id === entry?.id}
                data-testid={`page-part-card-${card.id}`}
                onClick={() => {
                  setPartId(card.id);
                  setInsertError(null);
                }}
                className={`rounded border p-2 text-left ${
                  card.id === entry?.id
                    ? "border-sky-500 bg-sky-500/10"
                    : "border-neutral-600 bg-neutral-900 hover:bg-neutral-700"
                }`}
              >
                {previewSvg(cardPreview)}
                <span className="mt-1 block text-xs font-medium">{card.title}</span>
              </button>
            );
          })}
        </div>

        {entry !== undefined && (
          <p data-testid="page-part-description" className="mt-3 text-xs text-neutral-400">
            {entry.description}
          </p>
        )}

        <div className="mt-4 flex items-center gap-3">
          <label htmlFor="page-part-accent" className="text-xs text-neutral-300">
            Accent color
          </label>
          <input
            id="page-part-accent"
            data-testid="page-part-accent"
            type="text"
            value={accent}
            spellCheck={false}
            onChange={(event) => setAccent(event.target.value.trim())}
            className="w-24 rounded border border-neutral-600 bg-neutral-900 px-2 py-1 font-mono text-xs"
          />
          <div className="flex gap-1" data-testid="page-part-swatches">
            {SWATCHES.map((swatch) => (
              <button
                key={swatch}
                type="button"
                aria-label={`Use ${swatch}`}
                data-testid={`page-part-swatch-${swatch.slice(1)}`}
                onClick={() => setAccent(swatch)}
                className="h-5 w-5 rounded border border-neutral-500"
                style={{ backgroundColor: swatch }}
              />
            ))}
          </div>
          {!accentValid && (
            <span className="text-xs text-red-400" role="alert">
              Use #RRGGBB.
            </span>
          )}
        </div>

        {entry?.id === CALENDAR_PART_ID && (
          <div
            data-testid="page-part-calendar-controls"
            className="mt-3 flex flex-wrap items-end gap-3"
          >
            <label className="flex flex-col gap-1 text-xs text-neutral-300">
              Month
              <select
                data-testid="page-part-calendar-month"
                aria-label="Calendar month"
                value={calendar.month}
                onChange={(event) =>
                  setCalendar(
                    normalizeCalendarMonth({ ...calendar, month: Number(event.target.value) }),
                  )
                }
                className="rounded border border-neutral-600 bg-neutral-900 px-2 py-1 text-xs text-neutral-200"
              >
                {Array.from({ length: 12 }, (_unused, index) => index + 1).map((month) => (
                  <option key={month} value={month}>
                    {monthName(month)}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1 text-xs text-neutral-300">
              Year
              <input
                data-testid="page-part-calendar-year"
                aria-label="Calendar year"
                type="number"
                min={CALENDAR_MIN_YEAR}
                max={CALENDAR_MAX_YEAR}
                step={1}
                value={calendar.year}
                onChange={(event) => {
                  if (event.target.value.trim() === "") return;
                  const parsed = Number(event.target.value);
                  if (!Number.isFinite(parsed)) return;
                  setCalendar(normalizeCalendarMonth({ ...calendar, year: parsed }));
                }}
                className="w-20 rounded border border-neutral-600 bg-neutral-900 px-2 py-1 text-right font-mono text-xs text-neutral-200 tabular-nums"
              />
            </label>
            <label className="flex flex-col gap-1 text-xs text-neutral-300">
              Week starts
              <select
                data-testid="page-part-calendar-week-start"
                aria-label="Calendar week start"
                value={calendar.weekStart}
                onChange={(event) =>
                  setCalendar(
                    normalizeCalendarMonth({
                      ...calendar,
                      weekStart: event.target.value as CalendarWeekStart,
                    }),
                  )
                }
                className="rounded border border-neutral-600 bg-neutral-900 px-2 py-1 text-xs text-neutral-200"
              >
                <option value="sunday">Sunday</option>
                <option value="monday">Monday</option>
              </select>
            </label>
            <span className="pb-1 text-xs text-neutral-400">
              {`Years ${String(CALENDAR_MIN_YEAR)}-${String(CALENDAR_MAX_YEAR)}`}
            </span>
          </div>
        )}

        {insertError !== null && (
          <p data-testid="page-part-error" role="alert" className="mt-3 text-xs text-red-400">
            {insertError}
          </p>
        )}

        <div className="mt-5 flex items-center justify-end gap-2">
          <button
            type="button"
            data-testid="page-part-cancel"
            onClick={onClose}
            className="rounded border border-neutral-600 px-3 py-1 text-xs hover:bg-neutral-700"
          >
            Cancel
          </button>
          <button
            type="button"
            data-testid="page-part-insert"
            onClick={insert}
            disabled={!accentValid || entry === undefined}
            className="rounded bg-brand-600 px-3 py-1 text-xs font-medium text-white hover:bg-brand-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Insert part
          </button>
        </div>
      </div>
    </div>
  );
}
