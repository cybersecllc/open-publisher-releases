/**
 * `ExportSheetPreview` — a miniature of the first output sheets in the export dialog (#262).
 *
 * A diagram of the *imposition*, not of the document: `../export/previewModel.ts` decides which
 * logical page sits in which slot (from `@opub/pdf`'s own `imposeBooklet` / `nupLayout`), and this
 * component only paints rectangles, page numbers, the booklet fold, the N-up cut grid and — with
 * print marks on — the red trim and blue bleed boxes. No text is laid out here and no font is
 * measured; a page slot is an empty white box with its number on it.
 *
 * Nothing is memoised away from the dialog's state: the dialog hands over the current form and
 * every render rebuilds the model, which is what makes switching Standard / Booklet / N-up or
 * toggling bleed/crop change the picture in the same frame as the control.
 */
import {
  buildSheetPreview,
  type PreviewInput,
  type PreviewModel,
  type PreviewRect,
  type PreviewSheet,
} from "../export/previewModel.js";

/** CSS pixel width of one sheet miniature. */
export const PREVIEW_SHEET_WIDTH_PX = 96;

export interface ExportSheetPreviewProps {
  /** The dialog's current arrangement, page size and marks. */
  readonly input: PreviewInput;
}

/** CSS pixel size of a sheet miniature, keeping the sheet's aspect ratio. */
export function previewSheetPixelSize(
  widthPt: number,
  heightPt: number,
  widthPx = PREVIEW_SHEET_WIDTH_PX,
): { width: number; height: number } {
  const width = Math.max(1, Math.round(widthPx));
  const height = widthPt > 0 ? Math.round((width * heightPt) / widthPt) : width;
  return { width, height: Math.max(1, height) };
}

function pageLabel(pageNumber: number): string {
  return pageNumber === 0 ? "–" : String(pageNumber);
}

/** One slot: a white page box, or a dashed blank half for a padded booklet position. */
function renderSlot(slot: PreviewSheet["slots"][number], sheet: PreviewSheet, fontSizePt: number) {
  const box = {
    x: slot.rect.x * sheet.widthPt,
    y: slot.rect.y * sheet.heightPt,
    width: slot.rect.width * sheet.widthPt,
    height: slot.rect.height * sheet.heightPt,
  };
  const blank = slot.pageNumber === 0;
  return (
    <g key={`slot-${slot.pageNumber}-${box.x.toFixed(2)}`} data-testid="export-sheet-preview-slot">
      <rect
        data-page={slot.pageNumber}
        {...box}
        fill={blank ? "none" : "#ffffff"}
        stroke={blank ? "#525252" : "#171717"}
        strokeWidth={1}
        strokeDasharray={blank ? "3 2" : undefined}
      />
      <text
        x={box.x + box.width / 2}
        y={box.y + box.height / 2}
        textAnchor="middle"
        dominantBaseline="central"
        fontSize={fontSizePt}
        fontFamily="system-ui, sans-serif"
        fill={blank ? "#737373" : "#171717"}
      >
        {pageLabel(slot.pageNumber)}
      </text>
    </g>
  );
}

function rectAttributes(rect: PreviewRect, sheet: PreviewSheet) {
  return {
    x: rect.x * sheet.widthPt,
    y: rect.y * sheet.heightPt,
    width: rect.width * sheet.widthPt,
    height: rect.height * sheet.heightPt,
  };
}

function sheetComment(sheet: PreviewSheet): string {
  const pages = sheet.slots
    .map((slot) => pageLabel(slot.pageNumber))
    .join(sheet.folds.length > 0 ? " | " : ", ");
  return `${sheet.caption}: ${pages}`;
}

/** One sheet miniature: "Sheet 1 · front" above a diagram of its slots. */
function renderSheet(sheet: PreviewSheet, showMarks: boolean) {
  const { width, height } = previewSheetPixelSize(sheet.widthPt, sheet.heightPt);
  const minPt = Math.min(sheet.widthPt, sheet.heightPt);
  const fontSizePt = Math.max(1, minPt * 0.16);

  return (
    <figure
      key={sheet.index}
      data-testid="export-sheet-preview-sheet"
      data-sheet-index={sheet.index}
      className="flex flex-col items-center gap-1"
    >
      <svg
        aria-hidden="true"
        width={width}
        height={height}
        viewBox={`0 0 ${sheet.widthPt} ${sheet.heightPt}`}
        className="border border-neutral-600 bg-neutral-700"
      >
        {sheet.slots.map((slot) => renderSlot(slot, sheet, fontSizePt))}

        {sheet.grid.map((line, index) => (
          <line
            key={`grid-${index}`}
            x1={line.x0 * sheet.widthPt}
            y1={line.y0 * sheet.heightPt}
            x2={line.x1 * sheet.widthPt}
            y2={line.y1 * sheet.heightPt}
            stroke="#737373"
            strokeWidth={1}
            strokeDasharray="2 3"
          />
        ))}

        {sheet.folds.map((line, index) => (
          <line
            key={`fold-${index}`}
            x1={line.x0 * sheet.widthPt}
            y1={line.y0 * sheet.heightPt}
            x2={line.x1 * sheet.widthPt}
            y2={line.y1 * sheet.heightPt}
            stroke="#fbbf24"
            strokeWidth={1.5}
            strokeDasharray="4 3"
          />
        ))}

        {sheet.cuts.map((line, index) => (
          <line
            key={`cut-${index}`}
            x1={line.x0 * sheet.widthPt}
            y1={line.y0 * sheet.heightPt}
            x2={line.x1 * sheet.widthPt}
            y2={line.y1 * sheet.heightPt}
            stroke="#a3a3a3"
            strokeWidth={0.5}
          />
        ))}

        {showMarks && (
          // Red trim: the box the cutter follows. Blue bleed: the sheet's full MediaBox.
          <rect
            {...rectAttributes(sheet.trim, sheet)}
            fill="none"
            stroke="#ef4444"
            strokeWidth={1}
            strokeDasharray="3 2"
          />
        )}
        {showMarks && sheet.bleed !== null && (
          <rect
            {...rectAttributes(sheet.bleed, sheet)}
            fill="none"
            stroke="#3b82f6"
            strokeWidth={1}
            strokeDasharray="1 3"
          />
        )}
      </svg>
      <figcaption className="text-[10px] text-neutral-400">{sheet.caption}</figcaption>
    </figure>
  );
}

/**
 * The dialog's preview strip: up to two sheet miniatures, captioned, or a one-line explanation
 * when the current form describes sheets the exporter would refuse.
 */
export function ExportSheetPreview({ input }: ExportSheetPreviewProps) {
  let model: PreviewModel | null = null;
  let error: string | null = null;
  try {
    model = buildSheetPreview(input);
  } catch (cause) {
    error = cause instanceof Error ? cause.message : String(cause);
  }

  if (model === null || model.sheets.length === 0) {
    return (
      <p data-testid="export-sheet-preview" className="text-xs text-neutral-400">
        {error ?? "The preview appears once the document has pages."}
      </p>
    );
  }

  const showMarks = input.bleed || input.crop;
  return (
    <div
      data-testid="export-sheet-preview"
      role="img"
      aria-label={`Sheet preview: ${model.sheets.map(sheetComment).join("; ")}`}
      className="flex items-center justify-center gap-3"
    >
      {model.sheets.map((sheet) => renderSheet(sheet, showMarks))}
    </div>
  );
}
