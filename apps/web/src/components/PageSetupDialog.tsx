/**
 * File -> Page Setup… (issue #193) and the document metadata it also edits (#494).
 *
 * The dialog owns only the form: every length is typed in the chosen display unit (the document's
 * active one when it opens) and converted to points through `../state/pageSetup.ts` before it
 * reaches the store. Applying is ONE `executeBatch` of typed commands on the single
 * `useDocumentStore` — `SetPageSetup` plus, only when a field changed, `SetDocumentMetadata` — so
 * the page geometry and the metadata block are one undoable step.
 */

import {
  DocumentMetadataSchema,
  type Command,
  type DocumentMetadata,
  type PageSetup,
} from "@opub/core";
import { useEffect, useState } from "react";

import { useDocumentStore } from "../state/documentStore.js";
import {
  MAX_PAGE_COLUMNS,
  PAGE_SETUP_UNITS,
  PAGE_SIZE_PRESETS,
  formatLength,
  matchPreset,
  orientationOf,
  orientedSize,
  parseLengthInput,
  sizeFromPreset,
  validatePageSetup,
  type Orientation,
  type PageSetupUnit,
  type PageSizeChoice,
} from "../state/pageSetup.js";

/** The four margins the dialog edits; inside/outside are the facing-page pair. */
const MARGIN_SIDES = ["top", "bottom", "inside", "outside"] as const;

type MarginSide = (typeof MARGIN_SIDES)[number];

const MARGIN_LABELS: Record<MarginSide, string> = {
  top: "Top",
  bottom: "Bottom",
  inside: "Inside",
  outside: "Outside",
};

const UNIT_LABELS: Record<PageSetupUnit, string> = {
  in: "Inches",
  mm: "Millimetres",
  cm: "Centimetres",
  pt: "Points",
};

type MarginTexts = Record<MarginSide, string>;

/**
 * The metadata block the dialog edits, taken from the schema itself so the defaults shown to the
 * user are the defaults stored in the `.opub`, and the caps on the inputs come from one place.
 */
const EMPTY_METADATA: DocumentMetadata = DocumentMetadataSchema.parse({});

/** Input caps, matching the schema's own limits so the form cannot author a refused value. */
const METADATA_LIMITS = { title: 2000, author: 1000, subject: 2000, keyword: 200 } as const;

/** A comma-separated draft from the keywords box: split, trim, drop blanks, cap each at 200. */
function parseKeywords(text: string): string[] {
  return text
    .split(",")
    .map((keyword) => keyword.trim().slice(0, METADATA_LIMITS.keyword))
    .filter((keyword) => keyword.length > 0);
}

function zeroMargins(): MarginTexts {
  return { top: "0", bottom: "0", inside: "0", outside: "0" };
}

export interface PageSetupDialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
}

