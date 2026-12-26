/**
 * Import prose from Microsoft Word (`.docx`) and Markdown/plain text into a text frame (#489).
 *
 * The editor's text model is `Paragraph[]` (`schema.ts`): paragraphs of styled runs, with
 * `listType` for bullets and numbering. This module turns a foreign document into exactly that
 * shape and nothing more — it never measures, lays out or touches the document. The caller wraps
 * the result in ONE `UpdateText` command, so the whole import is a single undo step and the
 * existing command engine remains the only writer.
 *
 * Why this file reads `.docx` itself instead of trusting a library:
 *   - A `.docx` is a ZIP archive from an untrusted source. It is opened with `readOpubEntries`
 *     (`opub.ts`), the hardened reader the `.opub` container already uses: entry count is checked
 *     from the ZIP end-of-central-directory record, every declared uncompressed size is checked
 *     against the per-entry and archive-wide ceilings, and each DEFLATE stream is inflate-probed
 *     against the size it declared — all BEFORE content is parsed. There is deliberately no second
 *     ZIP implementation here to drift from those limits.
 *   - XML is parsed by a small, dependency-free tokenizer below. It never builds a DOM, never
 *     resolves external entities and refuses any document-type or entity declaration outright, so
 *     XXE and billion-laughs expansion are structurally impossible rather than merely disabled.
 *     `DOMParser` is not used, which also keeps the module pure and runnable under Vitest's node
 *     environment.
 *
 * Browser-safe and pure: `fflate` (through `opub.ts`) plus `TextDecoder`, both of which the
 * container layer already relies on. No `node:` imports, no DOM, no I/O.
 */
import { OpubError, readOpubEntries } from "./opub.js";
import type { Paragraph, TextRun } from "./schema.js";

/** Compressed input ceiling for a `.docx`, checked before the archive is opened. */
export const MAX_DOCX_FILE_BYTES = 64 * 1024 * 1024;

/** Longest inline style run this parser will emit before merging; guards against nothing-joins. */
export const MAX_IMPORTED_PARAGRAPHS = 20_000;

export interface ImportTextOptions {
  /**
   * Stable prefix for generated paragraph ids. The default (`imp`) is fine for a one-shot import;
   * callers that import repeatedly into one document may pass a unique prefix.
   */
  readonly paragraphIdPrefix?: string;
}

// ---------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------

