import type { OpubErrorCode, PubImportErrorCode } from "@opub/core";
import { MAX_PUB_FILE_BYTES, OpubError, PubImportError } from "@opub/core";

import type { ClipboardErrorCode } from "../editing/clipboard.js";

/**
 * Mapping from the `.opub` layer's stable `OpubErrorCode`s to the plain-language dialog copy.
 *
 * The container layer rejects unsafe or damaged input with named codes (`opub.ts`); the editor is
 * the first place a person sees one. Each code therefore gets its own headline and one-sentence
 * explanation of what is wrong with *the file* — never a stack trace and never the word "schema".
 * The technical message from `OpubError` is kept verbatim for the dialog's details section, which
 * is collapsed by default.
 *
 * Pure and browser-free so Vitest can cover the whole table without a DOM.
 */

/** Which side of the I/O the failure came from; save-path codes need save wording. */
export type OpubOperation = "open" | "save";

export interface DescribeOpubErrorContext {
  /** File name shown to the user, e.g. `newsletter.opub`. */
  fileName?: string;
  /** Defaults to `"open"`. */
  operation?: OpubOperation;
}

export interface OpubErrorSummary {
  /** Short dialog headline. */
  title: string;
  /** Plain-language explanation naming the file where one is known. */
  message: string;
  /** Technical block for the collapsed details section (code + raw message + file). */
  details: string;
  /** The stable container code, when the failure was an `OpubError`. */
  code?: OpubErrorCode;
}

/** How the file is referred to inside a sentence. */
function fileLabel(fileName: string | undefined): string {
  return fileName === undefined || fileName === "" ? "This file" : `“${fileName}”`;
}

interface CodeCopy {
  title: string;
  explain: (file: string) => string;
}

/**
 * One entry per `OpubErrorCode`. `satisfies Record<...>` makes the table exhaustive: adding a code
 * to `opub.ts` without writing copy here is a type error, so the dialog can never fall back to a
 * raw message for a known code.
 */
