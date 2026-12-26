/**
 * Named-style inspector helpers (issue #51).
 *
 * Everything the Styles panel renders and every command it dispatches is derived here, from the
 * parsed document and the current selection alone: the style list with its reference counts, the
 * id/name a new style gets, and the create/rename/delete/apply commands. No React, no DOM, no
 * store — `StylesPanel.tsx` is a thin layer over these functions and the unit tests in
 * `tests/unit/style-panel.test.ts` exercise them (plus a real command engine, for undo) without a
 * browser.
 *
 * Apply targets follow the editor's selection model: while a text frame is being edited the caret
 * names one paragraph (`textEdit.caret.paragraphIndex`); otherwise the selected text frames name
 * whole stories. Paragraph styles are assigned to every selected paragraph, character styles to
 * every run of those paragraphs — nothing is copied into the paragraph, because `resolveRunStyle`
 * re-derives formatting from the style and an edit to the style must reach every dependent
 * paragraph.
 */
import {
  MAX_LETTER_SPACING_PT,
  MIN_LETTER_SPACING_PT,
  resolveRunStyle,
  type ApplyNamedStyle,
  type CreateStyle,
  type DeleteStyle,
  type Document,
  type NamedStyleKind,
  type PageObject,
  type Paragraph,
  type SetParagraphStyleCharacterStyle,
  type TextFrameObject,
  type TextTransform,
  type UpdateNamedStyle,
} from "@opub/core";
import { BUNDLED_FAMILIES } from "@opub/templates";
import { resolveParagraphStyle, type TextAlign } from "@opub/layout";

/** One named style as the panel lists it. */
export interface NamedStyleInfo {
  readonly kind: NamedStyleKind;
  readonly id: string;
  readonly name: string;
  /** Count of places that reference the style; `DeleteStyle` refuses while this is non-zero. */
  readonly references: number;
}

/** Where an applied style lands: one story, and the paragraphs selected inside it. */
export interface StyleScope {
  readonly storyId: string;
  readonly paragraphIds: readonly string[];
}

/** The caret's paragraph, as the text-edit session reports it. */
export interface StyleCaret {
  readonly storyId: string;
  readonly paragraphIndex: number;
}

/** Singular/plural label for the two named-style maps, in the panel's own words. */
export const STYLE_KIND_LABELS: Record<NamedStyleKind, string> = {
  paragraph: "Paragraph",
  character: "Character",
};

/**
 * Every place that references a named style — mirrors the refusal rule in `DeleteStyle`
 * (`styleReferences` in `packages/core/src/commands.ts`): a character style is referenced by runs
 * carrying it *and* by paragraph styles pointing at it through `characterStyleId`; a paragraph
 * style only by paragraphs carrying it. The panel uses this to disable Delete with a reason
 * instead of dispatching a command the engine would silently swallow as a `style-in-use` no-op.
 *
 * A test executes `DeleteStyle` in both directions so this count cannot drift from the engine.
 */
export function styleReferenceCount(doc: Document, kind: NamedStyleKind, styleId: string): number {
  let count = 0;
  if (kind === "character") {
    for (const paragraphStyle of Object.values(doc.styles.paragraph)) {
      if (paragraphStyle.characterStyleId === styleId) count += 1;
    }
  }
  for (const story of Object.values(doc.stories)) {
    for (const paragraph of story.paragraphs) {
      if (kind === "paragraph") {
        if (paragraph.styleId === styleId) count += 1;
      } else {
        for (const textRun of paragraph.runs) {
          if (textRun.styleId === styleId) count += 1;
        }
      }
    }
  }
  return count;
}

