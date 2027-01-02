/**
 * The contextual quick-format bar (#271): a slim 36 px strip directly below the top toolbar whose
 * controls follow the selection.
 *
 * Nothing selected — the document-level page-design row (#589): a page-size chip reading the
 * document's preset, then compact `Color theme…`, `Page border…` and `Templates…` buttons. Each of
 * the four opens the *existing* dialog that the File/Insert menus and the Styles panel mount — the
 * bar carries no copy of their form state, only a local open flag, exactly as
 * `PageSetupDialog` was already shared. Text frames selected — font, size, the four character
 * toggles, colour,
 * alignment and list toggles, every click one typed `UpdateText` built by the same helpers the
 * Inspector's character and paragraph panels use. A single shape or image frame — fill, stroke,
 * opacity and corner radius through `SetObjectStyle`, plus Replace/Crop for an image through the
 * same `ReplaceImageAsset` / crop-mode paths `ImageQuickPill` uses.
 *
 * The bar is chrome only: it owns no document state, never measures text, and reads the document
 * from the one `useDocumentStore`. Every decision about *which* controls apply lives in the pure
 * `selection/quickFormat.ts`.
 */
import type { ImageFrameObject, ShapeObject, TableObject, TextFrameObject } from "@opub/core";
import { MAX_TABLE_DIMENSION } from "@opub/core";
import { BUNDLED_FAMILIES } from "@opub/templates";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { isMixed, type Mixed, type ParagraphFormatPatch } from "../editing/paragraphFormat.js";
import {
  flushActiveTextEdit,
  focusActiveTextEdit,
  LETTER_SPACING_MAX_PT,
  LETTER_SPACING_MIN_PT,
  normalizeFontSizePt,
  normalizeLetterSpacingPt,
  normalizeRunColour,
  normalizeTextTransform,
  TEXT_TRANSFORM_OPTIONS,
  type RunFormatPatch,
} from "../editing/textEdit.js";
import { useFontRegistry } from "../hooks/useBundledFonts.js";
import { useAssetStore } from "../io/assetStore.js";
import { readImageAsset } from "../io/imageAsset.js";
import { useIoStore } from "../io/index.js";
import { isEyeDropperSupported, pickColorFromScreen } from "../lib/eyedropper.js";
import { quickPillFrame } from "../selection/imageQuickPill.js";
import {
  QUICK_TEXT_NUMERIC_FIELDS,
  addTableColumnCommand,
  addTableRowCommand,
  headerRowMergeable,
  listTogglePatch,
  mergeHeaderRowCommand,
  normalizeStrokeWidth,
  opacityPatch,
  opacityPercent,
  pageSizeChip,
  quickFormatMode,
  quickParagraphCommands,
  quickParagraphDisplay,
  quickRunCommands,
  quickTextFormatScope,
  quickTextScope,
  quickTextTarget,
  setTableBorderCommand,
  setTableHeaderFillCommand,
  strokeColourPatch,
  supportsCornerRadius,
  supportsFill,
  type QuickParagraphNumericKey,
  type QuickTextEditLike,
} from "../selection/quickFormat.js";
import { useBrandKitStore } from "../state/brandKit.js";
import { frameTextEditSession, useDocumentStore } from "../state/documentStore.js";
import {
  CHARACTER_TOGGLES,
  togglePatch,
  type CharacterToggleKey,
} from "./CharacterFormatSection.js";
import { characterFormatDisplay } from "./characterFormatDisplay.js";
import { ColorThemeDialog } from "./ColorThemeLauncher.js";
import {
  PARAGRAPH_ALIGNMENTS,
  normalizeIndent,
  normalizeLineHeight,
  normalizeSpacing,
} from "./ParagraphFormatSection.js";
import { PageBorderDialog } from "./PageBorderDialog.js";
import { PageSetupDialog } from "./PageSetupDialog.js";
import { TemplatePickerDialog } from "./TemplatePicker.js";

/**
 * The strip itself (#608). It carries no `overflow-x-auto`: at 1366 x 768 that scroller clipped
 * Justify, both list toggles and the last paragraph fields with no affordance saying they were
 * there, and the scrollbar is invisible on the dark strip. Nothing is allowed to run past the
 * right edge now — the text mode moves its extras into the `More` panel below
 * {@link INLINE_TEXT_CONTROLS_MIN_WIDTH} so the always-visible row fits.
 */
const BAR =
  "flex h-9 shrink-0 items-center gap-3 whitespace-nowrap border-b border-neutral-700 bg-neutral-800 px-3 text-xs text-neutral-200";

const BUTTON =
  "rounded border border-neutral-600 px-1.5 py-0.5 text-neutral-200 hover:bg-neutral-700 disabled:cursor-not-allowed disabled:opacity-50";

const TOGGLE_ON = "border-indigo-400 bg-indigo-500/25 text-neutral-100";

const INPUT = "rounded border border-neutral-600 bg-neutral-900 px-1 py-0.5 text-neutral-200";

/**
 * A compact numeric field. `w-20` (80 px) is deliberate (#581): at `w-14` the `Mixed` placeholder
 * was clipped to `Mixec`, and a native number spinner eats ~16 px of the content box, so the
 * placeholder needs room the old width never gave it.
 */