const CODE_COPY = {
  "unreadable-zip": {
    title: "This isn’t a readable .opub file",
    explain: (file) =>
      `${file} isn’t a valid .opub archive. It may be damaged, or it may be a different kind of file with an .opub name.`,
  },
  "missing-manifest": {
    title: "This .opub file is incomplete",
    explain: (file) =>
      `${file} has no manifest, the small file that identifies an .opub document and its format version.`,
  },
  "malformed-manifest": {
    title: "This .opub file has an unreadable manifest",
    explain: (file) =>
      `${file} carries a manifest that this version of Open Publisher can’t read. The file may have been edited or damaged by another program.`,
  },
  "unsupported-format-version": {
    title: "This .opub file is from a newer version",
    explain: (file) =>
      `${file} was saved in a newer .opub format than this version of Open Publisher can open.`,
  },
  "missing-document": {
    title: "This .opub file contains no document",
    explain: (file) =>
      `${file} is missing its document data, so there is nothing to open. The archive may be incomplete.`,
  },
  "invalid-json": {
    title: "This .opub file is damaged",
    explain: (file) => `Part of ${file} isn’t valid JSON, so its document data can’t be read.`,
  },
  "invalid-document": {
    title: "This document isn’t valid",
    explain: (file) =>
      `The document inside ${file} doesn’t match the .opub document format. It may have been produced by an incompatible tool or damaged in transit.`,
  },
  "invariant-violation": {
    title: "This document has invalid content",
    explain: (file) =>
      `The document inside ${file} breaks the rules of the format — for example an object placed outside its page or a reference to something that doesn’t exist.`,
  },
  "missing-asset-entry": {
    title: "This .opub file is missing an image or font",
    explain: (file) =>
      `${file} says it contains an image or font, but the actual data isn’t in the archive.`,
  },
  "unknown-asset-extension": {
    title: "This .opub file stores an asset incorrectly",
    explain: (file) =>
      `An image or font inside ${file} is stored under an unexpected file extension, so Open Publisher can’t load it.`,
  },
  "asset-sha256-mismatch": {
    title: "An image or font in this file is damaged",
    explain: (file) =>
      `The contents of an image or font inside ${file} don’t match the checksum recorded in the document. The file may have been corrupted or altered.`,
  },
  "unsafe-entry-path": {
    title: "This .opub file was rejected for safety",
    explain: (file) =>
      `${file} contains a file path that isn’t safe to open, so it was rejected before anything was read.`,
  },
  // Input safety limits (#48 in @opub/core, PR #61). These fire before anything is inflated.
  "zip-too-many-entries": {
    title: "This .opub file has too many parts",
    explain: (file) =>
      `${file} contains more entries than Open Publisher will open at once, so it was rejected before it could use much memory.`,
  },
  "zip-too-large": {
    title: "This .opub file is too large to open",
    explain: (file) =>
      `${file} claims to expand to more data than Open Publisher will open, so it was rejected before decompressing.`,
  },
  "asset-too-large": {
    title: "A file inside this .opub is too large",
    explain: (file) =>
      `${file} contains an asset larger than Open Publisher will load, so it was rejected before decompressing.`,
  },
  "zip-entry-size-mismatch": {
    title: "This .opub file is damaged",
    explain: (file) =>
      `${file} contains an entry whose real size disagrees with what the archive declares, so it was rejected as unsafe.`,
  },
  "missing-asset-bytes": {
    title: "This document can’t be saved as-is",
    explain: (file) =>
      `${file} can’t be saved because an image or font it declares has no data loaded in the editor.`,
  },
  "undeclared-asset-bytes": {
    title: "This document can’t be saved as-is",
    explain: (file) =>
      `${file} can’t be saved because the editor holds image or font data that the document doesn’t declare.`,
  },
  "duplicate-preview-asset": {
    title: "This document can’t be saved as-is",
    explain: (file) =>
      `${file} declares more than one preview thumbnail, but a document holds one — the page-1 image shown in file lists.`,
  },
  // Portable `.opub-template` files (#198): the kind discriminant and the template container's own
  // manifest/payload gates. The copy names the right way to open the file, because an `.opub` and an
  // `.opub-template` are both valid — they are just different kinds of file.
  "not-an-opub-document": {
    title: "This is a template, not a document",
    explain: (file) =>
      `${file} is a reusable template. Open it from the Template Picker to start a new document from it; File → Open only reads documents.`,
  },
  "not-an-opub-template": {
    title: "This isn’t a template",
    explain: (file) =>
      `${file} is a document, not an .opub-template. Open it with File → Open; templates are imported from the Template Picker.`,
  },
  "unsupported-template-format-version": {
    title: "This template is from a newer version",
    explain: (file) =>
      `${file} was saved in a newer .opub-template format than this version of Open Publisher can read.`,
  },
  "malformed-template-manifest": {
    title: "This template has an unreadable manifest",
    explain: (file) =>
      `${file} carries a template manifest that this version of Open Publisher can’t read. The file may have been edited or damaged by another program.`,
  },
  "missing-template-payload": {
    title: "This template is incomplete",
    explain: (file) =>
      `${file} has no template content inside it, so there is nothing to start a document from.`,
  },
  "invalid-template-payload": {
    title: "This template’s design isn’t valid",
    explain: (file) =>
      `The page design inside ${file} doesn’t match the document format — for example an object outside its page or a reference to something that doesn’t exist.`,
  },
  "unsafe-template-asset": {
    title: "An image in this template was rejected for safety",
    explain: (file) =>
      `${file} carries an SVG image with active content (a script, an embedded document or an event handler), so the template was refused instead of being loaded into the editor.`,
  },
  "invalid-template-name": {
    title: "This template needs a name",
    explain: (file) =>
      `${file} can’t be exported as a template without a name; the Template Picker shows the name on its card.`,
  },
  // Word text import (#489): a `.docx` is opened by the same hardened ZIP reader as `.opub`, and
  // the copy names the file the person actually chose rather than talking about containers.
  "docx-unreadable": {
    title: "This Word document could not be read",
    explain: (file) =>
      `${file} isn’t a Word document Open Publisher can read, or it is damaged. Only the article text, bold, italic, underline and lists can be imported.`,
  },
  "docx-too-large": {
    title: "This Word document is too large to import",
    explain: (file) =>
      `${file} unpacks to more text or files than Open Publisher will import at once, so nothing was imported.`,
  },
  // Placed PDF artwork (#492). The bytes are refused before the asset enters the document, so the
  // copy talks about the file the person chose — never about `embedPdf` or XObjects.
  "pdf-asset-invalid": {
    title: "This file is not a PDF",
    explain: (file) =>
      `${file} doesn’t look like a PDF file, so it can’t be placed as vector artwork.`,
  },
  "pdf-asset-too-large": {
    title: "This PDF is too large to place",
    explain: (file) =>
      `${file} is bigger than the 25 MB Open Publisher allows for a placed PDF, so it was not added.`,
  },
  "invalid-extra-path": {
    title: "A print package file has an unusable name",
    explain: (file) =>
      `The print package could not add ${file}: a package file name must be a plain path inside the archive, not an absolute path or one of the package's own entries.`,
  },
} satisfies Record<OpubErrorCode, CodeCopy>;