/** The panel's list for one kind, sorted by display name (then id, so the order is total). */
export function namedStyles(doc: Document, kind: NamedStyleKind): readonly NamedStyleInfo[] {
  const map = kind === "paragraph" ? doc.styles.paragraph : doc.styles.character;
  return Object.values(map)
    .map((style) => ({
      kind,
      id: style.id,
      name: style.name,
      references: styleReferenceCount(doc, kind, style.id),
    }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

/** Both kinds in panel order: paragraph styles first, then character styles. */
export function styleEntries(doc: Document): readonly NamedStyleInfo[] {
  return [...namedStyles(doc, "paragraph"), ...namedStyles(doc, "character")];
}

/** A name → id slug: lowercase alphanumerics, single hyphens, never empty. */
function slugify(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug === "" ? "style" : slug;
}

/** True when either style map already uses `id` (one namespace keeps renames unambiguous). */
function styleIdTaken(doc: Document, id: string): boolean {
  return doc.styles.paragraph[id] !== undefined || doc.styles.character[id] !== undefined;
}

/**
 * A free id for a new named style. The slug of the display name, with `-2`, `-3`, … appended until
 * it is unused in both maps, so creating "Body" twice yields `body` and `body-2` rather than a
 * `style-exists` failure. Deterministic for a given document, which is what makes it testable.
 */
export function styleIdFor(doc: Document, _kind: NamedStyleKind, name: string): string {
  const base = slugify(name);
  if (!styleIdTaken(doc, base)) return base;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (!styleIdTaken(doc, candidate)) return candidate;
  }
}

/**
 * `CreateStyle` for a name typed in the panel, or `null` when the name is blank (the button is
 * disabled then, so `null` is a guard rather than a user-facing error).
 *
 * With a selection (`scopes` non-empty) the new style is seeded with the *resolved* formatting of
 * the selection's first run — `selectionStyleValues`, which is `resolveRunStyle`/the layout
 * resolver, i.e. exactly what the user sees — so "New style from this text" captures the look in
 * one undoable command instead of creating an empty style and filling it in field by field. A
 * character style takes only the character fields; a paragraph style also takes the paragraph
 * geometry. `characterStyleId` is never seeded: a link is a structural choice, not appearance.
 *
 * Every field is written explicitly, so the style pins what was seen rather than inheriting it.
 * Without a selection the style carries only its id and name, and the fields are added later
 * through `UpdateNamedStyle` — the one command that edits a style without rewriting its users.
 */
export function createStyleCommand(
  doc: Document,
  kind: NamedStyleKind,
  name: string,
  scopes: readonly StyleScope[] = [],
): CreateStyle | null {
  const trimmed = name.trim();
  if (trimmed === "") return null;
  const style: Record<string, unknown> = {
    id: styleIdFor(doc, kind, trimmed),
    name: trimmed,
  };
  const seed = scopes.length === 0 ? null : selectionStyleValues(doc, scopes);
  if (seed !== null) {
    for (const field of editableFields(kind)) style[field] = seed[field];
  }
  return { type: "CreateStyle", styleKind: kind, style };
}

/**
 * `UpdateNamedStyle` renaming an existing style, or `null` when the typed name is blank or equals
 * the current one (a no-op that must not land in the undo history as a phantom entry).
 */
export function renameStyleCommand(
  doc: Document,
  kind: NamedStyleKind,
  styleId: string,
  name: string,
): UpdateNamedStyle | null {
  const style =
    kind === "paragraph" ? doc.styles.paragraph[styleId] : doc.styles.character[styleId];
  if (style === undefined) return null;
  const trimmed = name.trim();
  if (trimmed === "" || trimmed === style.name) return null;
  return { type: "UpdateNamedStyle", styleKind: kind, styleId, style: { name: trimmed } };
}

/** `DeleteStyle` for a style the caller has already checked is unreferenced. */
export function deleteStyleCommand(kind: NamedStyleKind, styleId: string): DeleteStyle {
  return { type: "DeleteStyle", styleKind: kind, styleId };
}

/** Text frames reachable from a selection, descending into groups. */
function textFramesIn(objects: readonly PageObject[]): TextFrameObject[] {
  const frames: TextFrameObject[] = [];
  const visit = (object: PageObject): void => {
    if (object.type === "text") frames.push(object);
    else if (object.type === "group") object.children.forEach(visit);
  };
  objects.forEach(visit);
  return frames;
}

/**
 * The paragraphs a style command applies to.
 *
 * With an active text-edit session the caret wins: one paragraph of its story, because the caret
 * is the selection the user sees. Otherwise every selected text frame contributes its whole story
 * — a story appears once even when several of its frames are selected, and stories whose text is
 * empty contribute nothing (an `ApplyNamedStyle` needs at least one paragraph id).
 */
export function selectionScopes(
  doc: Document,
  objects: readonly PageObject[],
  caret: StyleCaret | null,
): readonly StyleScope[] {
  if (caret !== null) {
    const story = doc.stories[caret.storyId];
    const paragraph = story?.paragraphs[caret.paragraphIndex];
    if (story === undefined || paragraph === undefined) return [];
    return [{ storyId: story.id, paragraphIds: [paragraph.id] }];
  }

  const scopes: StyleScope[] = [];
  const seen = new Set<string>();
  for (const frame of textFramesIn(objects)) {
    if (seen.has(frame.storyId)) continue;
    const story = doc.stories[frame.storyId];
    if (story === undefined || story.paragraphs.length === 0) continue;
    seen.add(frame.storyId);
    scopes.push({ storyId: story.id, paragraphIds: story.paragraphs.map((p) => p.id) });
  }
  return scopes;
}

/** Total paragraphs across all scopes — what the panel reports as the apply target's size. */
export function scopeParagraphCount(scopes: readonly StyleScope[]): number {
  return scopes.reduce((total, scope) => total + scope.paragraphIds.length, 0);
}

// ---------------------------------------------------------------------------------------------
// WYSIWYG picker and style editor (issue #192)
// ---------------------------------------------------------------------------------------------

/** The four bundled families — the choices the editor's font-family control offers. */
export const STYLE_FONT_FAMILIES: readonly string[] = BUNDLED_FAMILIES;

/** The alignment choices, in the order the editor lists them. */
export const STYLE_ALIGNMENTS: readonly TextAlign[] = ["left", "center", "right", "justify"];

/** Bounds mirrored from `ParagraphStyleSchema`/`CharacterStyleSchema` so the editor can reject a
 * value before `UpdateNamedStyle` turns it into a thrown `CommandError` the user cannot see. */
export const STYLE_FONT_SIZE_MIN = 0.1;
export const STYLE_FONT_SIZE_MAX = 2_000;
export const STYLE_LINE_HEIGHT_MIN = 0.1;
export const STYLE_LINE_HEIGHT_MAX = 50;
/** Tracking bounds, taken from the schema itself rather than re-typed here (#482). */
export const STYLE_LETTER_SPACING_MIN = MIN_LETTER_SPACING_PT;
export const STYLE_LETTER_SPACING_MAX = MAX_LETTER_SPACING_PT;

const COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;

/** Character formatting as the cascade resolves it — what an option preview and the editor show. */
export interface StyleCharacterValues {
  readonly fontFamily: string;
  readonly fontSizePt: number;
  readonly fontWeight: 400 | 700;
  readonly italic: boolean;
  readonly underline: boolean;
  /** Tracking in points (#482), resolved through the one cascade — `0` is the default. */
  readonly letterSpacingPt: number;
  /** Non-destructive text case (#482), resolved the same way. */
  readonly textTransform: TextTransform;
  readonly color: string;
}

/** The editor's full form: the character cascade plus the style's paragraph geometry. */
export interface StyleEditorValues extends StyleCharacterValues {
  readonly align: TextAlign;
  readonly lineHeight: number;
  readonly spaceBeforePt: number;
  readonly spaceAfterPt: number;
  /** The linked named character style, or `null` for none (paragraph styles only). */
  readonly characterStyleId: string | null;
}

/** One style the collapsed picker offers, with the kind so the same id space stays unambiguous. */
export interface StyleSelection {
  readonly kind: NamedStyleKind;
  readonly styleId: string;
}

/**
 * A paragraph that resolves one style in isolation: for a paragraph style the synthetic paragraph
 * carries the id and the run has no overrides; for a character style the paragraph is unstyled and
 * the run carries the id. Feeding this through the real resolvers is what makes the preview the
 * document's actual rendering rather than a second interpretation of which property wins.
 */
function previewParagraph(kind: NamedStyleKind, styleId: string): Paragraph {
  return kind === "paragraph"
    ? { id: "__style-preview__", styleId, runs: [{ text: "" }] }
    : { id: "__style-preview__", runs: [{ text: "", styleId }] };
}

function existingStyle(doc: Document, kind: NamedStyleKind, styleId: string): boolean {
  return Object.hasOwn(kind === "paragraph" ? doc.styles.paragraph : doc.styles.character, styleId);
}

/**
 * The concrete character formatting a style produces, or `null` when the style is gone (a stale
 * click after an undo). Pure and warning-free: a dangling `characterStyleId` simply contributes
 * nothing here, exactly as it does when the document is laid out.
 */
export function stylePreview(
  doc: Document,
  kind: NamedStyleKind,
  styleId: string,
): StyleCharacterValues | null {
  if (!existingStyle(doc, kind, styleId)) return null;
  const paragraph = previewParagraph(kind, styleId);
  const resolved = resolveRunStyle(doc, paragraph, paragraph.runs[0]!);
  return {
    fontFamily: resolved.fontFamily,
    fontSizePt: resolved.fontSizePt,
    fontWeight: resolved.fontWeight,
    italic: resolved.italic,
    underline: resolved.underline,
    letterSpacingPt: resolved.letterSpacingPt,
    textTransform: resolved.textTransform,
    color: resolved.color,
  };
}

/**
 * The editor's seed values: the character cascade through `resolveRunStyle` plus paragraph
 * geometry through the layout engine's `resolveParagraphStyle`, both on the synthetic paragraph.
 * A field the style inherits shows the inherited value, so leaving it untouched leaves the
 * inheritance intact — `updateStyleCommand` only sends fields that actually differ.
 */
export function styleEditorValues(
  doc: Document,
  kind: NamedStyleKind,
  styleId: string,
): StyleEditorValues | null {
  const preview = stylePreview(doc, kind, styleId);
  if (preview === null) return null;
  const paragraph = previewParagraph(kind, styleId);
  const geometry = resolveParagraphStyle(doc, paragraph);
  const own = kind === "paragraph" ? doc.styles.paragraph[styleId] : undefined;
  return {
    ...preview,
    align: geometry.align,
    lineHeight: geometry.lineHeight,
    spaceBeforePt: geometry.spaceBeforePt,
    spaceAfterPt: geometry.spaceAfterPt,
    characterStyleId: own?.characterStyleId ?? null,
  };
}

/** Why the editor must not submit these values, or `null` when they are safe. */
export function styleEditorIssue(values: StyleEditorValues): string | null {
  if (values.fontFamily.trim() === "") return "Choose a font family.";
  if (!Number.isFinite(values.fontSizePt)) return "Font size must be a number.";
  if (values.fontSizePt < STYLE_FONT_SIZE_MIN || values.fontSizePt > STYLE_FONT_SIZE_MAX) {
    return `Font size must be ${STYLE_FONT_SIZE_MIN}–${STYLE_FONT_SIZE_MAX} pt.`;
  }
  if (!Number.isFinite(values.lineHeight)) return "Line height must be a number.";
  if (values.lineHeight < STYLE_LINE_HEIGHT_MIN || values.lineHeight > STYLE_LINE_HEIGHT_MAX) {
    return `Line height must be ${STYLE_LINE_HEIGHT_MIN}–${STYLE_LINE_HEIGHT_MAX}.`;
  }
  if (!Number.isFinite(values.spaceBeforePt) || values.spaceBeforePt < 0) {
    return "Spacing before must be zero or more points.";
  }
  if (!Number.isFinite(values.spaceAfterPt) || values.spaceAfterPt < 0) {
    return "Spacing after must be zero or more points.";
  }
  if (!COLOR_PATTERN.test(values.color)) return "Colour must be a #rrggbb hex value.";
  if (!Number.isFinite(values.letterSpacingPt)) return "Tracking must be a number.";
  if (
    values.letterSpacingPt < STYLE_LETTER_SPACING_MIN ||
    values.letterSpacingPt > STYLE_LETTER_SPACING_MAX
  ) {
    return `Tracking must be ${STYLE_LETTER_SPACING_MIN}–${STYLE_LETTER_SPACING_MAX} pt.`;
  }
  return null;
}

/** Which form fields a kind actually owns; a character style has no paragraph geometry. */
function editableFields(kind: NamedStyleKind): readonly (keyof StyleEditorValues)[] {
  const character: readonly (keyof StyleEditorValues)[] = [
    "fontFamily",
    "fontSizePt",
    "fontWeight",
    "italic",
    "underline",
    "letterSpacingPt",
    "textTransform",
    "color",
  ];
  return kind === "paragraph"
    ? [...character, "align", "lineHeight", "spaceBeforePt", "spaceAfterPt"]
    : character;
}

/**
 * `UpdateNamedStyle` for the editor's form, or `null` when nothing changed (an untouched form must
 * not land in the undo history) or the values are out of schema bounds.
 *
 * The patch carries only fields whose value differs from the current effective one, so submitting
 * a form that inherited its size does not silently pin an inherited value. `characterStyleId` is
 * excluded: `UpdateNamedStyle` merges, and clearing a link needs the dedicated
 * `SetParagraphStyleCharacterStyle` command (see `characterStyleLinkCommand`).
 */
export function updateStyleCommand(
  doc: Document,
  kind: NamedStyleKind,
  styleId: string,
  values: StyleEditorValues,
): UpdateNamedStyle | null {
  const baseline = styleEditorValues(doc, kind, styleId);
  if (baseline === null || styleEditorIssue(values) !== null) return null;
  const style: Record<string, unknown> = {};
  for (const field of editableFields(kind)) {
    if (values[field] !== baseline[field]) style[field] = values[field];
  }
  if (Object.keys(style).length === 0) return null;
  return { type: "UpdateNamedStyle", styleKind: kind, styleId, style };
}

/**
 * The command that links (or unlinks) a paragraph style's named character style.
 *
 * Setting a link merges through `UpdateNamedStyle`, the one command the editor uses for style
 * fields. Clearing it cannot: `UpdateNamedStyle` rejects `undefined` and the schema rejects
 * `null`, so the engine's `SetParagraphStyleCharacterStyle` does the delete — which is also what
 * makes undo restore the key's absence byte-for-byte. `null` means "already what was asked".
 */
export function characterStyleLinkCommand(
  doc: Document,
  styleId: string,
  characterStyleId: string | null,
): UpdateNamedStyle | SetParagraphStyleCharacterStyle | null {
  const style = doc.styles.paragraph[styleId];
  if (style === undefined) return null;
  const current = style.characterStyleId ?? null;
  if (current === characterStyleId) return null;
  if (characterStyleId === null) {
    return {
      type: "SetParagraphStyleCharacterStyle",
      paragraphStyleId: styleId,
      characterStyleId: null,
    };
  }
  if (doc.styles.character[characterStyleId] === undefined) return null;
  return {
    type: "UpdateNamedStyle",
    styleKind: "paragraph",
    styleId,
    style: { characterStyleId },
  };
}

/**
 * The `UpdateNamedStyle` for one field the editor committed, or `null` when the field cannot be
 * edited on this kind, the value is unchanged, or it fails the schema mirror in
 * `styleEditorIssue`.
 *
 * The style drawer dispatches one of these per edit — typing a size and pressing Enter, picking a
 * family, toggling bold — so `Ctrl+Z` after a size change removes exactly that change and leaves
 * every other field (and any rename) alone. That is the undo identity the issue asks for;
 * batching several fields into one command would make one undo step un-apply several edits.
 */
export function styleFieldCommand(
  doc: Document,
  kind: NamedStyleKind,
  styleId: string,
  field: keyof StyleEditorValues,
  value: StyleEditorValues[keyof StyleEditorValues],
): UpdateNamedStyle | null {
  if (!styleFieldEditable(kind, field)) return null;
  const baseline = styleEditorValues(doc, kind, styleId);
  if (baseline === null) return null;
  const merged = { ...baseline, [field]: value } as StyleEditorValues;
  if (styleEditorIssue(merged) !== null) return null;
  if (merged[field] === baseline[field]) return null;
  return { type: "UpdateNamedStyle", styleKind: kind, styleId, style: { [field]: value } };
}

/** True when `field` belongs to the kind's form (a character style has no paragraph geometry). */
export function styleFieldEditable(kind: NamedStyleKind, field: keyof StyleEditorValues): boolean {
  return editableFields(kind).includes(field);
}

/**
 * The effective formatting of the selection's first run — what "Update from selection" copies into
 * a style. Paragraph geometry comes from the layout resolver, character formatting from the core
 * cascade, so the captured values are what the user currently sees, not the style's old values.
 * `characterStyleId` is deliberately not captured: linking a style to a character style is a
 * structural choice, not part of "make this style look like that text".
 */
export function selectionStyleValues(
  doc: Document,
  scopes: readonly StyleScope[],
): StyleEditorValues | null {
  for (const scope of scopes) {
    const story = doc.stories[scope.storyId];
    if (story === undefined) continue;
    for (const paragraphId of scope.paragraphIds) {
      const paragraph = story.paragraphs.find((candidate) => candidate.id === paragraphId);
      const run = paragraph?.runs[0];
      if (paragraph === undefined || run === undefined) continue;
      const resolved = resolveRunStyle(doc, paragraph, run);
      const geometry = resolveParagraphStyle(doc, paragraph);
      return {
        fontFamily: resolved.fontFamily,
        fontSizePt: resolved.fontSizePt,
        fontWeight: resolved.fontWeight,
        italic: resolved.italic,
        underline: resolved.underline,
        letterSpacingPt: resolved.letterSpacingPt,
        textTransform: resolved.textTransform,
        color: resolved.color,
        align: geometry.align,
        lineHeight: geometry.lineHeight,
        spaceBeforePt: geometry.spaceBeforePt,
        spaceAfterPt: geometry.spaceAfterPt,
        characterStyleId: null,
      };
    }
  }
  return null;
}

/**
 * The style the collapsed picker starts on: whatever the selection is already styled with, else
 * the first paragraph style, else the first character style. `null` only for a document with no
 * named styles at all.
 */
export function initialPickerStyle(
  doc: Document,
  scopes: readonly StyleScope[],
): StyleSelection | null {
  const applied = appliedStyleId(doc, "paragraph", scopes);
  if (applied !== null && doc.styles.paragraph[applied] !== undefined) {
    return { kind: "paragraph", styleId: applied };
  }
  const first = namedStyles(doc, "paragraph")[0] ?? namedStyles(doc, "character")[0];
  return first === undefined ? null : { kind: first.kind, styleId: first.id };
}

/**
 * The style the collapsed picker shows: a preference the user already picked, when that style is
 * still in the document, else the selection's applied style, else the first paragraph style.
 */
export function pickerSelection(
  doc: Document,
  preferred: StyleSelection | null,
  scopes: readonly StyleScope[],
): StyleSelection | null {
  if (preferred !== null && existingStyle(doc, preferred.kind, preferred.styleId)) {
    return preferred;
  }
  return initialPickerStyle(doc, scopes);
}

/** A short human description of where Apply will land, or `null` when there is no target. */
export function scopeSummary(scopes: readonly StyleScope[]): string | null {
  const paragraphs = scopeParagraphCount(scopes);
  if (paragraphs === 0) return null;
  const unit = paragraphs === 1 ? "paragraph" : "paragraphs";
  if (scopes.length === 1) return `${paragraphs} ${unit}`;
  return `${paragraphs} ${unit} in ${scopes.length} stories`;
}

/**
 * The `ApplyNamedStyle` commands for one style and one selection, or `[]` when the style is gone
 * (a stale click after an undo) or nothing is selected. One command per story: `ApplyNamedStyle`
 * names its story explicitly, and paragraph ids carry across stories unambiguously only that way.
 */
export function applyStyleCommands(
  doc: Document,
  kind: NamedStyleKind,
  styleId: string,
  scopes: readonly StyleScope[],
): readonly ApplyNamedStyle[] {
  const map = kind === "paragraph" ? doc.styles.paragraph : doc.styles.character;
  if (map[styleId] === undefined) return [];
  const commands: ApplyNamedStyle[] = [];
  for (const scope of scopes) {
    const paragraphIds = [...new Set(scope.paragraphIds)];
    if (paragraphIds.length === 0 || doc.stories[scope.storyId] === undefined) continue;
    commands.push({
      type: "ApplyNamedStyle",
      styleKind: kind,
      storyId: scope.storyId,
      paragraphIds,
      styleId,
    });
  }
  return commands;
}

/**
 * The style currently applied to *every* target of the selection, or `null` when the targets are
 * mixed, unstyled, or absent. The panel marks that row as pressed and labels its button "Applied";
 * a mixed selection correctly reads as none, which is what lets a click re-apply one style to all.
 */
export function appliedStyleId(
  doc: Document,
  kind: NamedStyleKind,
  scopes: readonly StyleScope[],
): string | null {
  const found = new Set<string>();
  let targets = 0;
  for (const scope of scopes) {
    const story = doc.stories[scope.storyId];
    if (story === undefined) continue;
    for (const paragraphId of scope.paragraphIds) {
      const paragraph = story.paragraphs.find((candidate) => candidate.id === paragraphId);
      if (paragraph === undefined) continue;
      if (kind === "paragraph") {
        targets += 1;
        found.add(paragraph.styleId ?? "");
        continue;
      }
      for (const textRun of paragraph.runs) {
        targets += 1;
        found.add(textRun.styleId ?? "");
      }
    }
  }
  if (targets === 0 || found.size !== 1) return null;
  const [only] = [...found];
  return only === undefined || only === "" ? null : only;
}
