/**
 * Insert -> Page Border… (issue #267).
 *
 * The gallery owns only the form: preset, colour, lock. `../templates/pageBorders.ts` is pure
 * geometry, so every preset is one `AddObjects` command executed through the single
 * `useDocumentStore` — the border is inserted at `index: 0` (behind existing page objects) and
 * Ctrl+Z removes it in one step, exactly like any other command-authored object.
 */

import { useEffect, useState, type ReactElement } from "react";

import { useDocumentStore } from "../state/documentStore.js";
import { newObjectId } from "../state/newDocument.js";
import {
  DEFAULT_BORDER_COLOR,
  PAGE_BORDER_PRESETS,
  type PageBorderPreset,
  buildPageBorderGroup,
  pageBorderCommand,
} from "../templates/pageBorders.js";

/** Swatches the picker offers; the text field still accepts any `#RRGGBB` / `#RRGGBBAA`. */
const SWATCHES: ReadonlyArray<string> = [
  DEFAULT_BORDER_COLOR,
  "#111827",
  "#7c2d12",
  "#0f766e",
  "#1d4ed8",
  "#7e22ce",
  "#b91c1c",
  "#b45309",
];

/** `#RRGGBB` or `#RRGGBBAA`, the schema's contract for fills and strokes. */
const COLOR_PATTERN = /^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

export interface PageBorderDialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
}

/**
 * A thumbnail of one preset, drawn from the same generator the insert uses — so the gallery cannot
 * show a border the document would not get. Coordinates are scaled into a fixed SVG view box.
 */
function presetPreview(
  preset: PageBorderPreset,
  color: string,
): { shapes: ReactElement[]; viewBox: string } {
  // A generic 100 × 70 thumbnail: the presets only need a margin box, not a real page.
  const width = 100;
  const height = 70;
  const group = buildPageBorderGroup({
    preset,
    color,
    id: `preview_${preset}`,
    pageSetup: {
      widthPt: width,
      heightPt: height,
      facingPages: false,
      margins: { top: 0, bottom: 0, inside: 0, outside: 0 },
      bleedPt: 0,
      columns: { count: 1, gutterPt: 12 },
    },
  });
  const shapes = group.children.map((child) => {
    const style = {
      fill: child.type === "shape" ? (child.fillColor ?? "none") : "none",
      stroke: child.type === "shape" ? (child.strokeColor ?? "none") : "none",
      strokeWidth: child.type === "shape" ? child.strokeWidthPt : 0,
      strokeDasharray:
        child.type === "shape" && child.strokeDash !== undefined
          ? child.strokeDash.join(" ")
          : undefined,
    };
    return (
      <rect
        key={child.id}
        x={child.x}
        y={child.y}
        width={Math.max(0, child.width)}
        height={Math.max(0, child.height)}
        {...style}
      />
    );
  });
  return { shapes, viewBox: `0 0 ${width} ${height}` };
}

