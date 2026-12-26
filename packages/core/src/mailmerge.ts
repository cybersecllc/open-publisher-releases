/**
 * Mail merge (issue #36, engine slice) — CSV import, `{{Field}}` binding, per-record document
 * expansion and the merge-field manifest the preview UI reads.
 *
 * Four pure operations, each usable on its own:
 *
 *   - `parseCsv(text)` — RFC 4180 import into `{ headers, rows }`. Quoted fields, embedded
 *     commas, CRLF and LF row terminators (and lone CR), `""` escapes, quoted fields containing
 *     newlines (normalised to `\n`), and a leading UTF-8 BOM are all handled. Malformed input is
 *     rejected with a `CsvError` whose `code` and `row` (1-based, header = row 1) name the problem.
 *   - `bindFields(text, record)` — resolves `{{Field}}` tokens against one record. Unknown
 *     fields produce a warning and stay in the output as written; nothing throws.
 *   - `expandDocument(doc, table)` — one `Document` per record with the story text bound, ids
 *     suffixed deterministically (`<id>-r1`, `<id>-r2`, …) and no mutation of `doc`.
 *   - `listMergeFields(doc)` — the fields the document uses, for the panel's field list.
 *
 * ## Token grammar
 *
 * A field token is `{{Name}}`. `Name` is everything between the braces, trimmed of surrounding
 * whitespace, and must not itself contain `{` or `}`; an empty name or a nested brace is not a
 * token (the text is left alone). Binding looks names up as own properties of the record, so a
 * header literally named `constructor` or `__proto__` can never resolve through the prototype.
 *
 * **Reserved layout tokens:** `{{pageNumber}}` and `{{pageCount}}` are owned by the paginator
 * (`@opub/layout`). They are never listed as merge fields, never substituted and never reported as
 * unknown, so a CSV column named `pageNumber` cannot shadow the real page number and a master-page
 * footer does not raise a false "unknown field" warning. The token is left exactly as authored and
 * expanded at layout time.
 *
 * **Escaping:** `{{{{` renders a literal `{{` in the output and is consumed as one unit, so
 * `{{{{FirstName}}` yields `{{FirstName}}` and never binds. There is no escape for `}}`; a bare
 * `}}` is already literal because tokens need the opening pair.
 *
 * ## Blank-field paragraph suppression
 *
 * A paragraph whose only content is merge fields and separators is dropped from a record's
 * document when every field on it resolves to empty (or whitespace-only) for that record — the
 * missing "Address 2" line disappears instead of printing an empty line, and with it the
 * paragraph's `spaceBeforePt`/`spaceAfterPt`. "Separators" are whitespace and `,` `.` `;` `:`
 * `-` `/` `|`; any other literal character counts as authored content and keeps the line.
 *
 * The paragraph must contain at least one merge field, and the whole line must qualify: a line
 * that keeps one non-empty field, carries an unknown field (which stays literal and warns), a
 * reserved layout token (`{{pageNumber}}`/`{{pageCount}}` resolve later, so the line is not known
 * to be empty), or a `{{{{` escape is always kept. Suppression applies to whole paragraphs only —
 * a run is never removed on its own — and is on by default; `expandDocument`'s
 * `suppressBlankParagraphs: false` keeps every paragraph with empty fields substituted in place.
 *
 * ## Record selection
 *
 * `expandDocument` expands every row by default. `recordNumbers` narrows that to a 1-based
 * selection (a range or a hand-picked set), expanded in the order given; each document keeps the
 * `-r<record number>` suffix of its source row, so exporting records 2–4 of 5 yields `-r2`, `-r3`,
 * `-r4` and their warnings still report the source `recordIndex`. A number outside `1..rows.length`,
 * a non-integer or a repeat throws a `RangeError` — a duplicate would otherwise produce duplicate
 * ids. An empty selection is valid and yields no documents.
 *
 * ## Where binding happens
 *
 * Only story run text is bound (the text the user types into a text frame). Asset ids, object ids,
 * names, geometry, style ids and table-cell text are never scanned, so a document cannot be made to
 * reference a different asset by naming a CSV column the same as an asset id. Tokens may straddle
 * run boundaries: the paragraph's runs are joined for scanning and the substituted text lands in
 * the run that owns the token's opening `{{`, with the surrounding runs keeping their formatting.
 *
 * ## Determinism
 *
 * Expansion is a pure function of `(doc, table)`. Ids are `${id}${suffix}` with the default suffix
 * `-r<record number>` (1-based, so the first record's page `pg-front` becomes `pg-front-r1`), and
 * every reference (story ids on frames, frame links, master page ids) is rewritten through the same
 * mapping. The renamed story and master-page maps are built fresh rather than by deleting and
 * re-inserting keys, so a source id that already ends in the suffix (`story` alongside `story-r1`)
 * cannot clobber another record's entry — each input id maps to exactly one output id. Expanding
 * twice therefore produces byte-identical documents, which is what makes merged exports
 * reproducible. `mailMerge` is stripped from the expanded documents so a merged record cannot be
 * re-expanded by accident.
 *
 * Browser-safe: no DOM, no `node:` imports. Uses `structuredClone`, which ships in every target
 * runtime (Node 22+, evergreen browsers).
 */