/** The dialog copy for one container code — exported so tests can assert every entry. */
export function opubErrorCopy(code: OpubErrorCode): CodeCopy {
  return CODE_COPY[code];
}

/** Plain-language copy for one refused clipboard paste. */
export interface ClipboardErrorCopy {
  /** Short dialog headline. */
  title: string;
  /** One-sentence explanation of what was wrong with the copied content. */
  message: string;
}

/**
 * Mapping from the clipboard parser's stable `ClipboardErrorCode`s to dialog copy (issue #233).
 *
 * A paste that quietly does nothing is the safe behaviour but a poor explanation: the parser keeps
 * the reason, and the dialog says it in words instead of showing the code. Like `CODE_COPY`, the
 * table is exhaustive — `satisfies Record<...>` makes a new parser code without copy a type error.
 */
const CLIPBOARD_CODE_COPY = {
  "clipboard-too-large": {
    title: "That’s too much to paste",
    message:
      "The clipboard content is larger than Open Publisher will paste at once, so nothing was pasted.",
  },
  "clipboard-unreadable": {
    title: "The clipboard doesn’t hold Open Publisher content",
    message:
      "What is on the clipboard wasn’t copied from the Open Publisher editor, so nothing was pasted.",
  },
  "clipboard-malformed": {
    title: "The copied content is damaged",
    message:
      "The clipboard holds an Open Publisher payload that is incomplete or invalid, so nothing was pasted.",
  },
  "clipboard-unsafe-key": {
    title: "The copied content was rejected for safety",
    message:
      "The clipboard payload uses reserved names that could alter the editor, so it was refused.",
  },
  "clipboard-asset-too-large": {
    title: "A copied image is too large",
    message:
      "An image in the clipboard payload is larger than Open Publisher will paste, so nothing was pasted.",
  },
  "clipboard-invalid-base64": {
    title: "A copied image is damaged",
    message: "An image in the clipboard payload isn’t stored as valid data, so nothing was pasted.",
  },
  "clipboard-sha256-mismatch": {
    title: "A copied image doesn’t match its checksum",
    message:
      "An image in the clipboard payload isn’t the image its document describes, so it was refused.",
  },
} satisfies Record<ClipboardErrorCode, ClipboardErrorCopy>;

/** The dialog copy for one refused clipboard paste — exported so tests can assert every entry. */
export function clipboardErrorCopy(code: ClipboardErrorCode): ClipboardErrorCopy {
  return CLIPBOARD_CODE_COPY[code];
}

/**
 * Turns anything thrown while reading or writing `.opub` into dialog-ready copy: a headline, a
 * plain-language sentence naming the file, and a details block with the technical message.
 *
 * Unknown errors keep their message (there is nothing better to say) but are still framed as a
 * file problem, so the dialog never shows a bare exception.
 */
export function describeOpubError(
  error: unknown,
  context: DescribeOpubErrorContext = {},
): OpubErrorSummary {
  const file = fileLabel(context.fileName);
  const fileLine = context.fileName === undefined ? "" : `File: ${context.fileName}\n`;

  if (error instanceof OpubError) {
    const copy = CODE_COPY[error.code];
    return {
      title: copy.title,
      message: copy.explain(file),
      details: `${fileLine}Code: ${error.code}\nDetails: ${error.message}`,
      code: error.code,
    };
  }

  const technical = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  const operation = context.operation ?? "open";
  return {
    title:
      operation === "save" ? "This document couldn’t be saved" : "This file couldn’t be opened",
    message:
      operation === "save"
        ? `Open Publisher hit an unexpected problem while packaging ${file}. Your document is unchanged.`
        : `Open Publisher hit an unexpected problem while reading ${file}. Your current document is unchanged.`,
    details: `${fileLine}Code: unknown\nDetails: ${technical}`,
  };
}

/**
 * Dialog copy for every refused legacy `.pub` (#497).
 *
 * `PubImportError` extends `OpubError` but carries its own code union (the importer does not own the
 * `.opub` container's table), so `describeOpubError` cannot answer for it — the code is not in
 * `CODE_COPY`. This table is the second half of the same promise: one plain sentence about the file
 * the person chose, an everyday cause, and the technical message kept for the details section.
 * Exhaustive by construction, so a new importer code without copy is a type error.
 */
