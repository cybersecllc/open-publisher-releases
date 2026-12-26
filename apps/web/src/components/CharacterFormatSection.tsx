/**
 * Character (run) formatting controls for a selected or edited text frame (issue #190).
 *
 * `@opub/core`'s `resolveRunStyle` already resolves every field this panel writes — family, size,
 * weight, italic, underline, strikethrough and colour — and `@opub/layout` measures and places the
 * glyphs from the resolved values. The panel therefore only exposes controls: it never measures,
 * wraps or repaints text, and it never invents a second document. Every edit is one typed
 * `UpdateText` command against the frame's story (a story is shared by every frame in its chain),
 * so the canvas, the inline editor and the PDF exporter all read the same runs and a single undo
 * step reverts one change.
 *
 * Scope mirrors #191's paragraph panel:
 *   - a selected frame formats every run of its story;
 *   - an open inline edit session formats the selected characters, or — for a collapsed caret,
 *     where there is no character range — the paragraph the caret sits in.
 *
 * The pure contract lives in `runFormatCommand` / `applyRunFormat` (`editing/textEdit.ts`), which is
 * where the unit tests assert the command payload, the split runs and the undo identity.
 */
import type { Document, Link, TextFrameObject } from "@opub/core";
import { resolveRunStyle, CHARACTER_STYLE_DEFAULTS } from "@opub/core";
import { BUNDLED_FAMILIES } from "@opub/templates";
import { useMemo, useState } from "react";

import {
  applyRunFormat,
  CHARACTER_SIZE_MAX_PT,
  CHARACTER_SIZE_MIN_PT,
  flushActiveTextEdit,
  focusActiveTextEdit,
  LETTER_SPACING_MAX_PT,
  LETTER_SPACING_MIN_PT,
  normalizeFontSizePt,
  normalizeLetterSpacingPt,
  normalizeRunColour,
  normalizeTextTransform,
  runFormatCommand,
  selectionBounds,
  TEXT_TRANSFORM_OPTIONS,
  type RunFormatPatch,
  type TextRange16,
} from "../editing/textEdit.js";
import { useFontRegistry } from "../hooks/useBundledFonts.js";
import { isLinkHref } from "../lib/links.js";
import { displayRun, type CharacterState } from "../selection/quickFormat.js";
import { useDocumentStore } from "../state/documentStore.js";
import {
  CHARACTER_DISPLAY_DEFAULTS,
  characterFormatDisplay,
  isMixed,
  shownValue,
} from "./characterFormatDisplay.js";

/** Re-exported so the Inspector and the quick-format bar (#271) share one display-run rule. */
export { displayRun };
export type { CharacterState };

/** The four toggles, in button order. `key` is also the test-id suffix. */
export const CHARACTER_TOGGLES = [
  { key: "bold", label: "B", ariaLabel: "Bold", shape: "font-bold" },
  { key: "italic", label: "I", ariaLabel: "Italic", shape: "italic" },
  { key: "underline", label: "U", ariaLabel: "Underline", shape: "underline" },
  { key: "strike", label: "S", ariaLabel: "Strikethrough", shape: "line-through" },
] as const;

export type CharacterToggleKey = (typeof CHARACTER_TOGGLES)[number]["key"];

/** The toggle's state as the resolved cascade reports it. */

/**
 * The patch that flips one toggle: `active` is the control's current state, so the result is its
 * negation (a pressed Bold goes back to 400, a pressed Italic stops being italic). Passing the
 * state rather than the intent keeps every toggle on the same call shape at the click site.
 */
export function togglePatch(key: CharacterToggleKey, active: boolean): RunFormatPatch {
  switch (key) {
    case "bold":
      return { fontWeight: active ? 400 : 700 };
    case "italic":
      return { italic: !active };
    case "underline":
      return { underline: !active };
    case "strike":
      return { strikethrough: !active };
  }
}

