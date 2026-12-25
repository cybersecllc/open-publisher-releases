import {
  OpubError,
  OPUB_TEMPLATE_EXTENSION,
  deserializeOpubTemplate,
  serializeOpubTemplate,
  templateDocument,
  templatePayloadFromDocument,
  type Document,
} from "@opub/core";
import { sanitizeSvg } from "@opub/pdf";

import { assetsForDocument } from "../io/assetStore.js";
import { opubFileName } from "../io/files.js";
import { OPUB_APP_VERSION } from "../io/session.js";
import {
  createCustomTemplateRecord,
  newCustomTemplateId,
  type CustomTemplateRecord,
} from "./customTemplates.js";

/**
 * Portable `.opub-template` files (issue #198, `docs/SPEC.md` §3.4).
 *
 * A saved custom template lives in storage, which ties it to one machine. This module is the bridge
 * to the file the user can actually carry: the same `serializeOpubTemplate` /
 * `deserializeOpubTemplate` container the editor's own document I/O uses, never a second format.
 * `@opub/core` owns the bytes and every validation gate; this module only decides what to put in
 * (`templatePayloadFromDocument`) and what to do with what comes out (a `CustomTemplateRecord`,
 * exactly the shape `<Save as template>` stores, so the picker needs no separate code path).
 *
 * Determinism: `serializeOpubTemplate` takes an injectable clock, and this wrapper always supplies
 * one — by default the template's own `savedAtIso`, never `new Date()`. Exporting the same record
 * twice therefore produces byte-identical files, which is what the unit round-trip asserts.
 *
 * Import runs the full container validation before anything reaches storage: the discriminant
 * (a `.opub` document is refused with "this isn't a template"), format version, manifest, payload,
 * document invariants and each asset's sha256. Every rejection is an `OpubError`; the picker turns
 * it into the plain-language copy in `../io/errors.js`.
 */

/** A file the user can be handed: the bytes plus the name to offer them under. */
export interface TemplateFile {
  readonly bytes: Uint8Array;
  readonly fileName: string;
}

/** `<name>.opub-template`, with the name run through the same sanitiser a `.opub` save uses. */
export function templateFileName(name: string): string {
  return opubFileName(name, OPUB_TEMPLATE_EXTENSION);
}

export interface ExportTemplateFileOptions {
  /**
   * Injectable clock for the manifest timestamps. Defaults to the record's own save time, so an
   * export never reads the wall clock and two exports of one record are byte-identical.
   */
  readonly now?: () => Date;
  /** Recorded in `manifest.json`; defaults to the app's own container version. */
  readonly appVersion?: string;
}

/**
 * Serializes a saved template into an `.opub-template` archive.
 *
 * The payload comes from `templatePayloadFromDocument`, so the document id, title, display unit and
 * mail-merge rows stay behind — a template carries the design, not the user's data. Asset bytes are
 * filtered against the document's declarations first: the editor's asset side-car can outlive an
 * image declaration (undo, replace), and `serializeOpubTemplate` refuses undeclared bytes.
 */
export function exportTemplateFile(
  record: CustomTemplateRecord,
  options: ExportTemplateFileOptions = {},
): TemplateFile {
  const bytes = serializeOpubTemplate({
    payload: templatePayloadFromDocument(record.document),
    name: record.name,
    description: record.description,
    assets: assetsForDocument(record.document, record.assets),
    appVersion: options.appVersion ?? OPUB_APP_VERSION,
    now: options.now ?? (() => new Date(record.savedAtIso)),
  });
  return { bytes, fileName: templateFileName(record.name) };
}

export interface ImportTemplateFileOptions {
  /** Id for the imported record; defaults to a fresh one, like a normal save. */
  readonly id?: string;
  /** Overrides the manifest's name (two copies of one template must be distinguishable). */
  readonly name?: string;
  /** Injectable clock for `savedAtIso`; defaults to the system time. */
  readonly now?: () => Date;
}

/**
 * Refuses a template whose declared SVG assets are unsafe (issue #502).
 *
 * The container validates ZIP limits, schema, invariants and every asset's sha256, but it says
 * nothing about what an `image/svg+xml` asset *contains* — the sanitizer lives in `@opub/pdf`, which
 * `@opub/core` may not depend on. Import is nevertheless the right place to run it: an
 * `.opub-template` arrives from another machine, and `readImageAsset` already refuses an uploaded
 * unsafe SVG at the same boundary, so a template must not be the softer way in. Preview-time
 * `safeAssetBytes` stays as the second gate (a template stored by an older build, or one whose bytes
 * changed, never mints a URL either); rejecting here is what keeps the bytes out of storage.
 */
function assertSafeTemplateAssets(
  document: Document,
  assets: Readonly<Record<string, Uint8Array>>,
  name: string,
): void {
  for (const [assetId, entry] of Object.entries(document.assets)) {
    if (entry.mimeType !== "image/svg+xml") continue;
    const bytes = assets[assetId];
    if (bytes === undefined) continue;
    try {
      sanitizeSvg(bytes);
    } catch (error) {
      const detail = error instanceof Error ? error.message : "invalid SVG";
      throw new OpubError(
        "unsafe-template-asset",
        `Template "${name}" carries an unsafe SVG image "${entry.filename}" (${assetId}): ${detail}.`,
      );
    }
  }
}

/**
 * Reads an `.opub-template` and turns it into a storable custom template.
 *
 * Validation order is `deserializeOpubTemplate`'s: a corrupt, unsafe or document-shaped file throws
 * an `OpubError` before this function touches a document or a store, and {@link
 * assertSafeTemplateAssets} then applies the exporter's own SVG rules to every declared asset. The
 * result is built through `templateDocument` (fresh document id, template name as title) and then
 * `createCustomTemplateRecord`, so an import cannot store anything "Save as template" would have
 * refused.
 */
export function importTemplateFile(
  bytes: Uint8Array,
  options: ImportTemplateFileOptions = {},
): CustomTemplateRecord {
  const { manifest, payload, assets } = deserializeOpubTemplate(bytes);
  const id = options.id ?? newCustomTemplateId();
  const document = templateDocument(payload, manifest, { id });
  assertSafeTemplateAssets(document, assets, manifest.name);
  return createCustomTemplateRecord(document, assets, {
    id,
    name: options.name ?? manifest.name,
    description: manifest.description,
    now: options.now ?? (() => new Date()),
  });
}