const NUMBER_INPUT = `${INPUT} w-20 text-right tabular-nums placeholder:text-neutral-400`;

/** A visible label beside a compact numeric field: the bar is narrow, so the words stay short. */
const FIELD_LABEL = "shrink-0 text-neutral-400";

/**
 * Window width from which every text control still fits the strip inline (#608).
 *
 * Measured, not guessed: the full text row is 1478 px wide (client rect of its last control plus
 * the strip's padding) at the shipped gap, so a 1500 px window is the first one that can show all
 * of it. Below that the six extras move into the `More` panel and the always-visible row — font,
 * size, the character toggles, colour, alignment and both list toggles — is ~990 px, which fits a
 * 1024 px window with room to spare.
 */
const INLINE_TEXT_CONTROLS_MIN_WIDTH = 1500;

/** Tracks one media query, re-rendering when it flips (the strip follows the window as it resizes). */
function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const list = window.matchMedia(query);
    const sync = () => setMatches(list.matches);
    sync();
    list.addEventListener("change", sync);
    return () => list.removeEventListener("change", sync);
  }, [query]);
  return matches;
}

/**
 * The explicit overflow affordance (#608): a `More ▾` toggle that opens the extras in a panel
 * under the strip instead of letting them be clipped.
 *
 * The panel is rendered only while it is open, so its controls exist exactly once — the same
 * `data-testid`s the inline row used to carry, never a duplicate set. `aria-expanded` /
 * `aria-controls` describe it, Escape and a second press close it, and `onMouseDown` keeps focus in
 * the inline editor's textarea the way every other bar control does.
 */
function QuickMoreControls({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="relative shrink-0">
      <button
        type="button"
        data-testid="quick-format-more"
        aria-haspopup="true"
        aria-expanded={open}
        aria-controls="quick-format-more-panel"
        title="More text controls: tracking, case, line height, paragraph spacing and indent"
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => setOpen((current) => !current)}
        onKeyDown={(event) => {
          if (event.key === "Escape" && open) setOpen(false);
        }}
        className={`rounded border px-1.5 py-0.5 ${
          open ? TOGGLE_ON : "border-neutral-600 hover:bg-neutral-700"
        }`}
      >
        More ▾
      </button>
      {open && (
        <div
          id="quick-format-more-panel"
          data-testid="quick-format-more-panel"
          role="group"
          aria-label="More text formatting"
          className="absolute top-full right-0 z-30 mt-1 grid w-max grid-cols-2 gap-x-3 gap-y-1 rounded border border-neutral-600 bg-neutral-800 p-2 text-xs text-neutral-200 shadow-lg"
        >
          {children}
        </div>
      )}
    </div>
  );
}

