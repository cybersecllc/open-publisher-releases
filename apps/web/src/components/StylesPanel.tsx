import { useEffect, useRef, useState, type KeyboardEvent } from "react";

import type { Command, Document, NamedStyleKind } from "@opub/core";

import { frameTextEditSession, useDocumentStore } from "../state/documentStore.js";
import { useBrandKitStore } from "../state/brandKit.js";
import { TEXT_TRANSFORM_OPTIONS } from "../editing/textEdit.js";
import { ColorThemeLauncher } from "./ColorThemeLauncher.js";
import {
  appliedStyleId,
  applyStyleCommands,
  characterStyleLinkCommand,
  createStyleCommand,
  deleteStyleCommand,
  namedStyles,
  pickerSelection,
  renameStyleCommand,
  scopeSummary,
  selectionScopes,
  selectionStyleValues,
  STYLE_ALIGNMENTS,
  STYLE_FONT_FAMILIES,
  STYLE_FONT_SIZE_MAX,
  STYLE_FONT_SIZE_MIN,
  STYLE_KIND_LABELS,
  STYLE_LINE_HEIGHT_MAX,
  STYLE_LINE_HEIGHT_MIN,
  STYLE_LETTER_SPACING_MAX,
  STYLE_LETTER_SPACING_MIN,
  styleEditorIssue,
  styleEditorValues,
  styleFieldCommand,
  styleIdFor,
  stylePreview,
  updateStyleCommand,
  type NamedStyleInfo,
  type StyleCharacterValues,
  type StyleEditorValues,
  type StyleSelection,
} from "../styles/stylePanel.js";

const CONTROL_BUTTON =
  "rounded border border-neutral-600 px-1.5 py-0.5 text-[11px] text-neutral-300 hover:bg-neutral-700 disabled:cursor-not-allowed disabled:text-neutral-400 disabled:hover:bg-transparent";

const TEXT_INPUT =
  "min-w-0 rounded border border-neutral-600 bg-neutral-900 px-1 py-0.5 text-[11px] text-neutral-200";

const NUMBER_INPUT = `${TEXT_INPUT} w-full`;

const KINDS: readonly NamedStyleKind[] = ["paragraph", "character"];

/** The fields the drawer types into a text box; selects and toggles commit like any other edit. */
type DraftField =
  "fontSizePt" | "letterSpacingPt" | "lineHeight" | "spaceBeforePt" | "spaceAfterPt" | "color";

/** `data-testid` suffix per drafted field, so the DOM names stay kebab-case and stable. */
const FIELD_TEST_IDS: Record<DraftField, string> = {
  fontSizePt: "font-size",
  letterSpacingPt: "tracking",
  lineHeight: "line-height",
  spaceBeforePt: "space-before",
  spaceAfterPt: "space-after",
  color: "color",
};