function sizeLabel(bytes: number): string {
  return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MiB (${bytes} bytes)`;
}

/** A corrupt/unsupported archive is a plain-English "this file cannot be read" error. */
function unreadable(detail: string): OpubError {
  return new OpubError(
    "docx-unreadable",
    `This Word document could not be read: ${detail} Only the article text, bold/italic/underline and lists are imported; other Word content is ignored.`,
  );
}

/** A file or entry over the safety ceilings is refused before anything is inflated. */
function tooLarge(detail: string): OpubError {
  return new OpubError(
    "docx-too-large",
    `This Word document is too large to import: ${detail} Open Publisher refuses oversized archives instead of risking the editor.`,
  );
}

// ---------------------------------------------------------------------------------------------
// Minimal XML reader
// ---------------------------------------------------------------------------------------------

type XmlAttrs = Readonly<Record<string, string>>;

interface XmlHandlers {
  start(name: string, attrs: XmlAttrs, selfClosing: boolean): void;
  end(name: string): void;
  text(text: string): void;
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  lt: "<",
  gt: ">",
  amp: "&",
  quot: '"',
  apos: "'",
};

/** XML predefined and numeric references only — never a named entity from a DTD. */
function decodeXmlText(raw: string): string {
  if (!raw.includes("&")) return raw;
  let out = "";
  let cursor = 0;
  while (cursor < raw.length) {
    const amp = raw.indexOf("&", cursor);
    if (amp < 0) {
      out += raw.slice(cursor);
      break;
    }
    out += raw.slice(cursor, amp);
    const semi = raw.indexOf(";", amp);
    if (semi < 0) throw unreadable("it contains an unterminated XML entity.");
    const body = raw.slice(amp + 1, semi);
    if (body.startsWith("#")) {
      const code =
        body.startsWith("#x") || body.startsWith("#X")
          ? Number.parseInt(body.slice(2), 16)
          : Number.parseInt(body.slice(1), 10);
      if (!Number.isInteger(code) || code <= 0 || code > 0x10ffff) {
        throw unreadable("it contains an XML character reference outside Unicode.");
      }
      out += String.fromCodePoint(code);
    } else {
      const replacement = NAMED_ENTITIES[body];
      if (replacement === undefined) {
        throw unreadable(`it references the named entity "${body}", which is not expanded.`);
      }
      out += replacement;
    }
    cursor = semi + 1;
  }
  return out;
}

/** Local part of a prefixed XML name (`w:p` -> `p`). */
function localName(name: string): string {
  const colon = name.indexOf(":");
  return colon < 0 ? name : name.slice(colon + 1);
}

const ATTR = /([^\s=/<>]+)\s*=\s*("([^"]*)"|'([^']*)')/g;

function parseAttrs(raw: string): XmlAttrs {
  const attrs: Record<string, string> = Object.create(null) as Record<string, string>;
  ATTR.lastIndex = 0;
  for (let match = ATTR.exec(raw); match !== null; match = ATTR.exec(raw)) {
    const name = localName(match[1]!);
    // First occurrence wins, matching XML's duplicate-attribute error closely enough for a
    // document we are only reading formatting hints from.
    if (!Object.hasOwn(attrs, name)) attrs[name] = decodeXmlText(match[3] ?? match[4] ?? "");
  }
  return attrs;
}

/**
 * Walks `xml` and reports start/end/text events. Markup declarations other than comments and
 * CDATA are refused, which is what makes DOCTYPE-driven entity expansion impossible.
 */
function scanXml(xml: string, handlers: XmlHandlers): void {
  let cursor = 0;
  const length = xml.length;
  while (cursor < length) {
    const lt = xml.indexOf("<", cursor);
    if (lt < 0) {
      const tail = xml.slice(cursor);
      handlers.text(decodeXmlText(tail));
      return;
    }
    if (lt > cursor) {
      // Never trimmed: `<w:t> </w:t>` is a real space between two words.
      handlers.text(decodeXmlText(xml.slice(cursor, lt)));
    }
    if (xml.startsWith("<!--", lt)) {
      const close = xml.indexOf("-->", lt + 4);
      if (close < 0) throw unreadable("it contains an unterminated XML comment.");
      cursor = close + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", lt)) {
      const close = xml.indexOf("]]>", lt + 9);
      if (close < 0) throw unreadable("it contains an unterminated CDATA section.");
      const raw = xml.slice(lt + 9, close);
      if (raw !== "") handlers.text(raw);
      cursor = close + 3;
      continue;
    }
    if (xml.startsWith("<?", lt)) {
      const close = xml.indexOf("?>", lt + 2);
      if (close < 0) throw unreadable("it contains an unterminated processing instruction.");
      cursor = close + 2;
      continue;
    }
    if (xml.startsWith("<!", lt)) {
      // DOCTYPE, ELEMENT, ENTITY: never legitimate in `word/document.xml`, and the only place
      // entity expansion could be requested.
      throw unreadable(
        "it contains a document-type or entity declaration, which is never expanded.",
      );
    }
    if (xml.startsWith("</", lt)) {
      const close = xml.indexOf(">", lt + 2);
      if (close < 0) throw unreadable("it contains an unterminated closing tag.");
      handlers.end(localName(xml.slice(lt + 2, close).trim()));
      cursor = close + 1;
      continue;
    }
    // Start tag: scan to the closing angle bracket, skipping quoted attribute values.
    let index = lt + 1;
    let quote = "";
    for (; index < length; index += 1) {
      const ch = xml[index]!;
      if (quote !== "") {
        if (ch === quote) quote = "";
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === ">") break;
    }
    if (index >= length) throw unreadable("it contains an unterminated start tag.");
    let body = xml.slice(lt + 1, index).trim();
    let selfClosing = false;
    if (body.endsWith("/")) {
      selfClosing = true;
      body = body.slice(0, -1).trim();
    }
    const space = body.search(/\s/);
    const rawName = space < 0 ? body : body.slice(0, space);
    const attrs = space < 0 ? EMPTY_ATTRS : parseAttrs(body.slice(space + 1));
    handlers.start(localName(rawName), attrs, selfClosing);
    cursor = index + 1;
  }
}

const EMPTY_ATTRS: XmlAttrs = Object.freeze({});

// ---------------------------------------------------------------------------------------------
// Paragraph assembly helpers
// ---------------------------------------------------------------------------------------------

/** Deterministic, unique paragraph ids for one import. */
function idFactory(prefix: string): (index: number, text: string) => string {
  let hash = 0;
  return (index, text) => {
    for (let i = 0; i < text.length; i += 1) hash = (hash * 31 + text.charCodeAt(i)) | 0;
    return `${prefix}_${index}_${(hash >>> 0).toString(36)}`;
  };
}

function paragraphText(paragraph: Paragraph): string {
  return paragraph.runs.map((run) => run.text).join("");
}

/** Merges adjacent runs that resolve to identical formatting, and drops empty ones. */
function normalizeRuns(runs: readonly TextRun[]): TextRun[] {
  const out: TextRun[] = [];
  for (const run of runs) {
    if (run.text === "") continue;
    const previous = out[out.length - 1];
    if (previous !== undefined && sameFormatting(previous, run)) {
      out[out.length - 1] = { ...previous, text: previous.text + run.text };
      continue;
    }
    out.push({ ...run });
  }
  return out;
}

function sameFormatting(left: TextRun, right: TextRun): boolean {
  return (
    left.fontWeight === right.fontWeight &&
    left.italic === right.italic &&
    left.underline === right.underline &&
    left.strikethrough === right.strikethrough
  );
}

function finishParagraph(
  runs: readonly TextRun[],
  idFor: (index: number, text: string) => string,
  index: number,
  listType: Paragraph["listType"],
): Paragraph | null {
  const normalized = normalizeRuns(runs);
  if (normalized.length === 0) return null;
  const id = idFor(index, normalized.map((run) => run.text).join(""));
  const paragraph: Paragraph = { id, runs: normalized };
  if (listType !== undefined && listType !== "none") paragraph.listType = listType;
  return paragraph;
}

function guardParagraphCount(paragraphs: Paragraph[]): Paragraph[] {
  if (paragraphs.length > MAX_IMPORTED_PARAGRAPHS) {
    throw new OpubError(
      "docx-too-large",
      `This document contains more than ${MAX_IMPORTED_PARAGRAPHS} paragraphs — more than Open Publisher will import at once.`,
    );
  }
  return paragraphs;
}

// ---------------------------------------------------------------------------------------------
// .docx
// ---------------------------------------------------------------------------------------------

const DOCUMENT_ENTRY = "word/document.xml";
const NUMBERING_ENTRY = "word/numbering.xml";

/** True when the archive declares the WordprocessingML main namespace. */
function isWordprocessingArchive(entries: Record<string, Uint8Array>): boolean {
  return Object.keys(entries).some(
    (name) => name.startsWith("word/") || name === "[Content_Types].xml",
  );
}

function readEntryText(entries: Record<string, Uint8Array>, name: string): string | undefined {
  const bytes = entries[name];
  if (bytes === undefined) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  } catch {
    throw unreadable(`its "${name}" part is not valid UTF-8.`);
  }
}

/**
 * `numbering.xml` -> numbering-id -> list kind. Word stores the bullet/number distinction there,
 * not in `document.xml`: a paragraph only carries `numId`/`ilvl`.
 */
function readNumberingKinds(xml: string | undefined): Map<string, "bullet" | "numbered"> {
  const abstractToKind = new Map<string, "bullet" | "numbered">();
  const numToAbstract = new Map<string, string>();
  if (xml !== undefined) {
    let abstractId = "";
    let numId = "";
    let listLevel = "";
    scanXml(xml, {
      start(name, attrs) {
        if (name === "abstractNum") abstractId = attrs["abstractNumId"] ?? abstractId;
        else if (name === "num") numId = attrs["numId"] ?? numId;
        else if (name === "lvl") listLevel = attrs["ilvl"] ?? "";
        else if (name === "numFmt" && listLevel === "0" && abstractId !== "") {
          abstractToKind.set(abstractId, attrs["val"] === "bullet" ? "bullet" : "numbered");
        } else if (name === "abstractNumId" && numId !== "") {
          numToAbstract.set(numId, attrs["val"] ?? "");
        }
      },
      end(name) {
        if (name === "abstractNum") abstractId = "";
        else if (name === "num") numId = "";
        else if (name === "lvl") listLevel = "";
      },
      text() {
        /* numbering carries no direct text */
      },
    });
  }
  const kinds = new Map<string, "bullet" | "numbered">();
  for (const [id, abstract] of numToAbstract) {
    const kind = abstractToKind.get(abstract);
    if (kind !== undefined) kinds.set(id, kind);
  }
  return kinds;
}

function isOff(attrs: XmlAttrs): boolean {
  const value = attrs["val"];
  return value === "0" || value === "false" || value === "off";
}

/**
 * Converts `word/document.xml` into paragraphs. Runs keep bold/italic/underline; `w:numPr`
 * becomes `listType`, with bullet vs numbered resolved from `numbering.xml` when present.
 */
function parseDocumentXml(
  xml: string,
  kinds: Map<string, "bullet" | "numbered">,
  idFor: (index: number, text: string) => string,
): Paragraph[] {
  const paragraphs: Paragraph[] = [];
  let runs: TextRun[] = [];
  let run: Partial<TextRun> | null = null;
  let inRunProps = false;
  let inParagraph = false;
  let inParagraphProps = false;
  let inNumberingProps = false;
  let inText = false;
  let listKind: "bullet" | "numbered" | undefined;
  let headingStyle = false;
  let pendingText = "";

  const flushRun = () => {
    if (run !== null && pendingText !== "") {
      const next: TextRun = { ...run, text: pendingText };
      if (headingStyle && next.fontWeight === undefined) next.fontWeight = 700;
      runs.push(next);
    }
    run = null;
    pendingText = "";
  };

  const flushParagraph = () => {
    flushRun();
    const paragraph = finishParagraph(runs, idFor, paragraphs.length, listKind);
    if (paragraph !== null) paragraphs.push(paragraph);
    runs = [];
    listKind = undefined;
    headingStyle = false;
  };

  scanXml(xml, {
    start(name, attrs, selfClosing) {
      if (name === "p") {
        inParagraph = true;
        inParagraphProps = false;
        listKind = undefined;
        headingStyle = false;
        runs = [];
        return;
      }
      if (!inParagraph) return;
      if (name === "pPr") {
        inParagraphProps = !selfClosing;
        return;
      }
      if (inParagraphProps && name === "numPr") {
        inNumberingProps = !selfClosing;
        return;
      }
      if (inParagraphProps && !inNumberingProps && name === "pStyle") {
        headingStyle = /^heading/i.test(attrs["val"] ?? "");
        return;
      }
      if (inParagraphProps && inNumberingProps) {
        if (name === "numId") {
          const value = attrs["val"] ?? "0";
          listKind = value === "0" ? undefined : (kinds.get(value) ?? "bullet");
        }
        return;
      }
      if (name === "r") {
        flushRun();
        run = {};
        return;
      }
      if (run !== null && name === "rPr") {
        inRunProps = !selfClosing;
        return;
      }
      if (inRunProps) {
        if (name === "b") run!.fontWeight = isOff(attrs) || attrs["val"] === "none" ? 400 : 700;
        else if (name === "i") run!.italic = !isOff(attrs);
        else if (name === "u") run!.underline = !isOff(attrs) && attrs["val"] !== "none";
        return;
      }
      if (run !== null) {
        if (name === "t") {
          inText = !selfClosing;
        } else if (name === "tab") {
          pendingText += "\t";
        } else if (name === "br" || name === "cr") {
          pendingText += " ";
        }
      }
    },
    end(name) {
      if (name === "t") {
        inText = false;
        return;
      }
      if (name === "rPr") {
        inRunProps = false;
        return;
      }
      if (name === "r") {
        flushRun();
        return;
      }
      if (name === "numPr") {
        inNumberingProps = false;
        return;
      }
      if (name === "pPr") {
        inParagraphProps = false;
        return;
      }
      if (name === "p") {
        flushParagraph();
        inParagraph = false;
        inParagraphProps = false;
        inNumberingProps = false;
      }
    },
    text(text) {
      if (inText && run !== null) pendingText += text;
    },
  });
  return paragraphs;
}

/**
 * Reads a `.docx` archive into `Paragraph[]`, preserving paragraphs, bold/italic/underline and
 * bullet/numbered lists. Throws an `OpubError` with code `docx-unreadable` (corrupt or not a Word
 * document) or `docx-too-large` (over the archive limits), each with plain-English copy.
 */
export function importDocxToParagraphs(
  bytes: Uint8Array,
  options: ImportTextOptions = {},
): Paragraph[] {
  if (!(bytes instanceof Uint8Array)) {
    throw unreadable("the file content was not supplied as bytes.");
  }
  if (bytes.length === 0) throw unreadable("the file is empty.");
  if (bytes.length > MAX_DOCX_FILE_BYTES) {
    throw tooLarge(
      `the file is ${sizeLabel(bytes.length)}, over the ${sizeLabel(MAX_DOCX_FILE_BYTES)} import limit (MAX_DOCX_FILE_BYTES).`,
    );
  }

  let entries: Record<string, Uint8Array>;
  try {
    entries = readOpubEntries(bytes);
  } catch (err) {
    if (err instanceof OpubError) {
      if (
        err.code === "zip-too-large" ||
        err.code === "asset-too-large" ||
        err.code === "zip-too-many-entries"
      ) {
        throw tooLarge(err.message.replace(/\.opub/g, ".docx"));
      }
      throw unreadable(err.message.replace(/\.opub/g, ".docx"));
    }
    throw unreadable("its ZIP container could not be opened.");
  }
  if (!isWordprocessingArchive(entries)) {
    throw unreadable(`it is a ZIP archive but has no Word parts (expected "${DOCUMENT_ENTRY}").`);
  }
  const documentXml = readEntryText(entries, DOCUMENT_ENTRY);
  if (documentXml === undefined) {
    throw unreadable(`it has no "${DOCUMENT_ENTRY}" part, so there is no article text to import.`);
  }
  const kinds = readNumberingKinds(readEntryText(entries, NUMBERING_ENTRY));
  const paragraphs = parseDocumentXml(
    documentXml,
    kinds,
    idFactory(options.paragraphIdPrefix ?? "imp"),
  );
  if (paragraphs.length === 0) {
    throw unreadable(`"${DOCUMENT_ENTRY}" carries no readable WordprocessingML paragraphs.`);
  }
  return guardParagraphCount(paragraphs);
}

// ---------------------------------------------------------------------------------------------
// Markdown / plain text
// ---------------------------------------------------------------------------------------------

const HEADING = /^(#{1,6})\s+(.*)$/;
const BULLET_ITEM = /^\s{0,3}[-*+]\s+(.*)$/;
const NUMBERED_ITEM = /^\s{0,3}\d{1,9}[.)]\s+(.*)$/;
const THEMATIC_BREAK = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const FENCE = /^\s{0,3}(```+|~~~+)/;
const BLOCKQUOTE = /^\s{0,3}>\s?(.*)$/;