/** Guards a number input against empty/NaN text without stealing the field from the user. */
function parseNumber(value: string): number | null {
  if (value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** The page-size chip shown when nothing is selected. */
function PageSizeControl({
  chip,
  onOpen,
}: {
  chip: ReturnType<typeof pageSizeChip>;
  onOpen: () => void;
}) {
  return (
    <button
      type="button"
      data-testid="quick-format-page-size"
      data-preset={chip.presetId}
      title="Page size, orientation and margins…"
      onClick={onOpen}
      className="flex items-center gap-2 rounded border border-neutral-600 px-2 py-0.5 hover:bg-neutral-700"
    >
      <span className="text-neutral-400">Page size</span>
      <span className="font-medium">{chip.label}</span>
    </button>
  );
}

/**
 * One compact page-design action beside the page-size chip (#589).
 *
 * Every one of these opens a dialog the app already mounts from its menu — the bar never grows a
 * second copy of that dialog's state. The visible label is the accessible name (it ends in … like
 * the menu item it mirrors), `aria-haspopup="dialog"` says what a click does, and the shell's
 * global `:focus-visible` ring is what a keyboard user sees.
 */
function QuickActionButton({
  testId,
  label,
  title,
  expanded,
  onClick,
}: {
  testId: string;
  label: string;
  title: string;
  expanded: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      aria-haspopup="dialog"
      aria-expanded={expanded}
      title={title}
      onClick={onClick}
      className="rounded border border-neutral-600 px-2 py-0.5 hover:bg-neutral-700"
    >
      {label}
    </button>
  );
}

/** Opacity of the picker's own promise failures: a broken picker must not break the bar. */
async function pickScreenColor(): Promise<string | null> {
  try {
    return await pickColorFromScreen();
  } catch {
    return null;
  }
}

/**
 * EyeDropper (#484): samples the composited screen through `window.EyeDropper` and hands the
 * normalized `#rrggbb` to the caller's normal style command. Rendered only where the API exists —
 * a picker that cannot pick is worse than no picker, so Firefox/Safari simply do not get one.
 */
function EyeDropperButton({
  label,
  onPick,
  testId,
}: {
  label: string;
  onPick: (hex: string) => void;
  testId: string;
}) {
  if (!isEyeDropperSupported()) return null;
  return (
    <button
      type="button"
      data-testid={testId}
      aria-label={`Pick ${label} from the screen`}
      title={`Pick ${label} from the screen`}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => {
        void pickScreenColor().then((hex) => {
          if (hex !== null) onPick(hex);
        });
      }}
      className={BUTTON}
    >
      Pick
    </button>
  );
}

/**
 * Format painter (#484): copies the one selected object's style and arms the canvas for the next
 * click. A second press disarms it, exactly like Escape and the mode banner's Done.
 */
function FormatPainterButton() {
  const armed = useDocumentStore((state) => state.formatPainter !== null);
  const armFormatPainter = useDocumentStore((state) => state.armFormatPainter);
  const cancelFormatPainter = useDocumentStore((state) => state.cancelFormatPainter);
  return (
    <button
      type="button"
      data-testid="quick-format-painter"
      aria-pressed={armed}
      title={
        armed
          ? "Format painter armed — click a compatible object, Esc to cancel"
          : "Copy this style to the next object you click"
      }
      onClick={() => {
        if (armed) cancelFormatPainter();
        else armFormatPainter();
      }}
      className={`rounded border px-1.5 py-0.5 ${
        armed ? TOGGLE_ON : "border-neutral-600 hover:bg-neutral-700"
      }`}
    >
      Copy style
    </button>
  );
}

/** Font, size, toggles, colour, alignment and list for the selected text frames. */
function TextQuickControls({
  document,
  frames,
  textEdit,
  textSelection16,
}: {
  document: ReturnType<typeof useDocumentStore.getState>["document"];
  frames: readonly TextFrameObject[];
  textEdit: QuickTextEditLike | null;
  textSelection16: { readonly anchor: number; readonly focus: number } | null;
}) {
  const fontState = useFontRegistry();
  const families = useMemo(() => {
    if (fontState.status !== "ready") return [...BUNDLED_FAMILIES];
    const seen: string[] = [];
    for (const face of fontState.registry.listFaces()) {
      if (!seen.includes(face.family)) seen.push(face.family);
    }
    return seen.length === 0 ? [...BUNDLED_FAMILIES] : seen;
  }, [fontState]);

  const target = quickTextTarget(
    document,
    quickTextScope(document, frames, textEdit, textSelection16),
  );
  if (target === null) {
    return <span className="text-neutral-400">Text frame</span>;
  }

  const scope = quickTextFormatScope(target);
  const editing = target.range !== null;

  const applyRun = (patch: RunFormatPatch) => {
    if (editing) flushActiveTextEdit();
    const state = useDocumentStore.getState();
    for (const command of quickRunCommands(state.document, frames, patch, scope)) {
      state.executeCommand(command);
    }
    if (editing && target.range !== null) {
      focusActiveTextEdit(target.range.start16, target.range.end16);
    }
  };

  // The paragraph controls read and write the same scope (#178): alignment, list and the four
  // numeric fields all resolve through `quickParagraphDisplay`, so a field the targeted paragraphs
  // (or the several selected stories) disagree on reads `mixed` rather than the first value.
  const paragraphDisplay = quickParagraphDisplay(document, frames, scope);
  const align = paragraphDisplay?.align ?? "left";
  const alignMixed = paragraphDisplay !== null && isMixed(align);
  const listType = paragraphDisplay?.listType ?? "none";
  const listMixed = paragraphDisplay !== null && isMixed(listType);

  const applyParagraph = (patch: ParagraphFormatPatch) => {
    if (editing) flushActiveTextEdit();
    const state = useDocumentStore.getState();
    for (const command of quickParagraphCommands(state.document, frames, patch, scope)) {
      state.executeCommand(command);
    }
    if (editing && target.range !== null) {
      focusActiveTextEdit(target.range.start16, target.range.end16);
    }
  };

  /**
   * A numeric paragraph control: one command, empty + `Mixed` when the scope disagrees. The visible
   * word and the accessible name come from `QUICK_TEXT_NUMERIC_FIELDS`, so the label a person reads
   * and the one a screen reader hears cannot drift from the unit tests (#581).
   */
  const paragraphNumber = (
    key: QuickParagraphNumericKey,
    value: Mixed<number>,
    normalize: (parsed: number) => number,
    min?: number,
    step = 1,
  ) => {
    const field = QUICK_TEXT_NUMERIC_FIELDS[key];
    const mixed = isMixed(value);
    return (
      <label className="flex items-center gap-1">
        <span className={FIELD_LABEL}>{field.label}</span>
        <input
          data-testid={field.testId}
          aria-label={field.ariaLabel}
          title={mixed ? `${field.ariaLabel} (mixed)` : field.ariaLabel}
          type="number"
          {...(min === undefined ? {} : { min })}
          step={step}
          data-mixed={mixed ? "true" : undefined}
          placeholder={mixed ? "Mixed" : undefined}
          value={mixed ? "" : String(value)}
          onChange={(event) => {
            const parsed = parseNumber(event.target.value);
            if (parsed !== null) applyParagraph({ [key]: normalize(parsed) });
          }}
          className={NUMBER_INPUT}
        />
      </label>
    );
  };

  const activeStory = document.stories[target.frame.storyId];
  const display =
    activeStory === undefined
      ? null
      : characterFormatDisplay(document, activeStory.paragraphs, target.range);
  // Acceptance 2 (#178): the bar reports "mixed" for fields the range's runs disagree on, instead
  // of painting the first run's value. Same helper the Inspector uses, same cascade.
  const familyValue =
    display === null || display.fontFamily === "mixed" ? target.fontFamily : display.fontFamily;
  const size =
    display === null || display.fontSizePt === "mixed" ? target.fontSizePt : display.fontSizePt;
  const colour = display === null || display.color === "mixed" ? target.color : display.color;
  const weight = display === null || display.fontWeight === "mixed" ? null : display.fontWeight;
  const activeKeys: Record<CharacterToggleKey, boolean> = {
    bold: weight === null ? target.bold : weight >= 700,
    italic: display === null || display.italic === "mixed" ? target.italic : display.italic,
    underline:
      display === null || display.underline === "mixed" ? target.underline : display.underline,
    strike:
      display === null || display.strikethrough === "mixed"
        ? target.strikethrough
        : display.strikethrough,
  };
  const mixedToggles: Record<CharacterToggleKey, boolean> = {
    bold: display !== null && display.fontWeight === "mixed",
    italic: display !== null && display.italic === "mixed",
    underline: display !== null && display.underline === "mixed",
    strike: display !== null && display.strikethrough === "mixed",
  };
  const familyMixed = display !== null && display.fontFamily === "mixed";
  const sizeMixed = display !== null && display.fontSizePt === "mixed";
  const colourMixed = display !== null && display.color === "mixed";
  // Tracking and case (#482) read the same resolved cascade, so a value inherited from a named
  // style shows here too and a mixed range reads `Mixed` rather than the first run's value.
  const tracking: Mixed<number> = display === null ? 0 : display.letterSpacingPt;
  const trackingMixed = tracking === "mixed";
  const textTransform: Mixed<string> = display === null ? "none" : display.textTransform;
  const caseMixed = textTransform === "mixed";

  // The six extras (#608) live in one place and are mounted once: inline when the window is wide
  // enough to hold them, otherwise inside the bar's `More` panel. Keeping them as fragments — not a
  // second copy of the markup — is what stops duplicate `data-testid`s at narrow widths.
  const inlineExtras = useMediaQuery(`(min-width: ${INLINE_TEXT_CONTROLS_MIN_WIDTH}px)`);

  const trackingFields = (
    <>
      <label className="flex items-center gap-1">
        <span className={FIELD_LABEL}>{QUICK_TEXT_NUMERIC_FIELDS.letterSpacingPt.label}</span>
        <input
          data-testid={QUICK_TEXT_NUMERIC_FIELDS.letterSpacingPt.testId}
          aria-label={QUICK_TEXT_NUMERIC_FIELDS.letterSpacingPt.ariaLabel}
          type="number"
          min={LETTER_SPACING_MIN_PT}
          max={LETTER_SPACING_MAX_PT}
          step={0.1}
          data-mixed={trackingMixed ? "true" : undefined}
          placeholder={trackingMixed ? "Mixed" : undefined}
          title={
            trackingMixed
              ? "Letter spacing (mixed) — points"
              : "Letter spacing in points: extra space between glyphs, negative tightens"
          }
          value={trackingMixed ? "" : String(tracking)}
          onChange={(event) => {
            const parsed = parseNumber(event.target.value);
            if (parsed === null) return;
            const next = normalizeLetterSpacingPt(parsed);
            if (!trackingMixed && tracking === next) return;
            applyRun({ letterSpacingPt: next });
          }}
          className={NUMBER_INPUT}
        />
      </label>

      {/* Compact case select (#482): the four schema cases, mixed-safe, one `UpdateText` a pick. */}
      <label className="flex items-center gap-1">
        <span className="sr-only">Text case</span>
        <select
          data-testid="quick-format-case"
          aria-label="Text case"
          data-mixed={caseMixed ? "true" : undefined}
          title={caseMixed ? "Text case (mixed)" : "Text case"}
          value={caseMixed ? "" : textTransform}
          onChange={(event) => {
            const next = normalizeTextTransform(event.target.value);
            if (next === null) return;
            if (!caseMixed && textTransform === next) return;
            applyRun({ textTransform: next });
          }}
          className={`${INPUT} w-20`}
        >
          {caseMixed ? (
            <option value="" disabled>
              Mixed
            </option>
          ) : null}
          {TEXT_TRANSFORM_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </label>
    </>
  );

  const paragraphFields = (
    <>
      {/* Paragraph spacing and line height (#178): same scope, same one-command-per-field rule. */}
      {paragraphNumber(
        "lineHeight",
        paragraphDisplay?.lineHeight ?? 1.2,
        normalizeLineHeight,
        1,
        0.05,
      )}
      {paragraphNumber("spaceBeforePt", paragraphDisplay?.spaceBeforePt ?? 0, normalizeSpacing, 0)}
      {paragraphNumber("spaceAfterPt", paragraphDisplay?.spaceAfterPt ?? 0, normalizeSpacing, 0)}
      {paragraphNumber(
        "firstLineIndentPt",
        paragraphDisplay?.firstLineIndentPt ?? 0,
        normalizeIndent,
      )}
    </>
  );

  return (
    <div
      data-testid="quick-format-text"
      data-opub-keep-text-edit="true"
      className="flex min-w-0 items-center gap-3"
    >
      <FormatPainterButton />
      <label className="flex min-w-0 items-center gap-1">
        <span className="sr-only">Font family</span>
        <select
          data-testid="quick-format-font-family"
          aria-label="Font family"
          data-mixed={familyMixed ? "true" : undefined}
          value={familyMixed ? "" : familyValue}
          onChange={(event) => {
            if (event.target.value === "") return;
            applyRun({ fontFamily: event.target.value });
          }}
          className={`${INPUT} w-36 min-w-0 max-w-36`}
        >
          {familyMixed ? (
            <option value="" disabled>
              Mixed
            </option>
          ) : null}
          {!familyMixed && !families.includes(familyValue) ? (
            <option value={familyValue}>{familyValue}</option>
          ) : null}
          {families.map((family) => (
            <option key={family} value={family}>
              {family}
            </option>
          ))}
        </select>
      </label>

      <label className="flex items-center gap-1">
        <span className={FIELD_LABEL}>{QUICK_TEXT_NUMERIC_FIELDS.fontSizePt.label}</span>
        <input
          data-testid={QUICK_TEXT_NUMERIC_FIELDS.fontSizePt.testId}
          aria-label={QUICK_TEXT_NUMERIC_FIELDS.fontSizePt.ariaLabel}
          type="number"
          min={1}
          max={400}
          step={1}
          data-mixed={sizeMixed ? "true" : undefined}
          placeholder={sizeMixed ? "Mixed" : undefined}
          value={sizeMixed ? "" : Math.round(size)}
          onChange={(event) => {
            const parsed = parseNumber(event.target.value);
            if (parsed !== null) applyRun({ fontSizePt: normalizeFontSizePt(parsed) });
          }}
          className={NUMBER_INPUT}
        />
      </label>

      {inlineExtras ? trackingFields : null}

      <div data-testid="quick-format-character-toggles" className="flex items-center gap-1">
        {CHARACTER_TOGGLES.map((option) => {
          const active = activeKeys[option.key];
          const toggleIsMixed = mixedToggles[option.key];
          return (
            <button
              key={option.key}
              type="button"
              data-testid={`quick-format-${option.key}`}
              aria-label={option.ariaLabel}
              aria-pressed={toggleIsMixed ? "mixed" : active}
              data-mixed={toggleIsMixed ? "true" : undefined}
              title={toggleIsMixed ? `${option.ariaLabel} (mixed)` : option.ariaLabel}
              // The press must not move focus out of the inline editor's <textarea> (#190).
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => applyRun(togglePatch(option.key, toggleIsMixed ? false : active))}
              className={`rounded border px-1.5 py-0.5 ${option.shape} ${
                toggleIsMixed
                  ? "border-dashed border-indigo-300 bg-indigo-500/15 text-neutral-100"
                  : active
                    ? TOGGLE_ON
                    : "border-neutral-600 hover:bg-neutral-700"
              }`}
            >
              {option.label}
            </button>
          );
        })}
      </div>

      <label className="flex items-center gap-1">
        <span className="sr-only">Text colour</span>
        <input
          data-testid="quick-format-color"
          aria-label="Text colour"
          type="color"
          data-mixed={colourMixed ? "true" : undefined}
          title={colourMixed ? "Text colour (mixed)" : "Text colour"}
          value={colour}
          onChange={(event) => {
            const normalized = normalizeRunColour(event.target.value);
            if (normalized !== null) applyRun({ color: normalized });
          }}
          className="h-6 w-8 rounded border border-neutral-600 bg-neutral-900"
        />
        {/* The sampled #rrggbb lands in the same `UpdateText` the colour wheel issues. */}
        <EyeDropperButton
          label="text colour"
          testId="quick-format-color-pick"
          onPick={(hex) => applyRun({ color: hex })}
        />
      </label>

      {inlineExtras ? paragraphFields : null}

      <div
        data-testid="quick-format-align"
        role="group"
        aria-label="Alignment"
        className="flex items-center gap-1"
      >
        {PARAGRAPH_ALIGNMENTS.map((option) => {
          const pressed = alignMixed ? "mixed" : align === option.value;
          return (
            <button
              key={option.value}
              type="button"
              data-testid={`quick-format-align-${option.value}`}
              aria-label={`Align ${option.label}`}
              aria-pressed={pressed}
              data-mixed={alignMixed ? "true" : undefined}
              title={
                alignMixed
                  ? "Align paragraphs (mixed)"
                  : `Align paragraphs ${option.label.toLowerCase()}`
              }
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => applyParagraph({ align: option.value })}
              className={`rounded border px-1.5 py-0.5 ${
                alignMixed
                  ? "border-dashed border-indigo-300 bg-indigo-500/15 text-neutral-100"
                  : pressed
                    ? TOGGLE_ON
                    : "border-neutral-600 hover:bg-neutral-700"
              }`}
            >
              {option.label.slice(0, 1)}
            </button>
          );
        })}
      </div>

      <div
        data-testid="quick-format-list"
        role="group"
        aria-label="List style"
        className="flex items-center gap-1"
      >
        {(["bullet", "numbered"] as const).map((kind) => {
          const pressed = listMixed ? "mixed" : listType === kind;
          return (
            <button
              key={kind}
              type="button"
              data-testid={`quick-format-list-${kind}`}
              // The visible glyph is part of the accessible name (label-content-name-mismatch, #729):
              // the button paints "•" / "1." and the name has to contain what it paints.
              aria-label={kind === "bullet" ? "Bulleted list •" : "Numbered list 1."}
              aria-pressed={pressed}
              data-mixed={listMixed ? "true" : undefined}
              title={
                listMixed
                  ? `${kind === "bullet" ? "Bulleted" : "Numbered"} list (mixed)`
                  : kind === "bullet"
                    ? "Bulleted list"
                    : "Numbered list"
              }
              onMouseDown={(event) => event.preventDefault()}
              // A mixed list is not toggled off from a partial state; the click sets the kind.
              onClick={() =>
                applyParagraph(listTogglePatch(isMixed(listType) ? "none" : listType, kind))
              }
              className={`rounded border px-1.5 py-0.5 ${
                listMixed
                  ? "border-dashed border-indigo-300 bg-indigo-500/15 text-neutral-100"
                  : pressed
                    ? TOGGLE_ON
                    : "border-neutral-600 hover:bg-neutral-700"
              }`}
            >
              {kind === "bullet" ? "•" : "1."}
            </button>
          );
        })}
      </div>

      {/* #608: the extras are one press away instead of clipped off the right edge. */}
      {inlineExtras ? null : (
        <QuickMoreControls>
          {trackingFields}
          {paragraphFields}
        </QuickMoreControls>
      )}
    </div>
  );
}

