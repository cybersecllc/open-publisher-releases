/**
 * Small, deterministic builders shared by the built-in templates.
 *
 * A template is authored as a `DocumentInput` — the pre-defaults form the Zod schema accepts — so
 * every field the model would otherwise default is simply omitted, which is what "undefined means
 * inherit" is for. Everything here is pure and clock-free: the same template id always produces a
 * byte-identical document.
 *
 * The frame/shape shapes below are the *authored* shapes (defaulted fields optional). The core
 * package exports the parsed shapes (`TextFrameObject`), where defaults are filled in; using those
 * in a builder would force every call site to repeat `wrap`, `opacity` and friends.
 */
import type { DocumentInput, Guide, Paragraph, TextRun } from "@opub/core";

/** Wrapping behaviour a frame or shape can declare. */
export interface WrapInput {
  mode: "none" | "bounding-box" | "top-and-bottom";
  marginPt: number;
}

/** A text frame as authored (defaults such as `wrap` and `opacity` are omitted). */
export interface TextFrameInput {
  id: string;
  type: "text";
  x: number;
  y: number;
  width: number;
  height: number;
  storyId: string;
  name?: string;
  prevFrameId?: string | null;
  nextFrameId?: string | null;
  paddingPt?: { top: number; right: number; bottom: number; left: number };
  columns?: number;
  columnGutterPt?: number;
  verticalAlign?: "top" | "middle" | "bottom";
  fillColor?: string | null;
  strokeColor?: string | null;
  strokeWidthPt?: number;
  rotationDeg?: number;
  opacity?: number;
  locked?: boolean;
  visible?: boolean;
  wrap?: WrapInput;
}

/** A shape object as authored. */
export interface ShapeInput {
  id: string;
  type: "shape";
  shapeKind: "rect" | "ellipse" | "line" | "arrow" | "polygon";
  x: number;
  y: number;
  width: number;
  height: number;
  name?: string;
  cornerRadiusPt?: number;
  polygonSides?: number;
  fillColor?: string | null;
  strokeColor?: string | null;
  strokeWidthPt?: number;
  strokeDash?: number[];
  rotationDeg?: number;
  opacity?: number;
  locked?: boolean;
  visible?: boolean;
  wrap?: WrapInput;
}

/** Any object a built-in template places on a page or master page. */
export type TemplateObject = TextFrameInput | ShapeInput;

/** A paragraph as authored; `id` and `runs` are the only required fields. */
export type ParagraphInput = Paragraph;

/** A run as authored. */
export type RunInput = TextRun;

/** A page as authored. */
export type PageInput = DocumentInput["pages"][number];

/** Uniform page margins in points, all four sides equal. */
export function uniformMargins(pt: number): {
  top: number;
  bottom: number;
  inside: number;
  outside: number;
} {
  return { top: pt, bottom: pt, inside: pt, outside: pt };
}

/** A text frame with the minimum a frame needs; overrides carry links, columns and padding. */
export function textFrame(
  id: string,
  x: number,
  y: number,
  width: number,
  height: number,
  storyId: string,
  overrides: Partial<
    Omit<TextFrameInput, "id" | "type" | "x" | "y" | "width" | "height" | "storyId">
  > = {},
): TextFrameInput {
  return { id, type: "text", x, y, width, height, storyId, ...overrides };
}

/** A filled rectangle, used for colour bands, rules and image placeholders. */
export function rect(
  id: string,
  x: number,
  y: number,
  width: number,
  height: number,
  fillColor: string | null,
  overrides: Partial<
    Omit<ShapeInput, "id" | "type" | "shapeKind" | "x" | "y" | "width" | "height">
  > = {},
): ShapeInput {
  return {
    id,
    type: "shape",
    shapeKind: "rect",
    x,
    y,
    width,
    height,
    fillColor,
    ...overrides,
  };
}

/** Options for {@link paragraph}: paragraph fields plus the character style for its run. */
export interface ParagraphOptions extends Partial<Omit<ParagraphInput, "id" | "runs">> {
  /**
   * Character style applied to the paragraph's single run. Defaults to the `cs-` counterpart of a
   * `ps-` paragraph style id — every template pairs them (`ps-x` ↔ `cs-x`), and without a run
   * style the engine would measure the run with the 12 pt Inter default.
   */
  characterStyleId?: string;
}

/** A template document's `styles` block: its paragraph styles and its character styles. */
type StyleTwinsBlock = NonNullable<DocumentInput["styles"]>;

/**
 * Links every `ps-*` paragraph style to its `cs-*` twin where one exists (#462).
 *
 * Templates have always paired the two (`ps-news-body` ↔ `cs-news-body`) and every run carries the
 * `cs-` id, but the paragraph style itself never named it. Without the link, `stylePreview` — which
 * resolves a paragraph style on a synthetic paragraph with an unstyled run — fell back to the
 * default Inter 12 pt black, so the Styles panel showed the wrong typography for every template
 * style and "Edit style" opened on values the template never set.
 *
 * The link is safe for layout: run `styleId` resolves *above* `characterStyleId`, and the runs
 * already carry the same `cs-` id, so every rendered run resolves exactly as before.
 */
export function linkStyleTwins<T extends StyleTwinsBlock>(styles: T): T {
  type ParagraphStyles = NonNullable<StyleTwinsBlock["paragraph"]>;
  const character = styles.character ?? {};
  const paragraph: ParagraphStyles = styles.paragraph ?? {};
  const linked = Object.fromEntries(
    Object.entries(paragraph).map(([id, style]) => {
      const twin = id.startsWith("ps-") ? `cs-${id.slice(3)}` : null;
      if (twin === null || style.characterStyleId !== undefined || !(twin in character)) {
        return [id, style];
      }
      return [id, { ...style, characterStyleId: twin }];
    }),
  );
  return { ...styles, paragraph: linked } as T;
}

/** A paragraph holding a single run of plain text. */
export function paragraph(
  id: string,
  text: string,
  options: ParagraphOptions = {},
): ParagraphInput {
  const { characterStyleId, ...overrides } = options;
  const styleId = overrides.styleId;
  const runStyleId =
    characterStyleId ??
    (styleId !== undefined && styleId.startsWith("ps-") ? `cs-${styleId.slice(3)}` : undefined);
  const run: RunInput = { text };
  if (runStyleId !== undefined) run.styleId = runStyleId;
  return { id, runs: [run], ...overrides };
}

/** A paragraph made of several explicitly styled runs. */
export function styledParagraph(
  id: string,
  runs: readonly RunInput[],
  overrides: Partial<Omit<ParagraphInput, "id" | "runs">> = {},
): ParagraphInput {
  return { id, runs: [...runs], ...overrides };
}

/** A guide line at an absolute page coordinate, in points. */
export function guide(id: string, axis: "x" | "y", positionPt: number): Guide {
  return { id, axis, positionPt };
}

/** A page with no master page; `masterPageId` is added only by templates that define one. */
export function page(id: string, objects: readonly TemplateObject[]): PageInput {
  return { id, objects: [...objects], guides: [] };
}
