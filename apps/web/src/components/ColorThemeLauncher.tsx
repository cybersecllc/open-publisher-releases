import { useEffect, useMemo, useRef, useState } from "react";

import { PALETTE_SLOTS, type Command, type Document, type PaletteColors } from "@opub/core";

import { useModalFocus } from "../a11y/dialogFocus.js";
import {
  detectPalette,
  PALETTE_SLOT_LABELS,
  paletteCandidates,
  paletteSwapPreview,
  summarizeSwap,
  type Palette,
} from "../styles/palettes.js";

/**
 * One-click Color Theme swap (issue #208), opened from the Styles panel.
 *
 * The launcher is pure in the sense the rest of the inspector panels are: the document and the
 * command dispatcher arrive as props, so the whole dialog renders under `renderToStaticMarkup` in
 * Node with no store. It previews each candidate palette against the palette the document already
 * reads as (`detectPalette`), says exactly how many fills/strokes/text colours/named styles Apply
 * would rewrite and how many stored colours it will leave alone, and dispatches **one**
 * `SwapPalette` command — so `Ctrl+Z` restores the document's prior colours in a single step.
 *
 * Apply is disabled when nothing would change (including "this is already the document's palette")
 * or when no candidate shares a colour with the document, because either swap would be a guess.
 *
 * The modal itself is exported separately as {@link ColorThemeDialog} (#589): the QuickFormatBar's
 * `Color theme…` chip needs the same preview/apply dialog with no trigger of its own. The launcher
 * below is that trigger plus the open flag — one dialog implementation, two entry points.
 */
export interface ColorThemeLauncherProps {
  readonly document: Document;
  readonly executeCommand: (command: Command) => void;
  /** The local Brand Kit's swatches; five or more make a "Brand Kit" palette available. */
  readonly brandColors?: readonly string[];
}

/** The launcher's props plus the open flag: the caller owns whether the modal is showing. */
export interface ColorThemeDialogProps extends ColorThemeLauncherProps {
  readonly open: boolean;
  readonly onClose: () => void;
}

/** The five role swatches of a palette, in slot order — the option's visual identity. */
function SwatchStrip({ colors }: { readonly colors: PaletteColors }) {
  return (
    <span
      aria-hidden="true"
      className="flex h-3 overflow-hidden rounded-sm border border-neutral-700"
    >
      {PALETTE_SLOTS.map((slot) => (
        <span
          key={slot}
          className="h-full flex-1"
          style={{ backgroundColor: colors[slot] }}
          title={PALETTE_SLOT_LABELS[slot]}
        />
      ))}
    </span>
  );
}

/**
 * The Color Theme modal (#589), controlled by its mount point. It holds only the pending pick;
 * `open` and `onClose` belong to the caller, so the Styles panel and the QuickFormatBar share this
 * one implementation instead of keeping two copies of the swap preview in sync.
 */