import type { Document, MasterPage, PageObject, Paragraph, Story, TextRun } from "./schema.js";

// ---------------------------------------------------------------------------------------------
// CSV import
// ---------------------------------------------------------------------------------------------

/** One data row, keyed by header name. Values are always strings; a missing cell is `""`. */
export type MailMergeRecord = Readonly<Record<string, string>>;

/** The parsed table. `headers` is the trimmed header row; `rows` excludes it. */
export interface CsvTable {
  readonly headers: readonly string[];
  readonly rows: readonly MailMergeRecord[];
}

/** Stable reasons a CSV is refused. */
export type CsvErrorCode =
  "empty-header" | "duplicate-header" | "ragged-row" | "unterminated-quote";

/**
 * Thrown for malformed CSV. `row` is the 1-based logical CSV row number, header included
 * (the header is row 1, the first data row is row 2); it is `undefined` only when the problem
 * cannot be attributed to a row.
 */
export class CsvError extends Error {
  readonly code: CsvErrorCode;
  readonly row: number | undefined;

  constructor(code: CsvErrorCode, message: string, row?: number) {
    super(message);
    this.name = "CsvError";
    this.code = code;
    this.row = row;
  }
}

/**
 * Splits delimited text into raw rows of fields, RFC 4180 style.
 *
 * The scanner is a single pass with two states. Inside quotes every character is content except
 * `""` (an escaped quote) and the closing quote, which means embedded delimiters and quotes survive
 * verbatim. Line breaks inside a quoted cell are normalised to `\n` — CRLF and a lone CR each
 * become one `\n` — because downstream layout only breaks lines on `\n`, so a Windows/Excel export
 * would otherwise leak `\r` into the text. Outside quotes, `delimiter` ends a field and CR, LF or
 * CRLF ends a row (as a record separator). A quote only opens a quoted field
 * when it is the first character of that field; a quote appearing mid-field is kept as text so a
 * sloppy export (`He said "hi"`) does not lose characters.
 *
 * A trailing line terminator does not produce a phantom empty row, but a final row without one is
 * still emitted (`a,b\nc,d` → two rows).
 *
 * Exported for table paste (#490): a spreadsheet paste is the same scan with `\t` as the delimiter,
 * but without `parseCsv`'s header and rectangle rules, which a pasted block must not be held to.
 */
