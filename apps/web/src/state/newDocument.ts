import { DocumentSchema, PAGE_PRESETS, type DisplayUnit, type Document } from "@opub/core";

/**
 * A blank document for the editor to open at start.
 *
 * The document is built through `DocumentSchema.parse`, never hand-written, so every default the
 * model owns (`opacity`, `wrap`, `columns`, style records …) is filled by the schema and the editor
 * cannot drift from the `.opub` contract. Geometry is in points; the display unit is the one value a
 * user sees, and it never leaks back into the model.
 */

/** 0.75 in — the Publisher default margin, in points. */
const DEFAULT_MARGIN_PT = 54;

function newId(kind: string): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  const suffix = uuid ?? `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  return `${kind}_${suffix}`;
}

/** A fresh page id, for the "add page" action and for blank pages created by the editor. */
export function newPageId(): string {
  return newId("page");
}

/** A fresh master-page id, for the "new master" action in the Master Pages panel. */
export function newMasterPageId(): string {
  return newId("master");
}

/** A fresh document id, for a new document created from a template. */
export function newDocumentId(): string {
  return newId("doc");
}

/** A fresh object id for the insert tools; the kind prefixes it (`text_…`, `rect_…`). */
export function newObjectId(kind: string): string {
  return newId(kind);
}

export interface NewDocumentOptions {
  /** Number of pages to create. The editor opens one page; the E2E fixture asks for sixteen. */
  pageCount?: number;
  displayUnit?: DisplayUnit;
  title?: string;
}

/** Builds a blank US-Letter document (612 × 792 pt) with the given number of pages. */
export function createBlankDocument(options: NewDocumentOptions = {}): Document {
  const pageCount = Math.max(1, Math.trunc(options.pageCount ?? 1));
  const letter = PAGE_PRESETS["us-letter"];

  return DocumentSchema.parse({
    schemaVersion: 1,
    id: newId("doc"),
    title: options.title ?? "Untitled",
    displayUnit: options.displayUnit ?? "in",
    pageSetup: {
      widthPt: letter.widthPt,
      heightPt: letter.heightPt,
      facingPages: false,
      margins: {
        top: DEFAULT_MARGIN_PT,
        bottom: DEFAULT_MARGIN_PT,
        inside: DEFAULT_MARGIN_PT,
        outside: DEFAULT_MARGIN_PT,
      },
      bleedPt: 0,
    },
    stories: {},
    pages: Array.from({ length: pageCount }, () => ({ id: newId("page"), objects: [] })),
  });
}