export function ColorThemeDialog({
  open,
  onClose,
  document,
  executeCommand,
  brandColors = [],
}: ColorThemeDialogProps) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalFocus(open, dialogRef);

  const candidates = useMemo(() => paletteCandidates(brandColors), [brandColors]);
  const selected = candidates.find((candidate) => candidate.id === selectedId) ?? null;
  const preview = selected === null ? null : paletteSwapPreview(document, selected, candidates);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  // A fresh open starts with nothing selected: the preview is a step the user takes, not a
  // palette silently armed to fire.
  useEffect(() => {
    if (open) setSelectedId(null);
  }, [open]);

  const apply = (palette: Palette): void => {
    const swap = paletteSwapPreview(document, palette, candidates);
    if (swap === null || swap.summary.total === 0) return;
    executeCommand(swap.command);
    onClose();
  };

  return (
    <>
      {open && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
          onClick={() => onClose()}
        >
          <div
            ref={dialogRef}
            data-testid="color-theme-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="color-theme-title"
            className="w-full max-w-lg rounded-lg border border-neutral-700 bg-neutral-800 p-4 text-sm whitespace-normal text-neutral-200 shadow-2xl"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="mb-3 flex items-baseline justify-between">
              <h2 id="color-theme-title" className="text-base font-semibold">
                Color Theme
              </h2>
              <button
                type="button"
                data-testid="color-theme-close"
                onClick={() => onClose()}
                className="rounded border border-neutral-600 px-2 py-0.5 text-[11px] text-neutral-300 hover:bg-neutral-700"
              >
                Close
              </button>
            </div>

            <p data-testid="color-theme-source" className="mb-2 text-[11px] text-neutral-400">
              {sourceSummary(document, candidates)}
            </p>

            <div
              data-testid="color-theme-options"
              role="radiogroup"
              aria-label="Palettes"
              className="mb-3 grid grid-cols-2 gap-1.5"
            >
              {candidates.map((palette) => {
                const active = palette.id === selectedId;
                return (
                  <button
                    key={palette.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    data-autofocus={palette.id === candidates[0]?.id ? true : undefined}
                    data-testid={`color-theme-option-${palette.id}`}
                    onClick={() => setSelectedId(palette.id)}
                    className={`flex flex-col gap-1 rounded border p-1.5 text-left ${
                      active
                        ? "border-sky-500 bg-sky-500/10"
                        : "border-neutral-600 bg-neutral-900 hover:bg-neutral-700"
                    }`}
                  >
                    <SwatchStrip colors={palette.colors} />
                    <span className="text-[11px] font-medium">{palette.name}</span>
                  </button>
                );
              })}
            </div>

            {selected !== null && (
              <div data-testid="color-theme-preview" className="mb-3 text-[11px]">
                {preview === null ? (
                  <p className="text-amber-300">
                    This document uses none of {selected.name}&apos;s colors, so a swap would have
                    no source to read from.
                  </p>
                ) : (
                  <>
                    <p className="text-neutral-300">
                      <span className="text-neutral-400">{preview.source.name} → </span>
                      {preview.target.name}: {summarizeSwap(preview.summary)}
                    </p>
                    {preview.summary.total === 0 ? (
                      <p className="mt-0.5 text-neutral-400">
                        The document already reads as {preview.target.name}.
                      </p>
                    ) : (
                      preview.untouchedColors.length > 0 && (
                        <p className="mt-0.5 text-neutral-400">
                          {preview.untouchedColors.length} other color
                          {preview.untouchedColors.length === 1 ? " is" : "s are"} not in{" "}
                          {preview.source.name} and will stay as they are.
                        </p>
                      )
                    )}
                  </>
                )}
              </div>
            )}

            <div className="flex justify-end gap-1.5">
              <button
                type="button"
                data-testid="color-theme-apply"
                disabled={selected === null || preview === null || preview.summary.total === 0}
                title={
                  selected === null
                    ? "Choose a palette first"
                    : "Apply this palette as one undoable step"
                }
                onClick={() => selected !== null && apply(selected)}
                className="rounded border border-brand-600 bg-brand-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-brand-700 disabled:cursor-not-allowed disabled:border-neutral-700 disabled:bg-transparent disabled:text-neutral-400"
              >
                Apply palette
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

/**
 * The Styles panel's entry point (#208): the trigger plus the shared dialog. Mount points that
 * have their own trigger (the QuickFormatBar's `Color theme…` chip, #589) render
 * {@link ColorThemeDialog} directly and own the open flag themselves.
 */
export function ColorThemeLauncher({
  document,
  executeCommand,
  brandColors = [],
}: ColorThemeLauncherProps) {
  const [open, setOpen] = useState(false);

  return (
    <>
      <button
        type="button"
        data-testid="color-theme-open"
        aria-haspopup="dialog"
        aria-expanded={open}
        title="Recolor the document from one palette to another"
        onClick={() => setOpen((value) => !value)}
        className="w-full rounded border border-neutral-600 px-1.5 py-0.5 text-left text-[11px] text-neutral-300 hover:bg-neutral-700"
      >
        Color theme…
      </button>

      <ColorThemeDialog
        open={open}
        onClose={() => setOpen(false)}
        document={document}
        executeCommand={executeCommand}
        brandColors={brandColors}
      />
    </>
  );
}

/** The dialog's opening line: which palette the open document reads as, or that none matched. */
function sourceSummary(doc: Document, candidates: readonly Palette[]): string {
  const source = detectPalette(doc, candidates);
  if (source === null) {
    return "No palette color found in this document — a theme swap needs colors it recognizes.";
  }
  return `This document reads as ${source.name}. Pick a palette to preview the swap.`;
}
