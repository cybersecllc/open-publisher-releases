import { parseDocument, type Document } from "@opub/core";
import type { LayoutResult } from "@opub/layout";
import { layoutDocument } from "@opub/layout";
import type { FontRegistry } from "@opub/templates";

import { newDocumentId } from "../state/newDocument.js";

/**
 * Document copies for template previews and new documents.
 *
 * Previewing a template must never mutate the document that is open in the editor. `cloneDocument`
 * makes the copy explicit: the returned document shares no object identity with its source, and it
 * is re-parsed so preview code cannot hand the canvas a shape the schema would reject. Layout itself
 * is pure, but a copy is what makes that guarantee local to the picker rather than a property of
 * every downstream renderer.
 */

/**
 * A fully independent, schema-valid copy of `document`.
 *
 * `structuredClone` understands plain objects, arrays and typed arrays — and a `Document` is exactly
 * those — so no JSON round trip is needed. The result is passed back through `parseDocument`, which
 * fills the model's defaults and proves the copy is still a valid document.
 */
export function cloneDocument(document: Document): Document {
  const copy =
    typeof structuredClone === "function"
      ? structuredClone(document)
      : JSON.parse(JSON.stringify(document));
  return parseDocument(copy);
}

/**
 * A new document built from a template: independent copy, fresh document id, and an optional title
 * override. Page ids and story ids are deliberately kept — they are part of the template's design
 * and only need to be unique inside one document.
 */
export function instantiateTemplateDocument(template: Document, title?: string): Document {
  const copy = cloneDocument(template);
  return parseDocument({
    ...copy,
    id: newDocumentId(),
    title: title !== undefined && title.trim().length > 0 ? title.trim() : copy.title,
  });
}

/**
 * Runs a template document through the same layout engine the editor's canvas uses.
 *
 * Kept as a named helper so the picker's card, a future export preview and the unit tests all mean
 * the same thing by "preview through the layout pipeline": document → `layoutDocument` → SVG.
 */
export function layoutTemplatePreview(document: Document, registry: FontRegistry): LayoutResult {
  return layoutDocument(document, registry);
}