/** Fill, stroke, opacity and corner radius for one shape or image frame, plus the photo actions. */
function ObjectQuickControls({
  object,
  pageId,
  page,
  selectedObjectIds,
}: {
  object: ShapeObject | ImageFrameObject;
  pageId: string;
  page: Parameters<typeof quickPillFrame>[0];
  selectedObjectIds: readonly string[];
}) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [replacing, setReplacing] = useState(false);
  const cropObjectId = useDocumentStore((state) => state.cropObjectId);

  // `quickPillFrame` is the pill's own eligibility rule: one visible, unlocked image. A locked
  // image keeps the style controls but is never offered Replace/Crop it could not run.
  const imageFrame = quickPillFrame(page, selectedObjectIds);
  const cropping = cropObjectId === object.id;

  const apply = (style: Record<string, unknown>) => {
    useDocumentStore.getState().executeCommand({
      type: "SetObjectStyle",
      pageId,
      objectId: object.id,
      style,
    });
  };

  const replaceImage = async (file: File) => {
    setReplacing(true);
    try {
      const { asset, bytes } = await readImageAsset(file);
      // Bytes land in the side-car before the command declares the asset (the ImageQuickPill and
      // context-menu order), so a refused command never leaves a declaration without bytes.
      useAssetStore.getState().setAsset(asset.id, bytes);
      useDocumentStore.getState().executeCommand({
        type: "ReplaceImageAsset",
        pageId,
        objectId: object.id,
        asset,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      useIoStore.getState().showError({
        title: "This image couldn’t be used",
        message: `Open Publisher couldn’t use “${file.name}” as an image. ${detail}`,
        details: `File: ${file.name}\nDetails: ${detail}`,
      });
    } finally {
      setReplacing(false);
      if (fileInputRef.current !== null) fileInputRef.current.value = "";
    }
  };

  return (
    <div data-testid="quick-format-object" className="flex items-center gap-3">
      <span className="text-neutral-400">{object.type === "image" ? "Image" : "Shape"}</span>
      <FormatPainterButton />

      {object.type === "shape" && supportsFill(object) && (
        <label className="flex items-center gap-1">
          <span className="text-neutral-400">Fill</span>
          <input
            data-testid="quick-format-fill"
            aria-label="Fill colour"
            type="color"
            value={object.fillColor?.slice(0, 7) ?? "#ffffff"}
            onChange={(event) => apply({ fillColor: event.target.value })}
            className="h-6 w-8 rounded border border-neutral-600 bg-neutral-900"
          />
          {/* Sampled colour is applied through the same `SetObjectStyle` as the wheel. */}
          <EyeDropperButton
            label="fill colour"
            testId="quick-format-fill-pick"
            onPick={(hex) => apply({ fillColor: hex })}
          />
        </label>
      )}

      <label className="flex items-center gap-1">
        <span className="text-neutral-400">Stroke</span>
        <input
          data-testid="quick-format-stroke"
          aria-label="Stroke colour"
          type="color"
          value={object.strokeColor?.slice(0, 7) ?? "#000000"}
          onChange={(event) => apply(strokeColourPatch(object, event.target.value))}
          className="h-6 w-8 rounded border border-neutral-600 bg-neutral-900"
        />
        <EyeDropperButton
          label="stroke colour"
          testId="quick-format-stroke-pick"
          onPick={(hex) => apply(strokeColourPatch(object, hex))}
        />
        <input
          data-testid="quick-format-stroke-width"
          aria-label="Stroke width in points"
          type="number"
          min={0}
          step={0.5}
          value={object.strokeWidthPt}
          onChange={(event) => {
            const parsed = parseNumber(event.target.value);
            if (parsed !== null) apply({ strokeWidthPt: normalizeStrokeWidth(parsed) });
          }}
          className={NUMBER_INPUT}
        />
      </label>

      <label className="flex items-center gap-1">
        <span className="text-neutral-400">Opacity</span>
        <input
          data-testid="quick-format-opacity"
          aria-label="Opacity percentage"
          type="range"
          min={0}
          max={100}
          step={1}
          value={opacityPercent(object)}
          onChange={(event) => apply(opacityPatch(Number(event.target.value)))}
          className="w-20"
        />
        <span
          data-testid="quick-format-opacity-value"
          className="w-8 tabular-nums text-neutral-400"
        >
          {opacityPercent(object)}%
        </span>
      </label>

      {supportsCornerRadius(object) && (
        <label className="flex items-center gap-1">
          <span className="text-neutral-400">Radius</span>
          <input
            data-testid="quick-format-corner-radius"
            aria-label="Corner radius in points"
            type="number"
            min={0}
            step={1}
            value={object.cornerRadiusPt ?? 0}
            onChange={(event) => {
              const parsed = parseNumber(event.target.value);
              if (parsed !== null) apply({ cornerRadiusPt: normalizeStrokeWidth(parsed) });
            }}
            className={NUMBER_INPUT}
          />
        </label>
      )}

      {imageFrame !== null && (
        <>
          <button
            type="button"
            data-testid="quick-format-replace"
            disabled={replacing}
            title="Replace this photo"
            onClick={() => fileInputRef.current?.click()}
            className={BUTTON}
          >
            {replacing ? "Replacing…" : "Replace"}
          </button>
          <button
            type="button"
            data-testid="quick-format-crop"
            aria-pressed={cropping}
            title={cropping ? "Finish cropping this photo" : "Crop or pan this photo"}
            onClick={() => useDocumentStore.getState().setCropObject(cropping ? null : object.id)}
            className={`rounded border px-1.5 py-0.5 ${
              cropping ? TOGGLE_ON : "border-neutral-600 hover:bg-neutral-700"
            }`}
          >
            {cropping ? "Done" : "Crop"}
          </button>
          <input
            ref={fileInputRef}
            data-testid="quick-format-replace-input"
            type="file"
            accept="image/png,image/jpeg,image/webp,image/svg+xml"
            className="hidden"
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file !== undefined) void replaceImage(file);
            }}
          />
        </>
      )}
    </div>
  );
}