const PUB_IMPORT_LIMIT_LABEL = `${Math.round(MAX_PUB_FILE_BYTES / (1024 * 1024))} MB`;

const PUB_IMPORT_CODE_COPY = {
  "pub-too-large": {
    title: "This Publisher file is too large to import",
    explain: (file) =>
      `${file} is bigger than the ${PUB_IMPORT_LIMIT_LABEL} Open Publisher will convert at once, so nothing was imported.`,
  },
  "pub-not-compound-file": {
    title: "This isn’t a Publisher file",
    explain: (file) =>
      `${file} isn’t a Microsoft Publisher document — its internal structure is missing, so nothing was imported. Renaming a file to .pub does not convert it.`,
  },
  "pub-truncated-header": {
    title: "This Publisher file is incomplete",
    explain: (file) =>
      `${file} stops before its internal header, so it was probably cut off while being copied or downloaded. Nothing was imported.`,
  },
  "pub-unsupported-version": {
    title: "This Publisher file is an unsupported version",
    explain: (file) =>
      `${file} was written in a variant of the Publisher file format that this importer does not read, so nothing was imported.`,
  },
  "pub-bad-sector-size": {
    title: "This Publisher file is damaged",
    explain: (file) =>
      `${file} declares an internal block size no Publisher version uses, so it can’t be read. Nothing was imported.`,
  },
  "pub-too-many-sectors": {
    title: "This Publisher file is too large to import",
    explain: (file) =>
      `${file} is spread over more internal blocks than Open Publisher will walk, so nothing was imported.`,
  },
  "pub-corrupt-fat": {
    title: "This Publisher file is damaged",
    explain: (file) =>
      `${file} has an unreadable internal index — the list of where its parts live — so nothing was imported.`,
  },
  "pub-cyclic-sector-chain": {
    title: "This Publisher file is damaged",
    explain: (file) =>
      `${file} points at its own data in a loop, so reading it could never finish. Nothing was imported.`,
  },
  "pub-corrupt-directory": {
    title: "This Publisher file is damaged",
    explain: (file) =>
      `${file} has an unreadable internal directory, so its pages can’t be found. Nothing was imported.`,
  },
  "pub-stream-too-large": {
    title: "A part of this Publisher file is too large",
    explain: (file) =>
      `${file} holds one internal part bigger than Open Publisher will read, so nothing was imported.`,
  },
  "pub-truncated-stream": {
    title: "This Publisher file is incomplete",
    explain: (file) =>
      `${file} stops partway through one of its internal parts, so it was probably cut off while being copied. Nothing was imported.`,
  },
  "pub-missing-content-stream": {
    title: "This Publisher file holds no pages",
    explain: (file) =>
      `${file} has none of the page data Open Publisher reads, so there is nothing to import. A Publisher file that was repaired or rebuilt by another program often loses it.`,
  },
  "pub-empty-content-stream": {
    title: "This Publisher file has no content",
    explain: (file) =>
      `${file} has page data that is empty — no pages, text or pictures to convert — so nothing was imported.`,
  },
  "pub-invalid-document": {
    title: "This Publisher file could not be converted",
    explain: (file) =>
      `${file} was read, but the converted pages did not pass Open Publisher’s document checks, so nothing was imported and your current document is unchanged.`,
  },
} satisfies Record<PubImportErrorCode, CodeCopy>;

/** The dialog copy for one refused `.pub` — exported so tests can assert every entry. */
export function pubImportErrorCopy(code: PubImportErrorCode): CodeCopy {
  return PUB_IMPORT_CODE_COPY[code];
}

/**
 * Turns anything thrown while importing a legacy `.pub` into dialog-ready copy (issue #497).
 *
 * A `PubImportError` has its own exhaustive table above; anything else (a read failure, a bug) falls
 * back to the generic `.opub` wording, which already promises the working document is untouched.
 */
export function describePubImportError(
  error: unknown,
  context: DescribeOpubErrorContext = {},
): OpubErrorSummary {
  if (!(error instanceof PubImportError)) return describeOpubError(error, context);
  const file = fileLabel(context.fileName);
  const copy = PUB_IMPORT_CODE_COPY[error.pubCode];
  return {
    title: copy.title,
    message: copy.explain(file),
    details: `${context.fileName === undefined ? "" : `File: ${context.fileName}\n`}Code: ${error.pubCode}\nDetails: ${error.message}`,
    code: error.code,
  };
}
