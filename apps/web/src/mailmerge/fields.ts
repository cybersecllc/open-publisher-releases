/**
 * Field-panel helpers: the CSV/document diff the panel warns about, and click-to-insert tokens.
 *
 * Nothing here touches React or the store. `diffFields` is a set operation over the manifest's
 * names and the CSV headers; `insertMergeToken` returns a new `Story` (never mutates) with
 * `{{Field}}` inserted at a caret or appended to the story's last paragraph.
 */
import {
  bindFields,
  type Document,
  type PageObject,
  type Paragraph,
  type Story,
  type TextRun,
} from "@opub/core";

/** Fields present on one side of the merge but not the other. */
export interface FieldDiff {
  /** CSV headers the document never uses: the column would be imported and ignored. */
  readonly csvOnly: readonly string[];
  /** Document fields the CSV has no column for: the record would leave the token unbound. */
  readonly documentOnly: readonly string[];
  /** Fields both sides agree on. */
  readonly matched: readonly string[];
}

/**
 * Compares the document's merge fields with the CSV headers, preserving input order.
 *
 * Duplicate names are ignored on both sides; comparison is exact and case-sensitive, because the
 * engine binds `{{Name}}` by exact own-property lookup.
 */
export function diffFields(
  documentFields: readonly string[],
  csvHeaders: readonly string[],
): FieldDiff {
  const documentSet = new Set(documentFields);
  const csvSet = new Set(csvHeaders);
  return {
    csvOnly: csvHeaders.filter((name) => !documentSet.has(name)),
    documentOnly: documentFields.filter((name) => !csvSet.has(name)),
    matched: documentFields.filter((name) => csvSet.has(name)),
  };
}

/** Where to insert a token inside a story: a paragraph and an offset into its joined run text. */
export interface TextCaret {
  readonly paragraphId: string;
  readonly offset: number;
}

/** `{{Name}}`, with the name trimmed. Throws on an empty name or a brace inside it. */
export function mergeToken(field: string): string {
  const name = field.trim();
  if (name === "" || name.includes("{") || name.includes("}")) {
    throw new Error(`“${field}” is not a usable merge field name.`);
  }
  return `{{${name}}}`;
}

/** How one imported CSV column is offered in the panel's column list. */
export interface CsvColumnChip {
  /** The CSV header exactly as the engine parsed it. */
  readonly header: string;
  /** The exact text a click inserts, `{{header}}`. */
  readonly token: string;
  /** False for a column whose name is a token the layout engine owns. */
  readonly insertable: boolean;
  /** Why the chip cannot be clicked, when it cannot. */
  readonly reason?: string;
}

/**
 * Decides whether an imported CSV column can be inserted as a merge field.
 *
 * `{{pageNumber}}` and `{{pageCount}}` are reserved for the paginator: layout substitutes them
 * from the page's own context, so a CSV column of that name never binds. Inserting one from the
 * column list would put a page number where the user expected their data — the list therefore
 * offers such a column as a disabled chip with the reason spelled out, rather than letting a CSV
 * column shadow the pager.
 *
 * Reserved-ness is asked of the merge engine instead of being re-listed here, so the panel and
 * `listMergeFields`/`bindFields` cannot drift: binding a probe record substitutes a real column
 * (to its value, `""`) and leaves a reserved token exactly as written.
 */
export function csvColumnChip(header: string): CsvColumnChip {
  const token = mergeToken(header);
  const probe = bindFields(token, { [header]: "" });
  if (probe.text !== token) return { header, token, insertable: true };
  return {
    header,
    token,
    insertable: false,
    reason: `${token} is filled in by page layout, not by a CSV record — importing a column of that name cannot bind it.`,
  };
}

/** Splits one run at `offset` and drops the token between the halves, keeping run formatting. */
function splitRunAtOffset(run: TextRun, offset: number, token: string): TextRun[] {
  const before = run.text.slice(0, offset);
  const after = run.text.slice(offset);
  return [
    ...(before === "" ? [] : [{ ...run, text: before }]),
    { ...run, text: token },
    ...(after === "" ? [] : [{ ...run, text: after }]),
  ];
}

function insertIntoParagraph(paragraph: Paragraph, offset: number, token: string): Paragraph {
  const total = paragraph.runs.reduce((sum, run) => sum + run.text.length, 0);
  const target = Math.max(0, Math.min(offset, total));

  // Empty paragraph: the token becomes the only run, inheriting nothing.
  if (paragraph.runs.length === 0) {
    return { ...paragraph, runs: [{ text: token }] };
  }

  const runs: TextRun[] = [];
  let cursor = 0;
  let inserted = false;
  for (const run of paragraph.runs) {
    const runEnd = cursor + run.text.length;
    if (!inserted && target <= runEnd) {
      runs.push(...splitRunAtOffset(run, target - cursor, token));
      inserted = true;
    } else {
      runs.push(run);
    }
    cursor = runEnd;
  }
  if (!inserted) {
    const last = runs.pop();
    runs.push(
      ...(last === undefined ? [{ text: token }] : [{ ...last, text: `${last.text}${token}` }]),
    );
  }
  return { ...paragraph, runs };
}

/**
 * Returns a copy of `story` with `{{field}}` inserted at `caret`, or appended to the story's last
 * paragraph when no caret is given.
 *
 * Run styling survives: the token is a new run cloned from the run it splits (or from the last run
 * when appending), so a bold field stays bold. The input story and its paragraphs are not mutated.
 */
export function insertMergeToken(story: Story, field: string, caret?: TextCaret | null): Story {
  const token = mergeToken(field);
  const paragraphs = story.paragraphs;
  if (paragraphs.length === 0) {
    return { ...story, paragraphs: [{ id: `${story.id}-p1`, runs: [{ text: token }] }] };
  }

  if (caret !== undefined && caret !== null) {
    const index = paragraphs.findIndex((paragraph) => paragraph.id === caret.paragraphId);
    if (index !== -1) {
      return {
        ...story,
        paragraphs: paragraphs.map((paragraph, paragraphIndex) =>
          paragraphIndex === index
            ? insertIntoParagraph(paragraph, caret.offset, token)
            : paragraph,
        ),
      };
    }
  }

  const lastIndex = paragraphs.length - 1;
  const last = paragraphs[lastIndex];
  if (last === undefined) return story;
  return {
    ...story,
    paragraphs: paragraphs.map((paragraph, index) =>
      index === lastIndex
        ? insertIntoParagraph(paragraph, Number.MAX_SAFE_INTEGER, token)
        : paragraph,
    ),
  };
}

/** Finds a top-level text frame by id, descending into groups. */
function findTextFrame(objects: readonly PageObject[], id: string): PageObject | undefined {
  for (const object of objects) {
    if (object.id === id && object.type === "text") return object;
    if (object.type === "group") {
      const child = findTextFrame(object.children, id);
      if (child !== undefined) return child;
    }
  }
  return undefined;
}

/**
 * The story a field click should edit: the story of the single selected text frame on the active
 * page, or `null` when the selection is empty, multiple, or not a text frame.
 *
 * Multi-selection is deliberately refused — inserting into an arbitrary one of several frames is
 * a guess, and a guess here silently edits the wrong story.
 */
export function insertionTargetStoryId(
  document: Document,
  pageIndex: number,
  selectedObjectIds: readonly string[],
): string | null {
  if (selectedObjectIds.length !== 1) return null;
  const page = document.pages[pageIndex];
  if (page === undefined) return null;
  const id = selectedObjectIds[0];
  if (id === undefined) return null;
  const object = findTextFrame(page.objects, id);
  if (object === undefined || object.type !== "text") return null;
  return object.storyId;
}