export function parseCsvRows(source: string, delimiter: string = ","): string[][] {
  const text = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quotedField = false;
  let inQuotes = false;
  let index = 0;

  while (index < text.length) {
    const char = text.charAt(index);
    if (inQuotes) {
      if (char === '"') {
        if (text.charAt(index + 1) === '"') {
          field += '"';
          index += 2;
          continue;
        }
        inQuotes = false;
        index += 1;
        continue;
      }
      if (char === "\r") {
        // Quoted CRLF and a lone CR both become one LF: layout breaks lines on `\n` only.
        field += "\n";
        index += text.charAt(index + 1) === "\n" ? 2 : 1;
        continue;
      }
      field += char;
      index += 1;
      continue;
    }

    if (char === '"' && field === "" && !quotedField) {
      inQuotes = true;
      quotedField = true;
      index += 1;
      continue;
    }
    if (char === delimiter) {
      row.push(field);
      field = "";
      quotedField = false;
      index += 1;
      continue;
    }
    if (char === "\r" || char === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      quotedField = false;
      index += char === "\r" && text.charAt(index + 1) === "\n" ? 2 : 1;
      continue;
    }
    field += char;
    index += 1;
  }

  if (inQuotes) {
    const rowNumber = rows.length + 1;
    throw new CsvError(
      "unterminated-quote",
      `row ${rowNumber}: a quoted field is never closed`,
      rowNumber,
    );
  }
  if (quotedField || field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/**
 * Parses mail-merge CSV text into headers and records.
 *
 * Header names are trimmed (so `First, Last` yields `First`/`Last`) and must be unique and
 * non-blank; values are kept byte-for-byte. Every row must have exactly as many columns as the
 * header, otherwise the import fails with `ragged-row` naming the row — silently padding or
 * truncating would attach values to the wrong fields.
 */
export function parseCsv(source: string): CsvTable {
  const raw = parseCsvRows(source);
  const headerRow = raw[0];
  if (headerRow === undefined || headerRow.every((name) => name.trim() === "")) {
    throw new CsvError(
      "empty-header",
      "the header row is empty; a mail-merge CSV needs column names",
      1,
    );
  }

  const headers = headerRow.map((name) => name.trim());
  const seen = new Set<string>();
  for (let column = 0; column < headers.length; column += 1) {
    const name = headers[column];
    if (name === undefined || name === "") {
      throw new CsvError(
        "empty-header",
        `the header row has a blank column name in column ${column + 1}`,
        1,
      );
    }
    if (seen.has(name)) {
      throw new CsvError("duplicate-header", `duplicate header "${name}"`, 1);
    }
    seen.add(name);
  }

  const records: MailMergeRecord[] = [];
  for (let index = 1; index < raw.length; index += 1) {
    const row = raw[index];
    if (row === undefined) continue;
    const rowNumber = index + 1;
    if (row.length !== headers.length) {
      throw new CsvError(
        "ragged-row",
        `row ${rowNumber}: the header has ${headers.length} columns but this row has ${row.length}`,
        rowNumber,
      );
    }
    records.push(Object.fromEntries(headers.map((name, column) => [name, row[column] ?? ""])));
  }

  return { headers, rows: records };
}

// ---------------------------------------------------------------------------------------------
// Tokenizing and binding
// ---------------------------------------------------------------------------------------------

/** Why a binding did not fully resolve. Warnings are reported, never thrown. */
export type MergeWarningCode = "unknown-field" | "unterminated-token";

/** One non-fatal problem found while binding a record (or listing fields). */
export interface MergeWarning {
  readonly code: MergeWarningCode;
  /** Human-readable explanation, safe to show in the editor's problem panel. */
  readonly message: string;
  /** The field name the token asked for, when the warning is about a field. */
  readonly field?: string;
  /** Zero-based record index, when the warning came from `expandDocument`. */
  readonly recordIndex?: number;
  readonly storyId?: string;
  readonly paragraphId?: string;
}

/** Result of binding one string. `warnings` is freshly built on every call. */
export interface BindFieldsResult {
  readonly text: string;
  readonly warnings: readonly MergeWarning[];
}

/**
 * Tokens owned by the paginator, not by a record. They are resolved during layout from the page
 * context, so merging must leave them untouched: substituting would let a CSV column shadow the
 * page number, and warning would flag every master-page footer as a missing field.
 */
const RESERVED_LAYOUT_FIELDS: ReadonlySet<string> = new Set(["pageNumber", "pageCount"]);

/** True when `name` is a layout token the paginator owns. */
function isReservedLayoutField(name: string): boolean {
  return RESERVED_LAYOUT_FIELDS.has(name);
}

interface ScanToken {
  readonly kind: "literal" | "escape" | "field";
  /** Offsets into the scanned text, `[start, end)`. */
  readonly start: number;
  readonly end: number;
  /** Present only on `field` tokens: the trimmed field name. */
  readonly field?: string;
}

interface ScanResult {
  readonly tokens: readonly ScanToken[];
  /** Offset of a `{{` with no closing `}}` after it, if any. */
  readonly unterminatedAt: number | null;
}

/**
 * Splits text into literal runs, `{{{{` escapes and `{{Field}}` tokens.
 *
 * Scanning stops at the first unterminated `{{` (there can be no token after it without a `}}`),
 * returning the offset so the caller can warn and keep the remainder literal.
 */
function scanTokens(text: string): ScanResult {
  const tokens: ScanToken[] = [];
  let literalStart = 0;
  let index = 0;

  const flushLiteral = (end: number): void => {
    if (end > literalStart) tokens.push({ kind: "literal", start: literalStart, end });
  };

  while (index < text.length) {
    if (text.startsWith("{{{{", index)) {
      flushLiteral(index);
      tokens.push({ kind: "escape", start: index, end: index + 4 });
      index += 4;
      literalStart = index;
      continue;
    }
    if (text.startsWith("{{", index)) {
      const close = text.indexOf("}}", index + 2);
      if (close === -1) {
        flushLiteral(index);
        return { tokens, unterminatedAt: index };
      }
      const inner = text.slice(index + 2, close);
      const name = inner.trim();
      if (name !== "" && !inner.includes("{") && !inner.includes("}")) {
        flushLiteral(index);
        tokens.push({ kind: "field", start: index, end: close + 2, field: name });
        index = close + 2;
        literalStart = index;
        continue;
      }
    }
    index += 1;
  }

  flushLiteral(text.length);
  return { tokens, unterminatedAt: null };
}

interface Replacement {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

interface WarningContext {
  readonly recordIndex?: number;
  readonly storyId?: string;
  readonly paragraphId?: string;
}

/**
 * Turns the non-literal tokens of `text` into replacement spans. Unknown fields are reported and
 * left out of the replacement list, so their raw token text survives unchanged.
 */
function resolveReplacements(
  record: MailMergeRecord,
  warnings: MergeWarning[],
  context: WarningContext,
  tokens: readonly ScanToken[],
  unterminatedAt: number | null,
): Replacement[] {
  const replacements: Replacement[] = [];
  for (const token of tokens) {
    if (token.kind === "literal") continue;
    if (token.kind === "escape") {
      replacements.push({ start: token.start, end: token.end, text: "{{" });
      continue;
    }
    const name = token.field ?? "";
    // Reserved layout tokens are neither substituted nor warned about: they stay for the paginator.
    if (isReservedLayoutField(name)) continue;
    const value = Object.prototype.hasOwnProperty.call(record, name) ? record[name] : undefined;
    if (value === undefined) {
      warnings.push({
        code: "unknown-field",
        field: name,
        message: `unknown merge field "{{${name}}}"; the token is left as written`,
        ...context,
      });
      continue;
    }
    replacements.push({ start: token.start, end: token.end, text: value });
  }

  if (unterminatedAt !== null) {
    warnings.push({
      code: "unterminated-token",
      message: `unterminated "{{" at offset ${unterminatedAt}; the text after it is left as written`,
      ...context,
    });
  }
  return replacements;
}

/**
 * Resolves `{{Field}}` tokens in one string against one record.
 *
 * Unknown fields are warnings, not errors: the token stays in `text` so the user sees exactly
 * which field is missing, and the returned `warnings` names it. `{{{{` anywhere in the input
 * becomes a literal `{{` in the output.
 */
export function bindFields(text: string, record: MailMergeRecord): BindFieldsResult {
  const warnings: MergeWarning[] = [];
  const { tokens, unterminatedAt } = scanTokens(text);
  const replacements = resolveReplacements(record, warnings, {}, tokens, unterminatedAt);

  let output = "";
  let cursor = 0;
  for (const replacement of replacements) {
    output += text.slice(cursor, replacement.start);
    output += replacement.text;
    cursor = replacement.end;
  }
  output += text.slice(cursor);
  return { text: output, warnings };
}

/** Result of binding one paragraph. `paragraph` is the input object when nothing changed. */
export interface BindParagraphResult {
  readonly paragraph: Paragraph;
  readonly warnings: readonly MergeWarning[];
}

/**
 * Resolves `{{Field}}` tokens in one paragraph against one record, keeping run formatting.
 *
 * This is `bindFields` applied to a whole paragraph: tokens may straddle run boundaries, the
 * substituted text lands in the run that owns the token's opening `{{`, and a paragraph with no
 * tokens (or no known field) is returned as the same object. Blank-field paragraph suppression is
 * a per-record expansion concern and stays in `expandDocument`; callers that want it there use
 * `expandDocument` instead.
 */
export function bindParagraph(paragraph: Paragraph, record: MailMergeRecord): BindParagraphResult {
  const full = paragraph.runs.map((run) => run.text).join("");
  if (!full.includes("{{")) return { paragraph, warnings: [] };

  const warnings: MergeWarning[] = [];
  const { tokens, unterminatedAt } = scanTokens(full);
  const replacements = resolveReplacements(record, warnings, {}, tokens, unterminatedAt);
  if (replacements.length === 0) return { paragraph, warnings };
  return {
    paragraph: { ...paragraph, runs: applyReplacements(full, paragraph.runs, replacements) },
    warnings,
  };
}

/**
 * Applies replacement spans (computed over the paragraph's joined run text) to the individual
 * runs. Substituted text is emitted in the run that owns the token's opening brace; text from a
 * token that straddles a run boundary is dropped from the later runs, so joining the returned
 * runs always equals the bound paragraph.
 */
function applyReplacements(
  full: string,
  runs: readonly TextRun[],
  replacements: readonly Replacement[],
): TextRun[] {
  const output: TextRun[] = [];
  let runStart = 0;

  for (const run of runs) {
    const runEnd = runStart + run.text.length;
    let text = "";
    let position = runStart;

    for (const replacement of replacements) {
      if (replacement.end <= runStart || replacement.start >= runEnd) continue;
      const localStart = Math.max(replacement.start, runStart);
      const localEnd = Math.min(replacement.end, runEnd);
      if (localStart > position) text += full.slice(position, localStart);
      if (replacement.start >= runStart && replacement.start < runEnd) text += replacement.text;
      position = Math.max(position, localEnd);
    }

    if (position < runEnd) text += full.slice(position, runEnd);
    output.push(text === run.text ? run : { ...run, text });
    runStart = runEnd;
  }
  return output;
}

/**
 * The literal characters a blank-field line may still carry: whitespace and punctuation used as
 * separators between fields (`{{City}}, {{State}}`). Anything else is authored text.
 */
const BLANK_LINE_SEPARATORS = /^[\s.,;:\-/|]*$/;

/**
 * True when the paragraph is a merge-only line that binds to nothing in this record.
 *
 * The paragraph must contain at least one field, every field on it must be a known, empty value,
 * and every literal character between the tokens must be a separator. Unknown fields, reserved
 * layout tokens and `{{{{` escapes keep the line, because their final text is not known here.
 */
function isBlankAfterBinding(
  full: string,
  tokens: readonly ScanToken[],
  record: MailMergeRecord,
): boolean {
  let sawField = false;
  let literal = "";

  for (const token of tokens) {
    if (token.kind === "literal") {
      literal += full.slice(token.start, token.end);
      continue;
    }
    if (token.kind === "escape") return false;
    const name = token.field ?? "";
    if (isReservedLayoutField(name)) return false;
    if (!Object.prototype.hasOwnProperty.call(record, name)) return false;
    if ((record[name] ?? "").trim() !== "") return false;
    sawField = true;
  }

  return sawField && BLANK_LINE_SEPARATORS.test(literal);
}

/**
 * Binds every paragraph of a story, returning fresh paragraph objects.
 *
 * Paragraphs that are blank after binding are dropped when `suppressBlankParagraphs` is on
 * (see the module docs); a story can therefore end up with no paragraphs, which layouts as an
 * empty text frame.
 */
function bindStory(
  story: Story,
  record: MailMergeRecord,
  storyId: string,
  recordIndex: number,
  warnings: MergeWarning[],
  suppressBlankParagraphs: boolean,
): Story {
  const paragraphs: Paragraph[] = [];
  for (const paragraph of story.paragraphs) {
    const full = paragraph.runs.map((run) => run.text).join("");
    if (!full.includes("{{")) {
      paragraphs.push(paragraph);
      continue;
    }

    const { tokens, unterminatedAt } = scanTokens(full);
    if (suppressBlankParagraphs && isBlankAfterBinding(full, tokens, record)) continue;

    const replacements = resolveReplacements(
      record,
      warnings,
      { recordIndex, storyId, paragraphId: paragraph.id },
      tokens,
      unterminatedAt,
    );
    paragraphs.push(
      replacements.length === 0
        ? paragraph
        : { ...paragraph, runs: applyReplacements(full, paragraph.runs, replacements) },
    );
  }
  return { ...story, paragraphs };
}

// ---------------------------------------------------------------------------------------------
// Field manifest
// ---------------------------------------------------------------------------------------------

/** One merge field used by a document. */
export interface MergeField {
  readonly name: string;
  /** Total tokens in the document, across every story and paragraph. */
  readonly occurrences: number;
  /** Story ids where the field appears, in first-appearance order. */
  readonly storyIds: readonly string[];
  /** Paragraph ids where the field appears, in first-appearance order. */
  readonly paragraphIds: readonly string[];
}

/** What the merge panel shows: every field the document binds, in first-appearance order. */
export interface MergeFieldManifest {
  readonly fields: readonly MergeField[];
  /** Convenience mirror of `fields.map((field) => field.name)`. */
  readonly names: readonly string[];
}

/**
 * Lists the `{{Field}}` tokens present in the document's story text — the same scan binding uses,
 * so escaped `{{{{` is not reported and tokens straddling runs are found. Table-cell text is not
 * scanned (binding does not touch it in this slice). Reserved layout tokens (`{{pageNumber}}`,
 * `{{pageCount}}`) are omitted: they are not record fields and cannot be supplied by a CSV.
 */
export function listMergeFields(doc: Document): MergeFieldManifest {
  const found = new Map<
    string,
    { name: string; occurrences: number; storyIds: string[]; paragraphIds: string[] }
  >();

  for (const [storyId, story] of Object.entries(doc.stories)) {
    for (const paragraph of story.paragraphs) {
      const full = paragraph.runs.map((run) => run.text).join("");
      if (!full.includes("{{")) continue;
      for (const token of scanTokens(full).tokens) {
        if (token.kind !== "field" || token.field === undefined) continue;
        const name = token.field;
        if (isReservedLayoutField(name)) continue;
        let entry = found.get(name);
        if (entry === undefined) {
          entry = { name, occurrences: 0, storyIds: [], paragraphIds: [] };
          found.set(name, entry);
        }
        entry.occurrences += 1;
        if (!entry.storyIds.includes(storyId)) entry.storyIds.push(storyId);
        if (!entry.paragraphIds.includes(paragraph.id)) entry.paragraphIds.push(paragraph.id);
      }
    }
  }

  const fields = [...found.values()];
  return { fields, names: fields.map((field) => field.name) };
}

// ---------------------------------------------------------------------------------------------
// Record expansion
// ---------------------------------------------------------------------------------------------

/** Options for `expandDocument`. */
export interface ExpandOptions {
  /**
   * Suffix appended to every id in a record's document. Defaults to `-r<record number>` (1-based).
   * Must be unique per index — duplicate suffixes produce duplicate ids.
   */
  readonly idSuffix?: (recordIndex: number) => string;
  /**
   * 1-based record numbers to expand, in the order given (a range or a hand-picked set). Omit to
   * expand every row. Each document keeps the suffix of its source row, so a subset of records
   * 2–4 of 5 is `-r2`, `-r3`, `-r4`. Out-of-range, non-integer or repeated numbers throw a
   * `RangeError`; an empty array yields no documents.
   */
  readonly recordNumbers?: readonly number[];
  /**
   * Drop paragraphs that are nothing but merge fields and separators when every field on them is
   * empty for a record (default `true`). Set to `false` to keep the paragraph and substitute the
   * empty values in place.
   */
  readonly suppressBlankParagraphs?: boolean;
}

/** One `Document` per record, plus every warning raised while binding them. */
export interface ExpandResult {
  readonly documents: readonly Document[];
  readonly warnings: readonly MergeWarning[];
}

const defaultIdSuffix = (recordIndex: number): string => `-r${recordIndex + 1}`;

function mapFrameId(
  id: string | null | undefined,
  ids: ReadonlyMap<string, string>,
): string | null | undefined {
  if (id === null || id === undefined) return id;
  return ids.get(id) ?? id;
}

/** Rewrites one page object's id and its references, recursing into groups. */
function expandObject(
  object: PageObject,
  suffix: string,
  storyIds: ReadonlyMap<string, string>,
  objectIds: ReadonlyMap<string, string>,
): PageObject {
  const copy = structuredClone(object);
  copy.id = `${object.id}${suffix}`;

  if (copy.type === "text") {
    copy.storyId = storyIds.get(copy.storyId) ?? copy.storyId;
    copy.prevFrameId = mapFrameId(copy.prevFrameId, objectIds);
    copy.nextFrameId = mapFrameId(copy.nextFrameId, objectIds);
  } else if (copy.type === "group") {
    copy.children = copy.children.map((child) => expandObject(child, suffix, storyIds, objectIds));
  }
  return copy;
}

/** Records every object id (including group children) so frame links can be mapped. */
function collectObjectIds(
  objects: readonly PageObject[],
  ids: Map<string, string>,
  suffix: string,
): void {
  for (const object of objects) {
    ids.set(object.id, `${object.id}${suffix}`);
    if (object.type === "group") collectObjectIds(object.children, ids, suffix);
  }
}

/**
 * Resolves `recordNumbers` into `{ record, recordIndex }` pairs in the order requested.
 *
 * `recordIndex` is the 0-based source row, so ids, suffixes and warnings keep pointing at the row
 * the user picked even when only a subset is expanded.
 */
function selectRecords(
  rows: readonly MailMergeRecord[],
  recordNumbers: readonly number[] | undefined,
): { record: MailMergeRecord; recordIndex: number }[] {
  if (recordNumbers === undefined) {
    return rows.map((record, recordIndex) => ({ record, recordIndex }));
  }

  const seen = new Set<number>();
  return recordNumbers.map((number) => {
    if (!Number.isInteger(number) || number < 1 || number > rows.length) {
      throw new RangeError(
        `record number ${number} is outside 1..${rows.length}; the CSV has ${rows.length} records`,
      );
    }
    if (seen.has(number)) {
      throw new RangeError(`record number ${number} is selected more than once`);
    }
    seen.add(number);
    const recordIndex = number - 1;
    const record = rows[recordIndex];
    if (record === undefined) {
      throw new RangeError(`record number ${number} is outside 1..${rows.length}`);
    }
    return { record, recordIndex };
  });
}

/**
 * Expands a document into one document per record.
 *
 * Story run text is bound through `bindFields`, paragraphs that bind to nothing are dropped
 * (unless `suppressBlankParagraphs` is `false`), and every id — document, page, story, object,
 * guide, master page — is suffixed with `options.idSuffix` (default `-r1`, `-r2`, …).
 * `options.recordNumbers` restricts expansion to a 1-based selection. References follow through
 * the same maps, so expanded documents validate as standalone documents. Assets and their ids are
 * shared unchanged, and `mailMerge` is removed from each output. `doc` is never mutated; every
 * returned document is a fresh deep copy.
 */
export function expandDocument(
  doc: Document,
  table: CsvTable,
  options: ExpandOptions = {},
): ExpandResult {
  const idSuffix = options.idSuffix ?? defaultIdSuffix;
  const suppressBlankParagraphs = options.suppressBlankParagraphs ?? true;
  const warnings: MergeWarning[] = [];
  const documents = selectRecords(table.rows, options.recordNumbers).map(
    ({ record, recordIndex }) =>
      expandOne(doc, record, recordIndex, idSuffix(recordIndex), warnings, suppressBlankParagraphs),
  );
  return { documents, warnings };
}

function expandOne(
  doc: Document,
  record: MailMergeRecord,
  recordIndex: number,
  suffix: string,
  warnings: MergeWarning[],
  suppressBlankParagraphs: boolean,
): Document {
  const next = structuredClone(doc);
  next.id = `${doc.id}${suffix}`;
  delete next.mailMerge;

  const storyIds = new Map<string, string>();
  for (const storyId of Object.keys(next.stories)) storyIds.set(storyId, `${storyId}${suffix}`);
  const masterIds = new Map<string, string>();
  for (const masterId of Object.keys(next.masterPages)) {
    masterIds.set(masterId, `${masterId}${suffix}`);
  }
  const objectIds = new Map<string, string>();
  for (const page of next.pages) collectObjectIds(page.objects, objectIds, suffix);
  for (const master of Object.values(next.masterPages)) {
    collectObjectIds(master.objects, objectIds, suffix);
  }

  // Fresh maps, not delete-and-write on the clone: a suffixed id can equal another original id
  // (`story` and `story-r1` under the `-r1` suffix), and writing in place would overwrite it.
  const expandedStories: Record<string, Story> = {};
  for (const [storyId, story] of Object.entries(next.stories)) {
    const bound = bindStory(story, record, storyId, recordIndex, warnings, suppressBlankParagraphs);
    const nextId = storyIds.get(storyId) ?? `${storyId}${suffix}`;
    expandedStories[nextId] = {
      ...bound,
      id: nextId,
      paragraphs: bound.paragraphs.map((paragraph) => ({
        ...paragraph,
        id: `${paragraph.id}${suffix}`,
      })),
    };
  }
  next.stories = expandedStories;

  const expandedMasterPages: Record<string, MasterPage> = {};
  for (const [masterId, master] of Object.entries(next.masterPages)) {
    const nextId = masterIds.get(masterId) ?? `${masterId}${suffix}`;
    expandedMasterPages[nextId] = {
      ...master,
      id: nextId,
      objects: master.objects.map((object) => expandObject(object, suffix, storyIds, objectIds)),
    };
  }
  next.masterPages = expandedMasterPages;

  next.pages = next.pages.map((page) => {
    const masterPageId =
      page.masterPageId === null || page.masterPageId === undefined
        ? page.masterPageId
        : (masterIds.get(page.masterPageId) ?? page.masterPageId);
    return {
      ...page,
      id: `${page.id}${suffix}`,
      masterPageId,
      objects: page.objects.map((object) => expandObject(object, suffix, storyIds, objectIds)),
      guides: page.guides.map((guide) => ({ ...guide, id: `${guide.id}${suffix}` })),
    };
  });

  return next;
}