/**
 * Inline Markdown -> styled runs. Supports `**bold**` / `__bold__`, `*italic*` / `_italic_`,
 * `***both***`, backtick code spans (kept as plain text) and backslash escapes. Links keep their
 * label; images and HTML are dropped rather than rendered.
 */
function parseInline(text: string, base: Omit<TextRun, "text"> = {}): TextRun[] {
  const runs: TextRun[] = [];
  let buffer = "";
  let bold = false;
  let italic = false;

  const push = (force = false) => {
    if (buffer === "" && !force) return;
    const run: TextRun = { ...base, text: buffer };
    if (bold || base.fontWeight === 700) run.fontWeight = 700;
    if (italic || base.italic === true) run.italic = true;
    runs.push(run);
    buffer = "";
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === "\\" && i + 1 < text.length) {
      const next = text[i + 1]!;
      if ("\\`*_{}[]()#+-.!>".includes(next)) {
        buffer += next;
        i += 1;
        continue;
      }
      buffer += ch;
      continue;
    }
    if (ch === "`") {
      const close = text.indexOf("`", i + 1);
      if (close > i) {
        buffer += text.slice(i + 1, close);
        i = close;
        continue;
      }
      buffer += ch;
      continue;
    }
    if (ch === "[") {
      const close = text.indexOf("]", i + 1);
      if (close > i) {
        // Keep the link label, drop the target (no URL is imported into a text frame).
        buffer += text.slice(i + 1, close);
        i = close;
        const paren = text.indexOf(")", close);
        if (text[close + 1] === "(" && paren > close) i = paren;
        continue;
      }
      buffer += ch;
      continue;
    }
    if (ch === "*" || ch === "_") {
      const double = text[i + 1] === ch;
      const triple = double && text[i + 2] === ch;
      if (ch === "_" && !double && isWordChar(text[i - 1])) {
        // Intra-word underscore is literal (snake_case).
        buffer += ch;
        continue;
      }
      push();
      if (triple) {
        bold = !bold;
        italic = !italic;
        i += 2;
      } else if (double) {
        bold = !bold;
        i += 1;
      } else {
        italic = !italic;
      }
      continue;
    }
    buffer += ch;
  }
  push(true);
  return normalizeRuns(runs);
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9]/.test(ch);
}