export function PageBorderDialog({ open, onClose }: PageBorderDialogProps) {
  const [preset, setPreset] = useState<PageBorderPreset>("simple");
  const [color, setColor] = useState(DEFAULT_BORDER_COLOR);
  const [locked, setLocked] = useState(true);
  const [insertError, setInsertError] = useState<string | null>(null);

  // A fresh open starts from the documented defaults; a half-typed colour is not carried over.
  useEffect(() => {
    if (!open) return;
    setPreset("simple");
    setColor(DEFAULT_BORDER_COLOR);
    setLocked(true);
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

  const colorValid = COLOR_PATTERN.test(color);
  const selected = PAGE_BORDER_PRESETS.find((entry) => entry.id === preset);

  const insert = (): void => {
    if (!colorValid) {
      setInsertError("Enter a border color as #RRGGBB or #RRGGBBAA.");
      return;
    }
    setInsertError(null);
    const state = useDocumentStore.getState();
    const page = state.document.pages[state.activePageIndex];
    if (page === undefined) return;
    const id = newObjectId("pageborder");
    try {
      state.executeCommand(
        pageBorderCommand({
          pageId: page.id,
          preset,
          color,
          id,
          pageSetup: state.document.pageSetup,
          pageIndex: state.activePageIndex,
          locked,
        }),
      );
      state.setSelection([id]);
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
        data-testid="page-border-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="page-border-dialog-title"
        className="w-full max-w-xl rounded-lg border border-neutral-700 bg-neutral-800 p-5 text-sm whitespace-normal text-neutral-200 shadow-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="mb-4 flex items-baseline justify-between">
          <h2 id="page-border-dialog-title" className="text-base font-semibold">
            Insert Page Border
          </h2>
          <span className="text-xs text-neutral-400">Sized to the margin box</span>
        </div>

        <div
          data-testid="page-border-presets"
          role="radiogroup"
          aria-label="Border presets"
          className="grid grid-cols-2 gap-2 sm:grid-cols-3"
        >
          {PAGE_BORDER_PRESETS.map((entry) => {
            const preview = presetPreview(entry.id, colorValid ? color : DEFAULT_BORDER_COLOR);
            return (
              <button
                key={entry.id}
                type="button"
                role="radio"
                aria-checked={entry.id === preset}
                data-testid={`page-border-preset-${entry.id}`}
                onClick={() => setPreset(entry.id)}
                className={`rounded border p-2 text-left ${
                  entry.id === preset
                    ? "border-sky-500 bg-sky-500/10"
                    : "border-neutral-600 bg-neutral-900 hover:bg-neutral-700"
                }`}
              >
                <svg
                  aria-hidden="true"
                  viewBox={preview.viewBox}
                  className="mb-1 h-16 w-full rounded bg-white"
                  preserveAspectRatio="none"
                >
                  {preview.shapes}
                </svg>
                <span className="block text-xs font-medium">{entry.name}</span>
              </button>
            );
          })}
        </div>

        {selected !== undefined && (
          <p className="mt-3 text-xs text-neutral-400">{selected.description}</p>
        )}

        <div className="mt-4 flex items-center gap-3">
          <label htmlFor="page-border-color" className="text-xs text-neutral-300">
            Border color
          </label>
          <input
            id="page-border-color"
            data-testid="page-border-color"
            type="text"
            value={color}
            spellCheck={false}
            onChange={(event) => setColor(event.target.value.trim())}
            className="w-24 rounded border border-neutral-600 bg-neutral-900 px-2 py-1 font-mono text-xs"
          />
          <div className="flex gap-1" data-testid="page-border-swatches">
            {SWATCHES.map((swatch) => (
              <button
                key={swatch}
                type="button"
                aria-label={`Use ${swatch}`}
                data-testid={`page-border-swatch-${swatch.slice(1)}`}
                onClick={() => setColor(swatch)}
                className="h-5 w-5 rounded border border-neutral-500"
                style={{ backgroundColor: swatch }}
              />
            ))}
          </div>
          {!colorValid && (
            <span className="text-xs text-red-400" role="alert">
              Use #RRGGBB or #RRGGBBAA.
            </span>
          )}
        </div>

        <label className="mt-4 flex items-center gap-2 text-xs text-neutral-300">
          <input
            data-testid="page-border-lock"
            type="checkbox"
            checked={locked}
            onChange={(event) => setLocked(event.target.checked)}
          />
          Lock the border (it sits behind the page's objects)
        </label>

        {insertError !== null && (
          <p data-testid="page-border-error" role="alert" className="mt-3 text-xs text-red-400">
            {insertError}
          </p>
        )}

        <div className="mt-5 flex items-center justify-end gap-2">
          <button
            type="button"
            data-testid="page-border-cancel"
            onClick={onClose}
            className="rounded border border-neutral-600 px-3 py-1 text-xs hover:bg-neutral-700"
          >
            Cancel
          </button>
          <button
            type="button"
            data-testid="page-border-insert"
            onClick={insert}
            disabled={!colorValid}
            className="rounded bg-brand-600 px-3 py-1 text-xs font-medium text-white hover:bg-brand-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Insert border
          </button>
        </div>
      </div>
    </div>
  );
}