/** `+Row`, `+Col`, `Merge`, `Border` and `Header fill` for one selected table (#581). */
function TableQuickControls({ table, pageId }: { table: TableObject; pageId: string }) {
  const executeCommand = useDocumentStore((state) => state.executeCommand);
  const target = { pageId, table };
  const locked = table.locked;
  const atRowMax = table.rows >= MAX_TABLE_DIMENSION;
  const atColumnMax = table.cols >= MAX_TABLE_DIMENSION;
  // The merge payload is also the eligibility check: `null` is what "not legal here" looks like,
  // so the button is disabled on the same rule the command would refuse.
  const mergeCommand = mergeHeaderRowCommand(target);
  const canMerge = mergeCommand !== null && !locked;

  return (
    <div data-testid="quick-format-table" className="flex items-center gap-3">
      <span className="text-neutral-400">
        Table {table.rows} × {table.cols}
      </span>

      <button
        type="button"
        data-testid="quick-format-table-add-row"
        aria-label="Add a table row"
        title="Add a row at the bottom of the table"
        disabled={locked || atRowMax}
        onClick={() => executeCommand(addTableRowCommand(target))}
        className={BUTTON}
      >
        +Row
      </button>
      <button
        type="button"
        data-testid="quick-format-table-add-col"
        aria-label="Add a table column"
        title="Add a column at the right edge of the table"
        disabled={locked || atColumnMax}
        onClick={() => executeCommand(addTableColumnCommand(target))}
        className={BUTTON}
      >
        +Col
      </button>
      <button
        type="button"
        data-testid="quick-format-table-merge"
        aria-label="Merge the header row into one cell"
        title={
          headerRowMergeable(table)
            ? "Merge the header row into one cell across every column"
            : "The header row cannot be merged (one column, or already merged)"
        }
        disabled={!canMerge}
        onClick={() => {
          if (mergeCommand !== null) executeCommand(mergeCommand);
        }}
        className={BUTTON}
      >
        Merge
      </button>

      {/* Border: the grid-rule colour and width, one `SetTableAppearance` each — the same fields
          the Table Inspector's Appearance section writes. */}
      <label className="flex items-center gap-1">
        <span className={FIELD_LABEL}>Border</span>
        <input
          data-testid="quick-format-table-border-color"
          aria-label="Table border colour"
          type="color"
          disabled={locked}
          value={table.borderColor.slice(0, 7)}
          onChange={(event) =>
            executeCommand(setTableBorderCommand(target, { borderColor: event.target.value }))
          }
          className="h-6 w-8 rounded border border-neutral-600 bg-neutral-900 disabled:opacity-50"
        />
        <input
          data-testid="quick-format-table-border-width"
          aria-label="Table border width in points"
          type="number"
          min={0}
          step={0.5}
          disabled={locked}
          value={table.borderWidthPt}
          onChange={(event) => {
            const parsed = parseNumber(event.target.value);
            if (parsed !== null)
              executeCommand(setTableBorderCommand(target, { borderWidthPt: Math.max(0, parsed) }));
          }}
          className={`${NUMBER_INPUT} disabled:opacity-50`}
        />
      </label>

      {/* Header fill: row 0's band; `None` clears it (`headerRowFill: null`) rather than painting
          white, which is the schema's distinction between "no fill" and "white fill". */}
      <label className="flex items-center gap-1">
        <span className={FIELD_LABEL}>Header fill</span>
        <input
          data-testid="quick-format-table-header-fill"
          aria-label="Header row fill colour"
          type="color"
          disabled={locked}
          value={(table.headerRowFill ?? "#ffffff").slice(0, 7)}
          onChange={(event) =>
            executeCommand(setTableHeaderFillCommand(target, event.target.value))
          }
          className="h-6 w-8 rounded border border-neutral-600 bg-neutral-900 disabled:opacity-50"
        />
        <button
          type="button"
          data-testid="quick-format-table-header-fill-none"
          aria-label="No header row fill"
          aria-pressed={table.headerRowFill === null || table.headerRowFill === undefined}
          disabled={locked || table.headerRowFill === null || table.headerRowFill === undefined}
          onClick={() => executeCommand(setTableHeaderFillCommand(target, null))}
          className={BUTTON}
        >
          None
        </button>
      </label>
    </div>
  );
}

