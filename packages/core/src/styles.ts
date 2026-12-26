/**
 * Named-style resolution (issue #51) — the one pure place that turns a document's style cascade
 * into concrete character values.
 *
 * ## Precedence for character fields (later wins)
 *
 * One uniform cascade for every field, weakest to strongest:
 *
 *   1. `CHARACTER_STYLE_DEFAULTS`
 *   2. the character fields declared directly on the paragraph style (paragraph-level formatting)
 *   3. `styles.character[paragraphStyle.characterStyleId]` — the paragraph style's named
 *      character style
 *   4. `styles.character[run.styleId]` — the run's named character style
 *   5. the run's own character fields (direct formatting)
 *
 * Each layer is strictly stronger than the one before it, for every field — including
 * `fontSizePt`. A layer that does not set a field contributes nothing, so a run character style
 * inherits size (and anything else it omits) from the paragraph character style, then the
 * paragraph style, then the defaults; it never drops a weaker layer wholesale.
 *
 * `undefined` means "inherit"; this resolver is where inheritance stops, so every field of the
 * returned object is defined. The exact matrix is pinned by `test/styles.test.ts` and
 * `test/style-commands.test.ts`.
 *
 * Old documents keep working: `characterStyleId` and the paragraph style character fields are all
 * optional, so a v1 document without them simply starts at step 4.
 *
 * The defaults mirror `ENGINE_DEFAULTS` in `packages/layout/src/styles.ts`. Layout owns rendering
 * defaults; when that package adopts this resolver the copy should collapse into one export. This
 * module is browser-safe: no DOM, no node: APIs, and no mutation of its inputs.
 */
import type {
  CharacterStyle,
  Document,
  Paragraph,
  ParagraphStyle,
  TextRun,
  TextTransform,
} from "./schema.js";

/** The concrete character values after the cascade. */
export interface ResolvedCharacterStyle {
  readonly fontFamily: string;
  readonly fontSizePt: number;
  readonly fontWeight: 400 | 700;
  readonly italic: boolean;
  readonly underline: boolean;
  readonly strikethrough: boolean;
  /**
   * Tracking in points (#481): extra space after every glyph but the last of a run. `0` is the
   * resolved default, so a document written before tracking existed measures exactly as before.
   */
  readonly letterSpacingPt: number;
  /** Non-destructive text case (#481); `"none"` is the resolved default. */
  readonly textTransform: TextTransform;
  readonly color: string;
}

/** A style reference that could not be resolved. Reported, never thrown. */
export interface StyleWarning {
  readonly code: "missing-paragraph-style" | "missing-character-style";
  /** The id that was looked up and not found. */
  readonly styleId: string;
  /** Human-readable explanation, safe to surface in the editor's problem panel. */
  readonly message: string;
}

/** One run after the full character cascade; `warnings` is ordered outermost to innermost. */
export interface ResolvedRunStyle extends ResolvedCharacterStyle {
  readonly warnings: readonly StyleWarning[];
}

/**
 * Bottom of every character cascade. Kept identical to the layout engine's defaults so a caller
 * can migrate to this resolver without changing a single measured value.
 */
export const CHARACTER_STYLE_DEFAULTS = Object.freeze({
  fontFamily: "Inter",
  fontSizePt: 12,
  fontWeight: 400,
  italic: false,
  underline: false,
  strikethrough: false,
  letterSpacingPt: 0,
  textTransform: "none",
  color: "#000000",
} as const satisfies ResolvedCharacterStyle);

function lookupParagraphStyle(
  doc: Document,
  styleId: string | undefined,
  warnings: StyleWarning[],
): ParagraphStyle | undefined {
  if (styleId === undefined) return undefined;
  // `Object.hasOwn`, not `map[styleId] === undefined`: a prototype key such as "constructor" or
  // "__proto__" would otherwise resolve to an inherited Object.prototype property and be accepted
  // as a style (issue #147).
  if (!Object.hasOwn(doc.styles.paragraph, styleId)) {
    warnings.push({
      code: "missing-paragraph-style",
      styleId,
      message: `missing paragraph style "${styleId}"; inheriting the engine defaults`,
    });
    return undefined;
  }
  return doc.styles.paragraph[styleId];
}

function lookupCharacterStyle(
  doc: Document,
  styleId: string | undefined,
  source: "paragraph-style" | "run",
  warnings: StyleWarning[],
): CharacterStyle | undefined {
  if (styleId === undefined) return undefined;
  // Same prototype-key hazard as `lookupParagraphStyle` (issue #147).
  if (!Object.hasOwn(doc.styles.character, styleId)) {
    warnings.push({
      code: "missing-character-style",
      styleId,
      message:
        source === "paragraph-style"
          ? `paragraph style references missing character style "${styleId}"; inheriting from the paragraph style`
          : `missing character style "${styleId}"; inheriting from the paragraph cascade`,
    });
    return undefined;
  }
  return doc.styles.character[styleId];
}

/**
 * Resolves one run's character formatting through the full cascade (see the module comment for
 * the precedence order). Pure: never mutates `doc`, `paragraph` or `run`; the returned object,
 * including `warnings`, is freshly built on every call.
 *
 * Dangling style ids are not silently ignored: resolution continues with the next step and the
 * miss is reported in `warnings`.
 */
export function resolveRunStyle(
  doc: Document,
  paragraph: Paragraph,
  run: TextRun,
): ResolvedRunStyle {
  const warnings: StyleWarning[] = [];
  const paragraphStyle = lookupParagraphStyle(doc, paragraph.styleId, warnings);
  const paragraphCharacterStyle = lookupCharacterStyle(
    doc,
    paragraphStyle?.characterStyleId,
    "paragraph-style",
    warnings,
  );
  const runCharacterStyle = lookupCharacterStyle(doc, run.styleId, "run", warnings);

  /** One field of a style object, or `undefined` when the style does not set it. */
  function pick<K extends keyof ResolvedCharacterStyle>(
    style: Partial<ResolvedCharacterStyle> | undefined,
    field: K,
  ): ResolvedCharacterStyle[K] | undefined {
    return style?.[field];
  }

  /** One field through the uniform cascade; every layer contributes only what it sets. */
  function resolveField<K extends keyof ResolvedCharacterStyle>(
    field: K,
  ): ResolvedCharacterStyle[K] {
    return (
      pick(run, field) ??
      pick(runCharacterStyle, field) ??
      pick(paragraphCharacterStyle, field) ??
      pick(paragraphStyle, field) ??
      (CHARACTER_STYLE_DEFAULTS[field] as ResolvedCharacterStyle[K])
    );
  }

  return {
    fontFamily: resolveField("fontFamily"),
    fontSizePt: resolveField("fontSizePt"),
    fontWeight: resolveField("fontWeight"),
    italic: resolveField("italic"),
    underline: resolveField("underline"),
    strikethrough: resolveField("strikethrough"),
    letterSpacingPt: resolveField("letterSpacingPt"),
    textTransform: resolveField("textTransform"),
    color: resolveField("color"),
    warnings,
  };
}
