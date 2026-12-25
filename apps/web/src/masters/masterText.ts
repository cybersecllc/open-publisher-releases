/**
 * Editing a master page's text in place (#34 UI slice).
 *
 * A master's text lives in a story, exactly like a page frame's text, so the editor does not need a
 * new command: the textarea's value is turned back into paragraphs here and dispatched as the
 * existing `UpdateText` command, which keeps the edit inside the undo history and lets the layout
 * engine re-wrap the footer at its resolved `{{pageNumber}}` / `{{pageCount}}` width.
 *
 * Two rules shape the transformation:
 *
 *   - **Formatting follows the paragraph, not the character.** A paragraph keeps its id, paragraph
 *     style and spacing; the whole line's text is written into its first run and the remaining runs
 *     are emptied, so a single-style footer round-trips byte-identically while a mixed-style
 *     paragraph keeps its first run's face instead of silently flattening to the schema default.
 *   - **Paragraphs are added, never silently dropped.** A blank line is a paragraph like any other
 *     (the schema allows empty runs), and typing more lines than the story had appends paragraphs
 *     that clone the previous paragraph's block formatting with a fresh id.
 */
import type { Paragraph, Story } from "@opub/core";

/** The story's text as the textarea shows it: one line per paragraph. */
export function storyEditorText(story: Story): string {
  return story.paragraphs
    .map((paragraph) => paragraph.runs.map((run) => run.text).join(""))
    .join("\n");
}

/** Splits editor text into lines, normalising Windows and classic-Mac line endings. */
export function editorLines(text: string): string[] {
  return text.replace(/\r\n?/g, "\n").split("\n");
}

/** Copies the block-level formatting of `template` (everything except runs and id). */
function blockFormatting(template: Paragraph | undefined): Omit<Paragraph, "id" | "runs"> {
  if (template === undefined) return {};
  const { styleId, align, lineHeight, spaceBeforePt, spaceAfterPt, firstLineIndentPt, listType } =
    template;
  const formatting: Omit<Paragraph, "id" | "runs"> = {};
  if (styleId !== undefined) formatting.styleId = styleId;
  if (align !== undefined) formatting.align = align;
  if (lineHeight !== undefined) formatting.lineHeight = lineHeight;
  if (spaceBeforePt !== undefined) formatting.spaceBeforePt = spaceBeforePt;
  if (spaceAfterPt !== undefined) formatting.spaceAfterPt = spaceAfterPt;
  if (firstLineIndentPt !== undefined) formatting.firstLineIndentPt = firstLineIndentPt;
  if (listType !== undefined) formatting.listType = listType;
  return formatting;
}

/** A paragraph id that no paragraph in `story` uses yet, derived deterministically from `base`. */
function freeParagraphId(story: Story, base: string): string {
  const taken = new Set(story.paragraphs.map((paragraph) => paragraph.id));
  let candidate = base;
  let counter = 2;
  while (taken.has(candidate)) {
    candidate = `${base}_${counter}`;
    counter += 1;
  }
  return candidate;
}

/**
 * Rebuilds a story's paragraphs from editor text.
 *
 * The result is whole-story content for `UpdateText`: the caller dispatches it as-is, so what the
 * user sees in the textarea is exactly what the command writes.
 */
export function paragraphsFromEditorText(story: Story, text: string): Paragraph[] {
  const lines = editorLines(text);
  const trimmed = lines.length === 0 ? [""] : lines;
  const lastExisting = story.paragraphs[story.paragraphs.length - 1];

  return trimmed.map((line, index) => {
    const existing = story.paragraphs[index];
    if (existing !== undefined) {
      const runs =
        existing.runs.length === 0
          ? [{ text: line }]
          : existing.runs.map((run, runIndex) => ({
              ...run,
              text: runIndex === 0 ? line : "",
            }));
      return { ...existing, runs };
    }
    return {
      ...blockFormatting(lastExisting),
      id: freeParagraphId(story, `${story.id}-p${index + 1}`),
      runs: [{ text: line }],
    };
  });
}

/** True when `text` would produce exactly the story's current content (used to skip no-op edits). */
export function isUnchangedText(story: Story, text: string): boolean {
  return storyEditorText(story) === text.replace(/\r\n?/g, "\n");
}