/** The bar itself: one mode, chosen from the store's selection. */
export function QuickFormatBar() {
  const document = useDocumentStore((state) => state.document);
  const activePageIndex = useDocumentStore((state) => state.activePageIndex);
  const selectedObjectIds = useDocumentStore((state) => state.selectedObjectIds);
  const textEdit = useDocumentStore((state) => frameTextEditSession(state.textEdit));
  const textSelection16 = useDocumentStore((state) => state.textSelection16);
  const [pageSetupOpen, setPageSetupOpen] = useState(false);
  // The three page-design dialogs (#589). Only the open flag lives here; the forms, the previews
  // and the commands are the ones the menus already mount.
  const [colorThemeOpen, setColorThemeOpen] = useState(false);
  const [pageBorderOpen, setPageBorderOpen] = useState(false);
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const executeCommand = useDocumentStore((state) => state.executeCommand);
  const brandColors = useBrandKitStore((kit) => kit.colors);

  const page = document.pages[activePageIndex];
  // The open inline edit session travels with the selection (#581): editing a frame clears the
  // selection, so without it the bar would fall back to the page-size chip the moment a
  // double-click puts a caret in a text frame.
  const mode = quickFormatMode(page, selectedObjectIds, textEdit);

  return (
    <div
      data-testid="quick-format-bar"
      data-mode={mode.kind}
      role="toolbar"
      aria-label="Quick format"
      className={BAR}
    >
      {mode.kind === "document" && (
        <div
          data-testid="quick-format-document"
          role="group"
          aria-label="Page design"
          className="flex items-center gap-2"
        >
          <PageSizeControl
            chip={pageSizeChip(document.pageSetup)}
            onOpen={() => setPageSetupOpen(true)}
          />
          <QuickActionButton
            testId="quick-format-color-theme"
            label="Color theme…"
            title="Recolour the document from one palette to another"
            expanded={colorThemeOpen}
            onClick={() => setColorThemeOpen(true)}
          />
          <QuickActionButton
            testId="quick-format-page-border"
            label="Page border…"
            title="Insert a decorative border behind the page's content"
            expanded={pageBorderOpen}
            onClick={() => setPageBorderOpen(true)}
          />
          <QuickActionButton
            testId="quick-format-templates"
            label="Templates…"
            title="Start a new document from a template"
            expanded={templatesOpen}
            onClick={() => setTemplatesOpen(true)}
          />
        </div>
      )}

      {mode.kind === "text" && (
        <TextQuickControls
          document={document}
          frames={mode.frames}
          textEdit={textEdit}
          textSelection16={textSelection16}
        />
      )}

      {mode.kind === "object" && page !== undefined && (
        <ObjectQuickControls
          object={mode.object}
          pageId={page.id}
          page={page}
          selectedObjectIds={selectedObjectIds}
        />
      )}

      {mode.kind === "table" && page !== undefined && (
        <TableQuickControls table={mode.table} pageId={page.id} />
      )}

      {/* Same dialogs the File, Insert and Styles menus open (#193, #589); none of them owns
          document state of its own, and none of them is re-implemented here. */}
      <PageSetupDialog open={pageSetupOpen} onClose={() => setPageSetupOpen(false)} />
      <PageBorderDialog open={pageBorderOpen} onClose={() => setPageBorderOpen(false)} />
      <TemplatePickerDialog open={templatesOpen} onClose={() => setTemplatesOpen(false)} />
      <ColorThemeDialog
        open={colorThemeOpen}
        onClose={() => setColorThemeOpen(false)}
        document={document}
        executeCommand={executeCommand}
        brandColors={brandColors}
      />
    </div>
  );
}