export function PageSetupDialog({ open, onClose }: PageSetupDialogProps) {
  const [unit, setUnit] = useState<PageSetupUnit>("in");
  const [width, setWidth] = useState("8.5");
  const [height, setHeight] = useState("11");
  const [orientation, setOrientation] = useState<Orientation>("portrait");
  const [margins, setMargins] = useState<MarginTexts>(zeroMargins);
  const [bleed, setBleed] = useState("0");
  const [columns, setColumns] = useState("1");
  const [gutter, setGutter] = useState("0");
  const [facingPages, setFacingPages] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Document metadata (#494). Text drafts, parsed into the block only on Apply.
  const [metaTitle, setMetaTitle] = useState("");
  const [metaAuthor, setMetaAuthor] = useState("");
  const [metaSubject, setMetaSubject] = useState("");
  const [metaKeywords, setMetaKeywords] = useState("");
  const [metaLanguage, setMetaLanguage] = useState(EMPTY_METADATA.language);

  // A fresh open starts from the document's stored geometry, in the active display unit. A
  // half-typed value from a previous visit is never carried into the next one.
  useEffect(() => {
    if (!open) return;
    const state = useDocumentStore.getState();
    const setup = state.document.pageSetup;
    const activeUnit = state.document.displayUnit;
    setUnit(activeUnit);
    setWidth(formatLength(setup.widthPt, activeUnit));
    setHeight(formatLength(setup.heightPt, activeUnit));
    setOrientation(orientationOf(setup));
    setMargins({
      top: formatLength(setup.margins.top, activeUnit),
      bottom: formatLength(setup.margins.bottom, activeUnit),
      inside: formatLength(setup.margins.inside, activeUnit),
      outside: formatLength(setup.margins.outside, activeUnit),
    });
    setBleed(formatLength(setup.bleedPt, activeUnit));
    setColumns(String(setup.columns.count));
    setGutter(formatLength(setup.columns.gutterPt, activeUnit));
    setFacingPages(setup.facingPages);
    const metadata = state.document.metadata ?? EMPTY_METADATA;
    setMetaTitle(metadata.title);
    setMetaAuthor(metadata.author);
    setMetaSubject(metadata.subject);
    setMetaKeywords(metadata.keywords.join(", "));
    setMetaLanguage(metadata.language);
    setError(null);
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

  const parsedWidth = parseLengthInput(width, unit);
  const parsedHeight = parseLengthInput(height, unit);

  // The picker follows the fields rather than holding its own choice: typing a custom size starts
  // reading as "Custom" as soon as the numbers stop matching a preset.
  const sizeChoice: PageSizeChoice =
    parsedWidth !== null && parsedHeight !== null
      ? matchPreset({ widthPt: parsedWidth, heightPt: parsedHeight })
      : "custom";

  /** Re-expresses every length field in `next`, rounding through the points the document stores. */
  const changeUnit = (next: PageSetupUnit): void => {
    if (next === unit) return;
    const convert = (text: string): string => {
      const points = parseLengthInput(text, unit);
      return points === null ? text : formatLength(points, next);
    };
    setWidth(convert(width));
    setHeight(convert(height));
    setMargins({
      top: convert(margins.top),
      bottom: convert(margins.bottom),
      inside: convert(margins.inside),
      outside: convert(margins.outside),
    });
    setBleed(convert(bleed));
    setGutter(convert(gutter));
    setUnit(next);
    setError(null);
  };

  const changePreset = (choice: PageSizeChoice): void => {
    if (choice === "custom") return;
    const size = sizeFromPreset(choice, orientation);
    setWidth(formatLength(size.widthPt, unit));
    setHeight(formatLength(size.heightPt, unit));
    setError(null);
  };

  /** Swaps width and height when the new reading order differs; a custom size swaps too. */
  const changeOrientation = (next: Orientation): void => {
    setOrientation(next);
    if (parsedWidth === null || parsedHeight === null) return;
    const size = orientedSize(parsedWidth, parsedHeight, next);
    setWidth(formatLength(size.widthPt, unit));
    setHeight(formatLength(size.heightPt, unit));
    setError(null);
  };

  const changeDimension = (side: "width" | "height") => (event: { target: { value: string } }) => {
    const value = event.target.value;
    if (side === "width") setWidth(value);
    else setHeight(value);
    setError(null);
    const nextWidth = side === "width" ? parseLengthInput(value, unit) : parsedWidth;
    const nextHeight = side === "height" ? parseLengthInput(value, unit) : parsedHeight;
    if (nextWidth !== null && nextHeight !== null) {
      setOrientation(orientationOf({ widthPt: nextWidth, heightPt: nextHeight }));
    }
  };

  const changeMargin = (side: MarginSide) => (event: { target: { value: string } }) => {
    const value = event.target.value;
    setMargins((current) => ({ ...current, [side]: value }));
    setError(null);
  };

  const apply = (): void => {
    if (parsedWidth === null) {
      setError("Enter the page width as a positive number.");
      return;
    }
    if (parsedHeight === null) {
      setError("Enter the page height as a positive number.");
      return;
    }

    const parsedMargins: Partial<Record<MarginSide, number>> = {};
    for (const side of MARGIN_SIDES) {
      const points = parseLengthInput(margins[side], unit);
      if (points === null) {
        setError(`Enter the ${MARGIN_LABELS[side].toLowerCase()} margin as a number of 0 or more.`);
        return;
      }
      parsedMargins[side] = points;
    }

    const bleedPt = parseLengthInput(bleed, unit);
    if (bleedPt === null) {
      setError("Enter the bleed as a number of 0 or more.");
      return;
    }

    const columnCount = Number(columns.trim());
    if (
      columns.trim().length === 0 ||
      !Number.isInteger(columnCount) ||
      columnCount < 1 ||
      columnCount > MAX_PAGE_COLUMNS
    ) {
      setError(`Enter the column count as a whole number from 1 to ${MAX_PAGE_COLUMNS}.`);
      return;
    }

    const gutterPt = parseLengthInput(gutter, unit);
    if (gutterPt === null) {
      setError("Enter the column gutter as a number of 0 or more.");
      return;
    }

    const state = useDocumentStore.getState();
    const candidate: PageSetup = {
      ...state.document.pageSetup,
      widthPt: parsedWidth,
      heightPt: parsedHeight,
      facingPages,
      margins: {
        top: parsedMargins.top ?? 0,
        bottom: parsedMargins.bottom ?? 0,
        inside: parsedMargins.inside ?? 0,
        outside: parsedMargins.outside ?? 0,
      },
      bleedPt,
      columns: { count: columnCount, gutterPt },
    };

    const validation = validatePageSetup(candidate, unit);
    if (!validation.ok) {
      setError(validation.message);
      return;
    }

    // Metadata (#494) is validated here only to keep the dialog's own error line; the command is
    // still the authority (it re-parses the merged block through the schema).
    const nextMetadata: DocumentMetadata = {
      title: metaTitle,
      author: metaAuthor,
      subject: metaSubject,
      keywords: parseKeywords(metaKeywords),
      language: metaLanguage,
    };
    const parsedMetadata = DocumentMetadataSchema.safeParse(nextMetadata);
    if (!parsedMetadata.success) {
      const first = parsedMetadata.error.issues[0];
      setError(`Metadata: ${first ? first.message : "invalid value"}.`);
      return;
    }
    // A document that never authored metadata shows the schema defaults; leaving them alone must
    // not create a metadata block, or every page-setup Apply would rewrite the file.
    const metadataChanged =
      JSON.stringify(parsedMetadata.data) !==
      JSON.stringify(state.document.metadata ?? EMPTY_METADATA);

    setError(null);
    // Page geometry and metadata land in one batch, so Apply is exactly one undo step.
    const commands: Command[] = [
      {
        type: "SetPageSetup",
        pageSetup: {
          widthPt: validation.setup.widthPt,
          heightPt: validation.setup.heightPt,
          facingPages: validation.setup.facingPages,
          margins: validation.setup.margins,
          bleedPt: validation.setup.bleedPt,
          columns: validation.setup.columns,
        },
      },
    ];
    if (metadataChanged) {
      commands.push({ type: "SetDocumentMetadata", metadata: parsedMetadata.data });
    }
    state.executeBatch(commands);
    // The page just changed shape; refit rather than leaving the old zoom framing dead space.
    state.zoomToFitPage();
    onClose();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      onClick={onClose}
    >
      <div
        data-testid="page-setup-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="page-setup-dialog-title"
        className="w-full max-w-xl rounded-lg border border-neutral-700 bg-neutral-800 p-5 text-sm whitespace-normal text-neutral-200 shadow-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="mb-4 flex items-baseline justify-between">
          <h2 id="page-setup-dialog-title" className="text-base font-semibold">
            Page Setup
          </h2>
          <span className="text-xs text-neutral-400">Sizes are stored in points</span>
        </div>

        <div className="flex flex-wrap items-end gap-3">
          <label className="flex flex-col gap-1 text-xs text-neutral-300">
            Page size
            <select
              data-testid="page-setup-size"
              aria-label="Page size preset"
              value={sizeChoice}
              onChange={(event) => changePreset(event.target.value as PageSizeChoice)}
              className="w-48 rounded border border-neutral-600 bg-neutral-900 px-2 py-1 text-xs text-neutral-200"
            >
              {PAGE_SIZE_PRESETS.map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {preset.label}
                </option>
              ))}
              <option value="custom">Custom</option>
            </select>
          </label>

          <label className="flex flex-col gap-1 text-xs text-neutral-300">
            Orientation
            <select
              data-testid="page-setup-orientation"
              aria-label="Page orientation"
              value={orientation}
              onChange={(event) => changeOrientation(event.target.value as Orientation)}
              className="w-32 rounded border border-neutral-600 bg-neutral-900 px-2 py-1 text-xs text-neutral-200"
            >
              <option value="portrait">Portrait</option>
              <option value="landscape">Landscape</option>
            </select>
          </label>

          <div
            data-testid="page-setup-unit"
            role="group"
            aria-label="Page setup units"
            className="flex items-center gap-1"
          >
            {PAGE_SETUP_UNITS.map((choice) => (
              <button
                key={choice}
                type="button"
                data-testid={`page-setup-unit-${choice}`}
                aria-pressed={choice === unit}
                title={UNIT_LABELS[choice]}
                onClick={() => changeUnit(choice)}
                className={`rounded border px-2 py-1 text-xs ${
                  choice === unit
                    ? "border-sky-500 bg-sky-500/10 text-sky-200"
                    : "border-neutral-600 hover:bg-neutral-700"
                }`}
              >
                {choice}
              </button>
            ))}
          </div>
        </div>

        <div className="mt-4 grid grid-cols-2 gap-3">
          <label className="flex flex-col gap-1 text-xs text-neutral-300">
            Width ({unit})
            <input
              data-testid="page-setup-width"
              aria-label="Page width"
              type="number"
              min="0"
              step="0.01"
              value={width}
              onChange={changeDimension("width")}
              className="rounded border border-neutral-600 bg-neutral-900 px-2 py-1 font-mono text-xs"
            />
          </label>
          <label className="flex flex-col gap-1 text-xs text-neutral-300">
            Height ({unit})
            <input
              data-testid="page-setup-height"
              aria-label="Page height"
              type="number"
              min="0"
              step="0.01"
              value={height}
              onChange={changeDimension("height")}
              className="rounded border border-neutral-600 bg-neutral-900 px-2 py-1 font-mono text-xs"
            />
          </label>
        </div>

        <fieldset className="mt-4">
          <legend className="text-xs text-neutral-300">Margins ({unit})</legend>
          <div className="mt-2 grid grid-cols-2 gap-3 sm:grid-cols-4">
            {MARGIN_SIDES.map((side) => (
              <label key={side} className="flex flex-col gap-1 text-xs text-neutral-300">
                {MARGIN_LABELS[side]}
                <input
                  data-testid={`page-setup-margin-${side}`}
                  aria-label={`${MARGIN_LABELS[side]} margin`}
                  type="number"
                  min="0"
                  step="0.01"
                  value={margins[side]}
                  onChange={changeMargin(side)}
                  className="rounded border border-neutral-600 bg-neutral-900 px-2 py-1 font-mono text-xs"
                />
              </label>
            ))}
          </div>
        </fieldset>

        <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3">
          <label className="flex flex-col gap-1 text-xs text-neutral-300">
            Bleed ({unit})
            <input
              data-testid="page-setup-bleed"
              aria-label="Bleed"
              type="number"
              min="0"
              step="0.001"
              value={bleed}
              onChange={(event) => {
                setBleed(event.target.value);
                setError(null);
              }}
              className="rounded border border-neutral-600 bg-neutral-900 px-2 py-1 font-mono text-xs"
            />
          </label>
          <label className="flex flex-col gap-1 text-xs text-neutral-300">
            Columns
            <input
              data-testid="page-setup-columns"
              aria-label="Column count"
              type="number"
              min="1"
              max={MAX_PAGE_COLUMNS}
              step="1"
              value={columns}
              onChange={(event) => {
                setColumns(event.target.value);
                setError(null);
              }}
              className="rounded border border-neutral-600 bg-neutral-900 px-2 py-1 font-mono text-xs"
            />
          </label>
          <label className="flex flex-col gap-1 text-xs text-neutral-300">
            Gutter ({unit})
            <input
              data-testid="page-setup-gutter"
              aria-label="Column gutter"
              type="number"
              min="0"
              step="0.01"
              value={gutter}
              onChange={(event) => {
                setGutter(event.target.value);
                setError(null);
              }}
              className="rounded border border-neutral-600 bg-neutral-900 px-2 py-1 font-mono text-xs"
            />
          </label>
        </div>

        <label className="mt-4 flex items-center gap-2 text-xs text-neutral-300">
          <input
            data-testid="page-setup-facing-pages"
            type="checkbox"
            checked={facingPages}
            onChange={(event) => setFacingPages(event.target.checked)}
          />
          Facing pages (inside and outside margins, spread view)
        </label>

        <fieldset
          data-testid="document-metadata-section"
          className="mt-4 rounded border border-neutral-700 p-3"
        >
          <legend className="px-1 text-xs text-neutral-300">Document metadata (PDF export)</legend>
          <div className="mt-1 grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="flex flex-col gap-1 text-xs text-neutral-300">
              Title
              <input
                data-testid="document-metadata-title"
                aria-label="Document title"
                type="text"
                maxLength={METADATA_LIMITS.title}
                value={metaTitle}
                placeholder="Falls back to the document title"
                onChange={(event) => {
                  setMetaTitle(event.target.value);
                  setError(null);
                }}
                className="rounded border border-neutral-600 bg-neutral-900 px-2 py-1 text-xs"
              />
            </label>
            <label className="flex flex-col gap-1 text-xs text-neutral-300">
              Author
              <input
                data-testid="document-metadata-author"
                aria-label="Document author"
                type="text"
                maxLength={METADATA_LIMITS.author}
                value={metaAuthor}
                onChange={(event) => {
                  setMetaAuthor(event.target.value);
                  setError(null);
                }}
                className="rounded border border-neutral-600 bg-neutral-900 px-2 py-1 text-xs"
              />
            </label>
            <label className="flex flex-col gap-1 text-xs text-neutral-300">
              Subject
              <input
                data-testid="document-metadata-subject"
                aria-label="Document subject"
                type="text"
                maxLength={METADATA_LIMITS.subject}
                value={metaSubject}
                onChange={(event) => {
                  setMetaSubject(event.target.value);
                  setError(null);
                }}
                className="rounded border border-neutral-600 bg-neutral-900 px-2 py-1 text-xs"
              />
            </label>
            <label className="flex flex-col gap-1 text-xs text-neutral-300">
              Keywords (comma separated)
              <input
                data-testid="document-metadata-keywords"
                aria-label="Document keywords"
                type="text"
                value={metaKeywords}
                onChange={(event) => {
                  setMetaKeywords(event.target.value);
                  setError(null);
                }}
                className="rounded border border-neutral-600 bg-neutral-900 px-2 py-1 text-xs"
              />
            </label>
            <label className="flex flex-col gap-1 text-xs text-neutral-300">
              Language (BCP-47, e.g. en-US)
              <input
                data-testid="document-metadata-language"
                aria-label="Document language"
                type="text"
                value={metaLanguage}
                onChange={(event) => {
                  setMetaLanguage(event.target.value);
                  setError(null);
                }}
                className="rounded border border-neutral-600 bg-neutral-900 px-2 py-1 font-mono text-xs"
              />
            </label>
          </div>
        </fieldset>

        {error !== null && (
          <p data-testid="page-setup-error" role="alert" className="mt-3 text-xs text-red-400">
            {error}
          </p>
        )}

        <div className="mt-5 flex items-center justify-end gap-2">
          <button
            type="button"
            data-testid="page-setup-cancel"
            onClick={onClose}
            className="rounded border border-neutral-600 px-3 py-1 text-xs hover:bg-neutral-700"
          >
            Cancel
          </button>
          <button
            type="button"
            data-testid="page-setup-apply"
            onClick={apply}
            className="rounded bg-brand-600 px-3 py-1 text-xs font-medium text-white hover:bg-brand-700"
          >
            Apply
          </button>
        </div>
      </div>
    </div>
  );
}