/** Headings become bold paragraphs in both importers, so the mark is visible without styles. */
export function headingRuns(text: string): TextRun[] {
  return parseInline(text, { fontWeight: 700 });
}

/**
 * Reads Markdown (and therefore plain `.txt`, which is the same without markers) into
 * `Paragraph[]`. Headings become their own paragraphs, `-`/`*`/`+` items become bullets,
 * `1.` items become numbered paragraphs, and soft-wrapped lines join into one paragraph.
 */
export function importMarkdownToParagraphs(
  source: string,
  options: ImportTextOptions = {},
): Paragraph[] {
  if (typeof source !== "string")
    throw unreadable("the text content was not supplied as a string.");
  const idFor = idFactory(options.paragraphIdPrefix ?? "imp");
  const lines = source.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/);
  const paragraphs: Paragraph[] = [];
  let pending: string[] = [];
  let inFence = false;

  const emit = (runs: TextRun[], listType?: Paragraph["listType"]) => {
    const paragraph = finishParagraph(runs, idFor, paragraphs.length, listType);
    if (paragraph !== null) paragraphs.push(paragraph);
  };

  const flushParagraph = () => {
    if (pending.length === 0) return;
    emit(parseInline(pending.join(" ")));
    pending = [];
  };

  for (const rawLine of lines) {
    const line = rawLine.replace(/\s+$/, "");
    if (FENCE.test(line)) {
      flushParagraph();
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      if (line.trim() !== "") emit(parseInline(line), undefined);
      continue;
    }
    if (line.trim() === "") {
      flushParagraph();
      continue;
    }
    if (THEMATIC_BREAK.test(line)) {
      flushParagraph();
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading !== null) {
      flushParagraph();
      emit(headingRuns(heading[2]!), undefined);
      continue;
    }
    const bullet = BULLET_ITEM.exec(line);
    if (bullet !== null) {
      flushParagraph();
      emit(parseInline(bullet[1]!), "bullet");
      continue;
    }
    const numbered = NUMBERED_ITEM.exec(line);
    if (numbered !== null) {
      flushParagraph();
      emit(parseInline(numbered[1]!), "numbered");
      continue;
    }
    const quote = BLOCKQUOTE.exec(line);
    if (quote !== null) {
      flushParagraph();
      emit(parseInline(quote[1]!));
      continue;
    }
    if (line.trimStart().startsWith("|")) {
      // A table row is not text-frame content; keep its cells readable rather than dropping prose.
      flushParagraph();
      emit(
        parseInline(
          line
            .trim()
            .replace(/^\||\|$/g, "")
            .replace(/\s*\|\s*/g, " | "),
        ),
      );
      continue;
    }
    pending.push(line.trim());
  }
  flushParagraph();
  if (paragraphs.length === 0) {
    throw unreadable("it contains no readable text.");
  }
  return guardParagraphCount(paragraphs);
}

/** Test/support hook: the text a set of imported paragraphs carries, one string per paragraph. */
export function importedParagraphTexts(paragraphs: readonly Paragraph[]): string[] {
  return paragraphs.map(paragraphText);
}
