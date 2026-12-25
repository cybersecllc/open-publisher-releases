/**
 * Human-friendly layer labels for the Layers panel (issue #218).
 *
 * A layer row used to render the object's internal id (`tf-tri-p1-3`, `img-1`), which says nothing
 * to a reader who is looking for "the headline" or "the logo". This module derives a short label
 * from what the object actually is: the opening words of a text frame's story, an image's asset
 * filename, a shape's kind and size, a table's dimensions, a group's child count. The raw id
 * remains the fallback when the content it would describe is missing, so a row never disappears
 * or turns ambiguous.
 *
 * Labels are presentation only: `PageObject` and the document are read, never mutated, and the
 * DocumentStore stays the single mutation path. Points are the canonical unit (72 pt/in), so a
 * shape reads `Rectangle 120×80 pt` in the same numbers the Inspector shows.
 */
import type { AssetEntry, PageObject, Story } from "@opub/core";

/** How long a text snippet may get before it is cut at a word boundary. */
export const LABEL_TEXT_LIMIT = 32;

/** What a label may consult besides the object itself — never a second document copy. */
export interface LabelContext {
  readonly stories: Readonly<Record<string, Story>>;
  readonly assets: Readonly<Record<string, AssetEntry>>;
}

const TYPE_LABELS: Record<PageObject["type"], string> = {
  text: "Text",
  image: "Image",
  shape: "Shape",
  table: "Table",
  group: "Group",
};

const SHAPE_LABELS: Record<string, string> = {
  rect: "Rectangle",
  ellipse: "Ellipse",
  line: "Line",
  arrow: "Arrow",
  polygon: "Polygon",
  star: "Star",
};

/** A point measurement as the panel prints it: one decimal at most, no trailing `.0`. */
export function formatPtLabel(value: number): string {
  return String(Math.round(value * 10) / 10);
}

/**
 * `text` shortened to at most `limit` characters, cut at the last word boundary inside that
 * window and marked with an ellipsis. Words longer than the window are cut mid-word, because
 * there is no boundary to respect; whitespace is collapsed first so a pasted line break does not
 * count as characters.
 */
export function truncateAtWord(text: string, limit: number = LABEL_TEXT_LIMIT): string {
  const normalized = text.replace(/\s+/gu, " ").trim();
  if (normalized.length <= limit) return normalized;
  // Look only as far as the ellipsis will let the snippet reach, so the label stays within `limit`.
  const window = normalized.slice(0, limit - 1);
  const boundary = window.lastIndexOf(" ");
  const cut = boundary > 0 ? window.slice(0, boundary) : window;
  return `${cut.replace(/[\s,.;:!?–—-]+$/u, "")}…`;
}

/** Every run of every paragraph joined the way the story reads, paragraphs separated by a space. */
export function storyText(story: Story | undefined): string {
  if (story === undefined) return "";
  const paragraphs = story.paragraphs.map((paragraph) =>
    paragraph.runs.map((run) => run.text).join(""),
  );
  return paragraphs
    .filter((text) => text.trim() !== "")
    .join(" ")
    .trim();
}

/**
 * The row label for `object`. An author-set `name` wins because it is the most human label the
 * document carries; otherwise the label is derived from content, and only a missing story or
 * asset falls back to the raw id.
 */
export function objectLabel(object: PageObject, context: LabelContext): string {
  const typeLabel = TYPE_LABELS[object.type];
  const idFallback = `${typeLabel} ${object.id}`;
  const name = object.name?.trim();
  if (name !== undefined && name !== "") return `${typeLabel}: ${name}`;

  switch (object.type) {
    case "text": {
      const story = context.stories[object.storyId];
      if (story === undefined) return idFallback;
      const text = storyText(story);
      if (text === "") return "Empty text frame";
      return `Text: “${truncateAtWord(text)}”`;
    }
    case "image": {
      const filename = context.assets[object.assetId]?.filename.trim();
      if (filename === undefined || filename === "") return idFallback;
      return `Image: ${filename}`;
    }
    case "shape":
      return `${SHAPE_LABELS[object.shapeKind] ?? "Shape"} ${formatPtLabel(
        object.width,
      )}×${formatPtLabel(object.height)} pt`;
    case "table":
      return `Table ${object.rows}×${object.cols}`;
    case "group":
      return `Group (${object.children.length})`;
  }
  return idFallback;
}