/**
 * Character section of the Inspector for one text frame.
 *
 * `document` is read for the named-style cascade, so the inputs show what the layout engine used
 * (`resolveRunStyle`) rather than a raw inline field. `range` is the open edit session's UTF-16
 * selection; `null` means "this frame is selected", which formats the whole story.
 */
export function CharacterFormatSection({
  frame,
  document,
  range = null,
  locked = false,
}: {
  frame: TextFrameObject;
  document: Document;
  range?: TextRange16 | null;
  /**
   * `true` when the frame is locked (or sits in a locked group): every control in the section
   * refuses its edit, the same rule `assertUnlocked` in `@opub/core` enforces for the object
   * commands and `textEditEntry` applies before it opens an inline session.
   */
  locked?: boolean;
}) {
  const executeCommand = useDocumentStore((state) => state.executeCommand);
  const fontState = useFontRegistry();
  // Typed but unapplied run-link URL (#487). Local UI state only; the document is the truth.
  const [linkDraft, setLinkDraft] = useState("");
  const story = document.stories[frame.storyId];

  const families = useMemo(() => {
    if (fontState.status !== "ready") return [...BUNDLED_FAMILIES];
    const seen: string[] = [];
    for (const face of fontState.registry.listFaces()) {
      if (!seen.includes(face.family)) seen.push(face.family);
    }
    return seen.length === 0 ? [...BUNDLED_FAMILIES] : seen;
  }, [fontState]);

  if (story === undefined) return null;

  const paragraphs = story.paragraphs;
  const target = displayRun(paragraphs, range);
  const style =
    target === null
      ? CHARACTER_STYLE_DEFAULTS
      : resolveRunStyle(document, target.paragraph, target.run);

  // Acceptance 2 (#178): a range that covers runs with different resolved values reports "mixed"
  // for that field, never the first run's value. `characterFormatDisplay` walks every targeted run
  // through the same `resolveRunStyle` cascade the layout engine used.
  const display = characterFormatDisplay(document, paragraphs, range);
  const fontFamily = shownValue(
    display?.fontFamily,
    display === null ? style.fontFamily : CHARACTER_DISPLAY_DEFAULTS.fontFamily,
  );
  const fontSizePt = shownValue(
    display?.fontSizePt,
    display === null ? style.fontSizePt : CHARACTER_DISPLAY_DEFAULTS.fontSizePt,
  );
  const color = shownValue(
    display?.color,
    display === null ? style.color : CHARACTER_DISPLAY_DEFAULTS.color,
  );
  const weight = shownValue(
    display?.fontWeight,
    display === null ? style.fontWeight : CHARACTER_DISPLAY_DEFAULTS.fontWeight,
  );
  const italic = shownValue(
    display?.italic,
    display === null ? style.italic : CHARACTER_DISPLAY_DEFAULTS.italic,
  );
  const underline = shownValue(
    display?.underline,
    display === null ? style.underline : CHARACTER_DISPLAY_DEFAULTS.underline,
  );
  const strikethrough = shownValue(
    display?.strikethrough,
    display === null ? style.strikethrough : CHARACTER_DISPLAY_DEFAULTS.strikethrough,
  );
  // Tracking and case (#482) read the *resolved* cascade, exactly like the fields above: a run that
  // inherits 2 pt of tracking from a named style shows 2 pt, not the blank inline field.
  const letterSpacingPt = shownValue(
    display?.letterSpacingPt,
    display === null ? style.letterSpacingPt : CHARACTER_DISPLAY_DEFAULTS.letterSpacingPt,
  );
  const textTransform = shownValue(
    display?.textTransform,
    display === null ? style.textTransform : CHARACTER_DISPLAY_DEFAULTS.textTransform,
  );

  const mixed = {
    fontFamily: isMixed(fontFamily),
    fontSizePt: isMixed(fontSizePt),
    letterSpacingPt: isMixed(letterSpacingPt),
    textTransform: isMixed(textTransform),
    color: isMixed(color),
  };
  const familyValue = fontFamily === "mixed" ? "" : fontFamily;
  const sizeValue = fontSizePt === "mixed" ? "" : String(Math.round(fontSizePt));
  const trackingValue = letterSpacingPt === "mixed" ? "" : String(letterSpacingPt);
  const caseValue = textTransform === "mixed" ? "" : textTransform;
  const colorValue = color === "mixed" ? CHARACTER_DISPLAY_DEFAULTS.color : color;
  const state: CharacterState = {
    bold: isMixed(weight) ? false : weight >= 700,
    italic: isMixed(italic) ? false : italic,
    underline: isMixed(underline) ? false : underline,
    strikethrough: isMixed(strikethrough) ? false : strikethrough,
  };
  const mixedToggles: Record<CharacterToggleKey, boolean> = {
    bold: isMixed(weight),
    italic: isMixed(italic),
    underline: isMixed(underline),
    strike: isMixed(strikethrough),
  };
  const anyMixed = Object.values(mixed).some(Boolean) || Object.values(mixedToggles).some(Boolean);
  const caretRange =
    range === null ? null : selectionBounds({ anchor: range.start16, focus: range.end16 });
  const scopeHint =
    range === null
      ? "Applies to every run in this frame."
      : caretRange !== null && caretRange.start === caretRange.end
        ? "Applies to the paragraph at the caret."
        : anyMixed
          ? "Selection spans mixed formatting."
          : "Applies to the selected characters.";

  /**
   * One control click = one `UpdateText`.
   *
   * Pending typing in an open session is committed first, so the command starts from the story the
   * user sees (`flushActiveTextEdit`), and focus plus the selection go straight back to the
   * `<textarea>` afterwards — a formatting click must not end the edit.
   *
   * A locked frame refuses the edit outright: `@opub/core`'s `assertUnlocked` is the object-command
   * rule, and a story write from a locked frame would bypass it. Nothing is dispatched, so the
   * document and the undo history stay untouched.
   */
  const apply = (patch: RunFormatPatch) => {
    if (locked) return;
    const editing = range !== null;
    if (editing) flushActiveTextEdit();
    const latest = useDocumentStore.getState().document.stories[frame.storyId];
    const command =
      latest === undefined
        ? null
        : runFormatCommand(frame.storyId, latest.paragraphs, patch, range);
    if (command !== null) executeCommand(command);
    if (editing && range !== null) focusActiveTextEdit(range.start16, range.end16);
  };

  /**
   * Run-level link (#487): one `SetRunLink` over the open selection.
   *
   * A collapsed caret has no characters to make clickable, so the control is disabled unless the
   * session reports a non-empty range. Pending typing is committed first and focus plus the
   * selection go back to the `<textarea>` afterwards, exactly like a formatting click. An empty
   * field clears the link from the range instead of being a no-op.
   */
  const linkRange = range !== null && range.end16 > range.start16 ? range : null;
  const linkHref = linkDraft.trim();
  const linkHrefValid = linkHref === "" || isLinkHref(linkHref);
  const applyLink = () => {
    if (locked || linkRange === null || !linkHrefValid) return;
    flushActiveTextEdit();
    const link: Link | null = linkHref === "" ? null : { kind: "url", href: linkHref };
    executeCommand({
      type: "SetRunLink",
      storyId: frame.storyId,
      start16: linkRange.start16,
      end16: linkRange.end16,
      link,
    });
    setLinkDraft("");
    focusActiveTextEdit(linkRange.start16, linkRange.end16);
  };

  const numberChange = (value: string) => {
    const parsed = Number(value);
    if (value.trim() === "" || !Number.isFinite(parsed)) return;
    apply({ fontSizePt: normalizeFontSizePt(parsed) });
  };

  /**
   * Tracking: clamp into the schema's band, then skip the command when the resolved value already
   * says exactly that (a no-op dispatch would still be an undo step in some paths).
   */
  const trackingChange = (value: string) => {
    if (locked) return;
    const parsed = Number(value);
    if (value.trim() === "" || !Number.isFinite(parsed)) return;
    const next = normalizeLetterSpacingPt(parsed);
    if (letterSpacingPt !== "mixed" && letterSpacingPt === next) return;
    apply({ letterSpacingPt: next });
  };

  const caseChange = (value: string) => {
    if (locked) return;
    const next = normalizeTextTransform(value);
    if (next === null) return;
    if (textTransform !== "mixed" && textTransform === next) return;
    apply({ textTransform: next });
  };

  const colourChange = (value: string) => {
    const colour = normalizeRunColour(value);
    if (colour === null) return;
    apply({ color: colour });
  };

  const toggle = (key: CharacterToggleKey, active: boolean) => {
    apply(togglePatch(key, active));
  };

  const activeKeys: Record<CharacterToggleKey, boolean> = {
    bold: state.bold,
    italic: state.italic,
    underline: state.underline,
    strike: state.strikethrough,
  };

  return (
    <fieldset
      data-testid="inspector-character"
      // A press here formats the open selection instead of clicking away from it (#190).
      data-opub-keep-text-edit="true"
      className="flex flex-col gap-1"
    >
      <legend className="text-neutral-400">Character</legend>

      <label className="flex items-center justify-between gap-2">
        <span className="text-neutral-400">Font</span>
        <select
          data-testid="character-font-family"
          aria-label="Font family"
          data-mixed={mixed.fontFamily ? "true" : undefined}
          value={familyValue}
          onChange={(event) => {
            if (event.target.value === "") return;
            apply({ fontFamily: event.target.value });
          }}
          className="max-w-40 rounded border border-neutral-600 bg-neutral-900 px-1 py-0.5 text-neutral-200"
        >
          {mixed.fontFamily ? (
            <option value="" disabled>
              Mixed
            </option>
          ) : null}
          {!mixed.fontFamily && !families.includes(familyValue) ? (
            <option value={familyValue}>{familyValue}</option>
          ) : null}
          {families.map((family) => (
            <option key={family} value={family}>
              {family}
            </option>
          ))}
        </select>
      </label>

      <label className="flex items-center justify-between gap-2">
        <span className="text-neutral-400">Size</span>
        <input
          data-testid="character-font-size"
          aria-label="Font size in points"
          type="number"
          min={CHARACTER_SIZE_MIN_PT}
          max={CHARACTER_SIZE_MAX_PT}
          step={1}
          data-mixed={mixed.fontSizePt ? "true" : undefined}
          placeholder={mixed.fontSizePt ? "Mixed" : undefined}
          value={sizeValue}
          onChange={(event) => numberChange(event.target.value)}
          className="w-16 rounded border border-neutral-600 bg-neutral-900 px-1 py-0.5 text-right text-neutral-200 tabular-nums"
        />
      </label>

      <label className="flex items-center justify-between gap-2">
        <span className="text-neutral-400">Tracking</span>
        <span className="flex items-center gap-1">
          <input
            data-testid="character-tracking"
            aria-label="Letter spacing in points"
            type="number"
            min={LETTER_SPACING_MIN_PT}
            max={LETTER_SPACING_MAX_PT}
            step={0.1}
            disabled={locked}
            data-mixed={mixed.letterSpacingPt ? "true" : undefined}
            placeholder={mixed.letterSpacingPt ? "Mixed" : undefined}
            title={
              mixed.letterSpacingPt
                ? "Letter spacing (mixed) — points"
                : "Letter spacing in points: extra space between glyphs, negative tightens"
            }
            value={trackingValue}
            onChange={(event) => trackingChange(event.target.value)}
            className="w-16 rounded border border-neutral-600 bg-neutral-900 px-1 py-0.5 text-right text-neutral-200 tabular-nums disabled:opacity-50"
          />
          <span className="text-[10px] text-neutral-400">pt</span>
        </span>
      </label>

      <label className="flex items-center justify-between gap-2">
        <span className="text-neutral-400">Case</span>
        <select
          data-testid="character-case"
          aria-label="Text case"
          disabled={locked}
          data-mixed={mixed.textTransform ? "true" : undefined}
          title={mixed.textTransform ? "Text case (mixed)" : "Text case"}
          value={caseValue}
          onChange={(event) => caseChange(event.target.value)}
          className="max-w-40 rounded border border-neutral-600 bg-neutral-900 px-1 py-0.5 text-neutral-200 disabled:opacity-50"
        >
          {mixed.textTransform ? (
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

      <div data-testid="character-toggles" className="grid grid-cols-4 gap-1">
        {CHARACTER_TOGGLES.map((option) => {
          const active = activeKeys[option.key];
          const toggleMixed = mixedToggles[option.key];
          return (
            <button
              key={option.key}
              type="button"
              data-testid={`character-${option.key}`}
              aria-label={option.ariaLabel}
              aria-pressed={toggleMixed ? "mixed" : active}
              data-mixed={toggleMixed ? "true" : undefined}
              title={toggleMixed ? `${option.ariaLabel} (mixed)` : option.ariaLabel}
              // The press must not move focus out of the inline editor's <textarea> (#190).
              onMouseDown={(event) => event.preventDefault()}
              // A mixed toggle clicks to the *on* state, so one click makes the whole range uniform
              // instead of flipping whichever run happened to be first.
              onClick={() => toggle(option.key, toggleMixed ? false : active)}
              className={`rounded border px-1 py-0.5 text-neutral-200 ${option.shape} ${
                toggleMixed
                  ? "border-dashed border-indigo-300 bg-indigo-500/15 text-neutral-100"
                  : active
                    ? "border-indigo-400 bg-indigo-500/25 text-neutral-100"
                    : "border-neutral-600 hover:bg-neutral-700"
              }`}
            >
              {option.label}
            </button>
          );
        })}
      </div>

      <label className="flex items-center justify-between gap-2">
        <span className="text-neutral-400">Colour</span>
        <input
          data-testid="character-color"
          aria-label="Text colour"
          type="color"
          data-mixed={mixed.color ? "true" : undefined}
          title={mixed.color ? "Text colour (mixed)" : "Text colour"}
          value={colorValue}
          onChange={(event) => colourChange(event.target.value)}
          className="h-6 w-16 rounded border border-neutral-600 bg-neutral-900"
        />
        {mixed.color ? (
          <span data-testid="character-color-mixed" className="text-[10px] text-neutral-400">
            Mixed
          </span>
        ) : null}
      </label>

      <div data-testid="character-run-link" className="flex flex-col gap-1">
        <label className="flex items-center justify-between gap-2">
          <span className="text-neutral-400">Link</span>
          <input
            data-testid="run-link-url"
            aria-label="Link URL for the selected text"
            type="text"
            inputMode="url"
            placeholder="https://example.com"
            disabled={locked || linkRange === null}
            value={linkDraft}
            onChange={(event) => setLinkDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") applyLink();
            }}
            className="max-w-40 rounded border border-neutral-600 bg-neutral-900 px-1 py-0.5 text-neutral-200 disabled:opacity-50"
          />
        </label>
        <button
          type="button"
          data-testid="run-link-apply"
          disabled={locked || linkRange === null || !linkHrefValid}
          title={
            linkRange === null
              ? "Select some text to link"
              : !linkHrefValid
                ? "A link URL must start with https:, http: or mailto:"
                : linkDraft === ""
                  ? "Clear the link from the selection"
                  : "Link the selected text"
          }
          onClick={applyLink}
          className="rounded border border-neutral-600 px-1 py-0.5 text-neutral-200 hover:bg-neutral-700 disabled:opacity-50"
        >
          Apply link
        </button>
      </div>

      <p data-testid="character-scope" className="text-[10px] text-neutral-400">
        {scopeHint}
      </p>
    </fieldset>
  );
}

/** Re-exported so callers that build a patch without the component share the same implementation. */
export { applyRunFormat };