/** WCAG 2.1 relative luminance of an opaque `#rrggbb` colour. */
function relativeLuminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((offset) => {
    const channel = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG 2.1 contrast ratio between two opaque `#rrggbb` colours (1 … 21). */
export function contrastRatio(a: string, b: string): number {
  const [light, dark] = [relativeLuminance(a), relativeLuminance(b)].sort(
    (left, right) => right - left,
  ) as [number, number];
  return (light + 0.05) / (dark + 0.05);
}

/**
 * The swatch every style preview is painted on: a fixed neutral paper, opaque, so a preview is
 * measured against one known surface instead of the panel chrome (which flips between Dark and
 * Light themes). The label ink is derived from it, never taken from the document (#462).
 */
export const PREVIEW_SWATCH_BG = "#e5e5e5";

/** The swatch's hairline border, visible on the dark panel and on the light one. */
export const PREVIEW_SWATCH_BORDER = "#737373";

/** Black or white: whichever reads on `background` with the higher WCAG ratio (always >= 4.5). */
export function contrastTextOn(background: string): "#111111" | "#ffffff" {
  return contrastRatio(background, "#111111") >= contrastRatio(background, "#ffffff")
    ? "#111111"
    : "#ffffff";
}

/**
 * One option rendered in the style's real family, weight and slant — on the neutral preview
 * swatch, with a contrast-derived label ink.
 *
 * The document's raw ink used to be painted straight onto the chrome button, so a white `Headline`
 * on the light theme and a black `Body` on the dark one both landed at ~1.09:1 (#462). The ink is
 * now shown as a swatch dot (`swatchCss`) and the label keeps its own readable colour.
 */
function previewCss(preview: StyleCharacterValues | null) {
  if (preview === null) return undefined;
  return {
    fontFamily: preview.fontFamily,
    fontWeight: preview.fontWeight,
    fontStyle: preview.italic ? "italic" : "normal",
    textDecoration: preview.underline ? "underline" : "none",
    backgroundColor: PREVIEW_SWATCH_BG,
    color: contrastTextOn(PREVIEW_SWATCH_BG),
    borderColor: PREVIEW_SWATCH_BORDER,
  };
}

/** The style's own ink as a bordered dot — colour fidelity without painting the chrome with it. */
function swatchCss(preview: StyleCharacterValues | null) {
  if (preview === null) return undefined;
  return {
    backgroundColor: preview.color,
    borderColor: PREVIEW_SWATCH_BORDER,
  };
}

/** `Body — 11 pt`: the name at its resolved size, because the size is what the user is editing. */
function optionLabel(style: NamedStyleInfo, preview: StyleCharacterValues | null): string {
  return preview === null ? style.name : `${style.name} — ${preview.fontSizePt} pt`;
}

/**
 * The open/closed option list for one kind.
 *
 * This is a real listbox rather than a native `<select>`: a native select renders its `<option>`
 * popup in the platform's own font and colour on Chromium, so `style` on an option is ignored in
 * the list the user actually opens — the "WYSIWYG" preview would exist only in the closed control.
 * Buttons painted by this stylesheet do render each option in its resolved family, weight, slant,
 * underline and colour, which is the preview the issue asks for.
 *
 * The menu stays mounted with `hidden`, never a conditional render, so a closed picker costs one
 * row (the collapsed panel's <= 80px budget) and static markup tests can still read every option.
 */
function StylePicker({
  document,
  kind,
  styles,
  selectedId,
  appliedId,
  testIdPrefix,
  emptyLabel,
  title,
  onPick,
}: {
  readonly document: Document;
  readonly kind: NamedStyleKind;
  readonly styles: readonly NamedStyleInfo[];
  readonly selectedId: string;
  readonly appliedId: string | null;
  readonly testIdPrefix: string;
  readonly emptyLabel: string;
  readonly title: string;
  readonly onPick: (styleId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const selected = styles.find((style) => style.id === selectedId) ?? styles[0];
  const selectedPreview = selected === undefined ? null : stylePreview(document, kind, selected.id);

  // Keyboard users get the first option as soon as the list opens, so ArrowDown then Enter works.
  useEffect(() => {
    if (!open || !keyboardOpen) return;
    setKeyboardOpen(false);
    menuRef.current?.querySelector<HTMLButtonElement>('[role="option"]')?.focus();
  }, [open, keyboardOpen]);

  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) triggerRef.current?.focus();
  };

  const moveFocus = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      close(true);
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const options = [
      ...(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]') ?? []),
    ];
    if (options.length === 0) return;
    const index = options.indexOf(window.document.activeElement as HTMLButtonElement);
    const next = event.key === "ArrowDown" ? index + 1 : index - 1;
    options[(next + options.length) % options.length]?.focus();
  };

  return (
    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
      <button
        type="button"
        ref={triggerRef}
        data-testid={`${testIdPrefix}-trigger`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`${STYLE_KIND_LABELS[kind]} style`}
        title={title}
        disabled={styles.length === 0}
        onClick={() => setOpen(!open)}
        onKeyDown={(event) => {
          if (event.key !== "ArrowDown") return;
          event.preventDefault();
          if (!open) {
            setOpen(true);
            setKeyboardOpen(true);
          }
        }}
        className={`${TEXT_INPUT} flex w-full items-center gap-1 text-left disabled:text-neutral-400`}
      >
        <span
          className="shrink-0 rounded-full border"
          style={{ ...swatchCss(selectedPreview), width: 8, height: 8 }}
          aria-hidden="true"
          data-testid="style-picker-swatch"
        />
        <span
          className="min-w-0 flex-1 truncate rounded-sm border px-1"
          style={previewCss(selectedPreview)}
          data-testid="style-picker-preview"
        >
          {selected === undefined ? emptyLabel : optionLabel(selected, selectedPreview)}
        </span>
        <span aria-hidden="true" className="shrink-0 text-[10px] text-neutral-400">
          {open ? "▴" : "▾"}
        </span>
      </button>

      <div
        ref={menuRef}
        role="listbox"
        data-testid={`${testIdPrefix}-menu`}
        aria-label={`${STYLE_KIND_LABELS[kind]} styles`}
        hidden={!open}
        onKeyDown={moveFocus}
        className="max-h-48 overflow-y-auto rounded border border-neutral-600 bg-neutral-900"
      >
        {styles.map((style) => {
          const preview = stylePreview(document, kind, style.id);
          const isSelected = style.id === selected?.id;
          return (
            <button
              key={style.id}
              type="button"
              role="option"
              aria-selected={isSelected}
              data-testid={`${testIdPrefix}-option`}
              data-style-id={style.id}
              onClick={() => {
                close(false);
                onPick(style.id);
              }}
              className={`flex w-full items-center gap-1 px-1 py-0.5 text-left text-[11px] hover:bg-neutral-700 ${
                isSelected ? "bg-neutral-700/60" : ""
              }`}
            >
              <span
                className="shrink-0 rounded-full border"
                style={{ ...swatchCss(preview), width: 8, height: 8 }}
                aria-hidden="true"
              />
              <span
                className="min-w-0 flex-1 truncate rounded-sm border px-1"
                style={previewCss(preview)}
              >
                {style.name}
              </span>
              {preview !== null && (
                <span className="shrink-0 text-[10px] opacity-70">{preview.fontSizePt} pt</span>
              )}
              {appliedId === style.id && (
                <span className="shrink-0 text-[10px] text-emerald-300" aria-label="applied">
                  ✓
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/**
 * Named-styles inspector — compact WYSIWYG picker and style editor (issues #51, #192).
 *
 * The collapsed panel is deliberately one row: a listbox trigger that shows the current style in
 * its real family, weight and colour, and an "Edit style…" drawer beside it. One row regardless of
 * how many styles a document carries is what keeps the collapsed panel under 80px on templates
 * with 10+ named styles (#192) — the previous 10 multi-line cards cost >800px. Character styles sit
 * behind a secondary "Character styles ▸" disclosure so the duplicated Paragraph/Character names
 * ("Cover Subtitle" shown twice) cannot confuse a first-time user.
 *
 * Picking an option applies that style to the selection (the WYSIWYG gesture the issue asks for);
 * with no text selected it only chooses the style the drawer opens. Every shot — apply, rename,
 * edit, update-from-selection, link, delete — is dispatched as the matching `@opub/core` command
 * through the store, so it is undoable and the canvas re-renders from the document.
 *
 * The drawer commits **one `UpdateNamedStyle` per edit**: a family pick, a size typed and
 * Enter/blurred, a bold toggle, an alignment change, a rename or a character-style link each land
 * as exactly one command. That is what gives undo its identity — Ctrl+Z after a size change puts
 * that size back and touches nothing else.
 *
 * Previews and the editor's seed values come from `stylePanel.ts`, which reads the named-style
 * cascade through `resolveRunStyle`/`resolveParagraphStyle` rather than re-deriving which property
 * wins. Apply targets follow the selection model (`selectionScopes`): the caret's paragraph while
 * text is being edited, otherwise every paragraph of the selected frames' stories. Delete stays
 * disabled while the style is referenced, because `DeleteStyle` refuses a style in use.
 */
export function StylesPanel() {
  const state = useDocumentStore();
  const brandColors = useBrandKitStore((kit) => kit.colors);
  return (
    <StylesPanelView
      document={state.document}
      selectedObjectIds={state.selectedObjectIds}
      activePageIndex={state.activePageIndex}
      masterEditId={state.masterEditId}
      textEdit={frameTextEditSession(state.textEdit)}
      executeCommand={state.executeCommand}
      brandColors={brandColors}
    />
  );
}

/** Everything the panel renders and dispatches, without the store — so markup is testable. */
export interface StylesPanelViewProps {
  readonly document: Document;
  readonly selectedObjectIds: readonly string[];
  readonly activePageIndex: number;
  readonly masterEditId: string | null;
  readonly textEdit: { storyId: string; caret: { paragraphIndex: number } } | null;
  readonly executeCommand: (command: Command) => void;
  /** The Brand Kit swatches, offered as a palette when they can fill all five roles (#208). */
  readonly brandColors?: readonly string[];
}

/** The panel body: pure state-in/markup-out over the store's document and command engine. */
export function StylesPanelView({
  document,
  selectedObjectIds,
  activePageIndex,
  masterEditId,
  textEdit,
  executeCommand,
  brandColors = [],
}: StylesPanelViewProps) {
  const [picked, setPicked] = useState<StyleSelection | null>(null);
  const [characterPicked, setCharacterPicked] = useState<string | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [characterOpen, setCharacterOpen] = useState(false);
  const [drafts, setDrafts] = useState<Partial<Record<DraftField, string>>>({});
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [newKind, setNewKind] = useState<NamedStyleKind>("paragraph");
  const [newName, setNewName] = useState("");

  const editingMaster = masterEditId === null ? undefined : document.masterPages[masterEditId];
  const surfaceObjects =
    editingMaster !== undefined
      ? editingMaster.objects
      : (document.pages[activePageIndex]?.objects ?? []);
  const selected = surfaceObjects.filter((object) => selectedObjectIds.includes(object.id));

  const caret =
    textEdit === null
      ? null
      : { storyId: textEdit.storyId, paragraphIndex: textEdit.caret.paragraphIndex };
  const scopes = selectionScopes(document, selected, caret);
  const target = scopeSummary(scopes);

  const paragraphs = namedStyles(document, "paragraph");
  const characters = namedStyles(document, "character");
  const active = pickerSelection(document, picked, scopes);
  const appliedParagraph = appliedStyleId(document, "paragraph", scopes);
  const activeInfo =
    active === null
      ? undefined
      : [...paragraphs, ...characters].find(
          (style) => style.kind === active.kind && style.id === active.styleId,
        );
  const activeStyle =
    active === null
      ? undefined
      : active.kind === "paragraph"
        ? document.styles.paragraph[active.styleId]
        : document.styles.character[active.styleId];
  const live = active === null ? null : styleEditorValues(document, active.kind, active.styleId);

  /** Pick a style; a paragraph pick with a live selection also applies it (WYSIWYG dropdown). */
  const choose = (selection: StyleSelection) => {
    setPicked(selection);
    if (selection.kind === "paragraph" && target !== null) {
      for (const command of applyStyleCommands(document, "paragraph", selection.styleId, scopes)) {
        executeCommand(command);
      }
    }
  };

  const openEditor = (selection: StyleSelection | null) => {
    if (selection === null) return;
    if (styleEditorValues(document, selection.kind, selection.styleId) === null) return;
    setPicked(selection);
    setDrafts({});
    setNameDraft(null);
    setFormError(null);
    setEditorOpen(true);
  };

  const closeEditor = () => {
    setEditorOpen(false);
    setDrafts({});
    setNameDraft(null);
    setFormError(null);
  };

  /**
   * Commit one field: exactly one `UpdateNamedStyle`, or nothing when the value is unchanged or
   * fails the schema mirror in `styleEditorIssue` (shown inline instead of thrown by the engine).
   */
  const commitField = (field: DraftField, raw: string) => {
    if (active === null || live === null) return;
    const text = raw.trim();
    if (text === "") {
      setFormError("Enter a value.");
      return;
    }
    const value = field === "color" ? text : Number(text);
    if (field !== "color" && !Number.isFinite(value)) {
      setFormError("Enter a number.");
      return;
    }
    const issue = styleEditorIssue({ ...live, [field]: value } as StyleEditorValues);
    if (issue !== null) {
      setFormError(issue);
      return;
    }
    setFormError(null);
    const command = styleFieldCommand(document, active.kind, active.styleId, field, value);
    if (command !== null) executeCommand(command);
    setDrafts((current) => {
      const next = { ...current };
      delete next[field];
      return next;
    });
  };

  /** Commit a select/toggle edit — one command, immediately, like the typed fields. */
  const commitValue = (
    field: keyof StyleEditorValues,
    value: StyleEditorValues[keyof StyleEditorValues],
  ) => {
    if (active === null) return;
    const command = styleFieldCommand(document, active.kind, active.styleId, field, value);
    if (command !== null) executeCommand(command);
  };

  /** Rename on Enter or blur: one `UpdateNamedStyle`, no phantom entry for an unchanged name. */
  const commitName = () => {
    if (active === null || nameDraft === null) return;
    const command = renameStyleCommand(document, active.kind, active.styleId, nameDraft);
    if (command !== null) executeCommand(command);
    setNameDraft(null);
  };

  /**
   * Capture the selection's effective formatting into the open style. Deliberately does not touch
   * `characterStyleId`: a link is a structural choice, not part of "look like that text".
   */
  const updateFromSelection = () => {
    if (active === null) return;
    const values = selectionStyleValues(document, scopes);
    if (values === null) return;
    const command = updateStyleCommand(document, active.kind, active.styleId, values);
    if (command !== null) executeCommand(command);
    setFormError(null);
  };

  const removeActive = () => {
    if (active === null) return;
    executeCommand(deleteStyleCommand(active.kind, active.styleId));
    closeEditor();
  };

  const create = () => {
    // Seed the new style with the selection's resolved formatting (issue #178): the panel's create
    // row is a one-click "make this look the way it looks now", still exactly one `CreateStyle`.
    const command = createStyleCommand(document, newKind, newName, scopes);
    if (command === null) return;
    executeCommand(command);
    setNewName("");
    setPicked({ kind: newKind, styleId: styleIdFor(document, newKind, newName) });
  };

  /** One number field; a partial entry lives in `drafts` and commits on blur or Enter. */
  const numberField = (
    field: Exclude<DraftField, "color">,
    label: string,
    bounds: { min: number; max?: number; step: number },
  ) => (
    <label className="flex flex-col gap-0.5 text-[10px] text-neutral-400">
      {label}
      <input
        data-testid={`style-editor-${FIELD_TEST_IDS[field]}`}
        aria-label={label}
        type="number"
        min={bounds.min}
        max={bounds.max}
        step={bounds.step}
        value={drafts[field] ?? (live === null ? "" : String(live[field]))}
        className={NUMBER_INPUT}
        onChange={(event) => setDrafts({ ...drafts, [field]: event.target.value })}
        onBlur={(event) => commitField(field, event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") commitField(field, event.currentTarget.value);
        }}
      />
    </label>
  );

  /** The create row — always available inside the drawer, and the only body when nothing exists. */
  const createRow = (
    <div data-testid="style-create-row" className="flex items-center gap-1">
      <input
        data-testid="style-new-name"
        aria-label="New style name"
        type="text"
        placeholder="New style"
        value={newName}
        className={`${TEXT_INPUT} flex-1`}
        onChange={(event) => setNewName(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") create();
        }}
      />
      <select
        data-testid="style-new-kind"
        aria-label="New style kind"
        value={newKind}
        onChange={(event) => setNewKind(event.target.value as NamedStyleKind)}
        className={`${TEXT_INPUT} bg-neutral-900`}
      >
        {KINDS.map((kind) => (
          <option key={kind} value={kind}>
            {STYLE_KIND_LABELS[kind]}
          </option>
        ))}
      </select>
      <button
        type="button"
        data-testid="style-create"
        disabled={newName.trim() === ""}
        onClick={create}
        className={CONTROL_BUTTON}
      >
        Add
      </button>
    </div>
  );

  return (
    <div data-testid="inspector-styles" className="flex flex-col gap-1">
      <ColorThemeLauncher
        document={document}
        executeCommand={executeCommand}
        brandColors={brandColors}
      />
      <div data-testid="style-picker" className="flex items-start gap-1">
        <StylePicker
          document={document}
          kind="paragraph"
          styles={paragraphs}
          selectedId={active === null ? "" : active.kind === "paragraph" ? active.styleId : ""}
          appliedId={appliedParagraph}
          testIdPrefix="style-picker"
          emptyLabel="No paragraph styles"
          title={
            target === null
              ? "Choose a paragraph style to edit"
              : `Apply a paragraph style to ${target} of text`
          }
          onPick={(styleId) => choose({ kind: "paragraph", styleId })}
        />
        <button
          type="button"
          data-testid="style-edit-open"
          aria-expanded={editorOpen}
          aria-label={active === null ? "Edit style" : `Edit ${activeInfo?.name ?? "style"}`}
          disabled={active === null}
          onClick={() => (editorOpen ? closeEditor() : openEditor(active))}
          className={CONTROL_BUTTON}
        >
          Edit style…
        </button>
      </div>

      {editorOpen && active !== null && live !== null && (
        <div
          data-testid="style-editor"
          data-style-kind={active.kind}
          data-style-id={active.styleId}
          className="mt-0.5 flex flex-col gap-1 rounded border border-neutral-700 bg-neutral-900/60 p-1.5"
        >
          <input
            data-testid="style-editor-name"
            aria-label="Style name"
            type="text"
            value={nameDraft ?? activeStyle?.name ?? ""}
            className={`${TEXT_INPUT} w-full`}
            onChange={(event) => setNameDraft(event.target.value)}
            onBlur={commitName}
            onKeyDown={(event) => {
              if (event.key === "Enter") commitName();
            }}
          />

          <div className="grid grid-cols-2 gap-1">
            <label className="flex flex-col gap-0.5 text-[10px] text-neutral-400">
              Font
              <select
                data-testid="style-editor-font"
                aria-label="Font family"
                value={live.fontFamily}
                onChange={(event) => commitValue("fontFamily", event.target.value)}
                className={`${TEXT_INPUT} w-full`}
              >
                {STYLE_FONT_FAMILIES.map((family) => (
                  <option key={family} value={family}>
                    {family}
                  </option>
                ))}
              </select>
            </label>
            {numberField("fontSizePt", "Size (pt)", {
              min: STYLE_FONT_SIZE_MIN,
              max: STYLE_FONT_SIZE_MAX,
              step: 0.5,
            })}
          </div>

          {/* Tracking and case (#482): the same two character fields the Inspector exposes, one
              `UpdateNamedStyle` per commit, so a style's tracking is editable where the style is. */}
          <div className="grid grid-cols-2 gap-1">
            {numberField("letterSpacingPt", "Tracking (pt)", {
              min: STYLE_LETTER_SPACING_MIN,
              max: STYLE_LETTER_SPACING_MAX,
              step: 0.1,
            })}
            <label className="flex flex-col gap-0.5 text-[10px] text-neutral-400">
              Case
              <select
                data-testid="style-editor-case"
                aria-label="Text case"
                value={live.textTransform}
                onChange={(event) =>
                  commitValue(
                    "textTransform",
                    event.target.value as StyleEditorValues["textTransform"],
                  )
                }
                className={`${TEXT_INPUT} w-full`}
              >
                {TEXT_TRANSFORM_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="flex items-center gap-1">
            <button
              type="button"
              data-testid="style-editor-bold"
              aria-pressed={live.fontWeight === 700}
              aria-label="Bold"
              onClick={() => commitValue("fontWeight", live.fontWeight === 700 ? 400 : 700)}
              className={CONTROL_BUTTON}
            >
              <span className="font-bold">B</span>
            </button>
            <button
              type="button"
              data-testid="style-editor-italic"
              aria-pressed={live.italic}
              aria-label="Italic"
              onClick={() => commitValue("italic", !live.italic)}
              className={CONTROL_BUTTON}
            >
              <span className="italic">I</span>
            </button>
            <button
              type="button"
              data-testid="style-editor-underline"
              aria-pressed={live.underline}
              aria-label="Underline"
              onClick={() => commitValue("underline", !live.underline)}
              className={CONTROL_BUTTON}
            >
              <span className="underline">U</span>
            </button>
            <label className="ml-1 flex min-w-0 flex-1 items-center gap-1 text-[10px] text-neutral-400">
              Colour
              <input
                data-testid="style-editor-color"
                aria-label="Text colour"
                type="text"
                maxLength={7}
                value={drafts.color ?? live.color}
                className={`${TEXT_INPUT} w-16`}
                onChange={(event) => setDrafts({ ...drafts, color: event.target.value })}
                onBlur={(event) => commitField("color", event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") commitField("color", event.currentTarget.value);
                }}
              />
            </label>
          </div>

          {active.kind === "paragraph" && (
            <>
              <div className="grid grid-cols-2 gap-1">
                <label className="flex flex-col gap-0.5 text-[10px] text-neutral-400">
                  Alignment
                  <select
                    data-testid="style-editor-align"
                    aria-label="Text alignment"
                    value={live.align}
                    onChange={(event) =>
                      commitValue("align", event.target.value as StyleEditorValues["align"])
                    }
                    className={`${TEXT_INPUT} w-full`}
                  >
                    {STYLE_ALIGNMENTS.map((align) => (
                      <option key={align} value={align}>
                        {align}
                      </option>
                    ))}
                  </select>
                </label>
                {numberField("lineHeight", "Line height", {
                  min: STYLE_LINE_HEIGHT_MIN,
                  max: STYLE_LINE_HEIGHT_MAX,
                  step: 0.05,
                })}
              </div>

              <div className="grid grid-cols-2 gap-1">
                {numberField("spaceBeforePt", "Space before (pt)", { min: 0, step: 0.5 })}
                {numberField("spaceAfterPt", "Space after (pt)", { min: 0, step: 0.5 })}
              </div>

              <label className="flex flex-col gap-0.5 text-[10px] text-neutral-400">
                Linked character style
                <select
                  data-testid="style-editor-character-link"
                  aria-label="Linked character style"
                  value={live.characterStyleId ?? ""}
                  onChange={(event) => {
                    if (active === null) return;
                    const link = characterStyleLinkCommand(
                      document,
                      active.styleId,
                      event.target.value === "" ? null : event.target.value,
                    );
                    if (link !== null) executeCommand(link);
                  }}
                  className={`${TEXT_INPUT} w-full`}
                >
                  <option value="">None</option>
                  {characters.map((style) => (
                    <option key={style.id} value={style.id}>
                      {style.name}
                    </option>
                  ))}
                </select>
              </label>
            </>
          )}

          {formError !== null && (
            <p data-testid="style-editor-error" className="text-[10px] text-amber-300">
              {formError}
            </p>
          )}

          <div className="flex flex-wrap items-center gap-1">
            <button
              type="button"
              data-testid="style-editor-from-selection"
              disabled={target === null}
              title={
                target === null
                  ? "Select text to copy its formatting into this style"
                  : `Copy the formatting of ${target} into this style`
              }
              onClick={updateFromSelection}
              className={CONTROL_BUTTON}
            >
              Update from selection
            </button>
            <button
              type="button"
              data-testid="style-editor-delete"
              disabled={(activeInfo?.references ?? 0) > 0}
              title={
                (activeInfo?.references ?? 0) > 0
                  ? "Remove every reference before deleting this style"
                  : "Delete this unused style"
              }
              onClick={removeActive}
              className={CONTROL_BUTTON}
            >
              Delete
            </button>
            <button
              type="button"
              data-testid="style-editor-close"
              onClick={closeEditor}
              className={CONTROL_BUTTON}
            >
              Close
            </button>
          </div>

          {createRow}
        </div>
      )}

      {characters.length > 0 && (
        <button
          type="button"
          data-testid="character-styles-toggle"
          aria-expanded={characterOpen}
          title={characterOpen ? "Hide character styles" : "Show character styles"}
          onClick={() => setCharacterOpen(!characterOpen)}
          className="mt-0.5 flex w-full items-center justify-between text-[10px] tracking-wide text-neutral-400 uppercase hover:text-neutral-200"
        >
          <span>Character styles</span>
          <span aria-hidden="true">{characterOpen ? "▾" : "▸"}</span>
        </button>
      )}

      {characterOpen && characters.length > 0 && (
        <div data-testid="style-character-list" className="flex items-start gap-1">
          <StylePicker
            document={document}
            kind="character"
            styles={characters}
            selectedId={characterPicked ?? characters[0]!.id}
            appliedId={appliedStyleId(document, "character", scopes)}
            testIdPrefix="style-character-picker"
            emptyLabel="No character styles"
            title="Apply a character style to the selected text"
            onPick={(styleId) => {
              setCharacterPicked(styleId);
              choose({ kind: "character", styleId });
            }}
          />
          <button
            type="button"
            data-testid="style-character-edit-open"
            aria-expanded={editorOpen && active?.kind === "character"}
            onClick={() =>
              editorOpen && active?.kind === "character"
                ? closeEditor()
                : openEditor({ kind: "character", styleId: characterPicked ?? characters[0]!.id })
            }
            className={CONTROL_BUTTON}
          >
            Edit…
          </button>
        </div>
      )}

      {paragraphs.length === 0 && characters.length === 0 && (
        <div className="flex flex-col gap-1">
          <p data-testid="style-none" className="text-[10px] text-neutral-400">
            No named styles yet.
          </p>
          {createRow}
        </div>
      )}
    </div>
  );
}
