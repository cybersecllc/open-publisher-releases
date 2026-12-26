/**
 * The contextual quick-format bar (#271): a slim 36 px strip directly below the top toolbar whose
 * controls follow the selection.
 *
 * Nothing selected — a page-size chip reading the document's preset, which opens the existing
 * `PageSetupDialog`. Text frames selected — font, size, the four character toggles, colour,
 * alignment and list toggles, every click one typed `UpdateText` built by the same helpers the
 * Inspector's character and paragraph panels use. A single shape or image frame — fill, stroke,
 * opacity and corner radius through `SetObjectStyle`, plus Replace/Crop for an image through the
 * same `ReplaceImageAsset` / crop-mode paths `ImageQuickPill` uses.
 *
 * The bar is chrome only: it owns no document state, never measures text, and reads the document
 * from the one `useDocumentStore`. Every decision about *which* controls apply lives in the pure
 * `selection/quickFormat.ts`.
 */
import type { ImageFrameObject, ShapeObject, TextFrameObject } from "@opub/core";
import { BUNDLED_FAMILIES } from "@opub/templates";
import { useMemo, useRef, useState } from "react";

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
  listTogglePatch,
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
  strokeColourPatch,
  supportsCornerRadius,
  supportsFill,
  type QuickTextEditLike,
} from "../selection/quickFormat.js";
import { frameTextEditSession, useDocumentStore } from "../state/documentStore.js";
import {
  CHARACTER_TOGGLES,
  togglePatch,
  type CharacterToggleKey,
} from "./CharacterFormatSection.js";
import { characterFormatDisplay } from "./characterFormatDisplay.js";
import {
  PARAGRAPH_ALIGNMENTS,
  normalizeIndent,
  normalizeLineHeight,
  normalizeSpacing,
} from "./ParagraphFormatSection.js";
import { PageSetupDialog } from "./PageSetupDialog.js";

const BAR =
  "flex h-9 shrink-0 items-center gap-3 overflow-x-auto whitespace-nowrap border-b border-neutral-700 bg-neutral-800 px-3 text-xs text-neutral-200";

const BUTTON =
  "rounded border border-neutral-600 px-1.5 py-0.5 text-neutral-200 hover:bg-neutral-700 disabled:cursor-not-allowed disabled:opacity-50";

const TOGGLE_ON = "border-indigo-400 bg-indigo-500/25 text-neutral-100";

const INPUT = "rounded border border-neutral-600 bg-neutral-900 px-1 py-0.5 text-neutral-200";

const NUMBER_INPUT = `${INPUT} w-14 text-right tabular-nums`;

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

  /** A numeric paragraph control: one command, empty + `Mixed` when the scope disagrees. */
  const paragraphNumber = (
    testId: string,
    label: string,
    value: Mixed<number>,
    normalize: (parsed: number) => number,
    key: "lineHeight" | "spaceBeforePt" | "spaceAfterPt" | "firstLineIndentPt",
    min?: number,
    step = 1,
  ) => {
    const mixed = isMixed(value);
    return (
      <label className="flex items-center gap-1">
        <span className="sr-only">{label}</span>
        <input
          data-testid={testId}
          aria-label={label}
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

  return (
    <div
      data-testid="quick-format-text"
      data-opub-keep-text-edit="true"
      className="flex items-center gap-3"
    >
      <FormatPainterButton />
      <label className="flex items-center gap-1">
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
          className={`${INPUT} max-w-36`}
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
        <span className="sr-only">Font size in points</span>
        <input
          data-testid="quick-format-font-size"
          aria-label="Font size in points"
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

      <label className="flex items-center gap-1">
        <span className="sr-only">Letter spacing in points</span>
        <input
          data-testid="quick-format-tracking"
          aria-label="Letter spacing in points"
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

      {/* Paragraph spacing and line height (#178): same scope, same one-command-per-field rule. */}
      {paragraphNumber(
        "quick-format-line-height",
        "Line height",
        paragraphDisplay?.lineHeight ?? 1.2,
        normalizeLineHeight,
        "lineHeight",
        1,
        0.05,
      )}
      {paragraphNumber(
        "quick-format-space-before",
        "Space before paragraph in points",
        paragraphDisplay?.spaceBeforePt ?? 0,
        normalizeSpacing,
        "spaceBeforePt",
        0,
      )}
      {paragraphNumber(
        "quick-format-space-after",
        "Space after paragraph in points",
        paragraphDisplay?.spaceAfterPt ?? 0,
        normalizeSpacing,
        "spaceAfterPt",
        0,
      )}
      {paragraphNumber(
        "quick-format-first-line-indent",
        "First-line indent in points",
        paragraphDisplay?.firstLineIndentPt ?? 0,
        normalizeIndent,
        "firstLineIndentPt",
      )}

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
              aria-label={kind === "bullet" ? "Bulleted list" : "Numbered list"}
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

/** The bar itself: one mode, chosen from the store's selection. */
export function QuickFormatBar() {
  const document = useDocumentStore((state) => state.document);
  const activePageIndex = useDocumentStore((state) => state.activePageIndex);
  const selectedObjectIds = useDocumentStore((state) => state.selectedObjectIds);
  const textEdit = useDocumentStore((state) => frameTextEditSession(state.textEdit));
  const textSelection16 = useDocumentStore((state) => state.textSelection16);
  const [pageSetupOpen, setPageSetupOpen] = useState(false);

  const page = document.pages[activePageIndex];
  const mode = quickFormatMode(page, selectedObjectIds);

  return (
    <div
      data-testid="quick-format-bar"
      data-mode={mode.kind}
      role="toolbar"
      aria-label="Quick format"
      className={BAR}
    >
      {mode.kind === "document" && (
        <PageSizeControl
          chip={pageSizeChip(document.pageSetup)}
          onOpen={() => setPageSetupOpen(true)}
        />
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

      {/* Same dialog the File menu opens (#193); it owns no document state of its own. */}
      <PageSetupDialog open={pageSetupOpen} onClose={() => setPageSetupOpen(false)} />
    </div>
  );
}
