/**
 * Portable `.opub-template` container — export the current document's design as a reusable file,
 * import it back as a NEW document (#198, docs/DOCUMENT_SCHEMA.md §1.1).
 *
 * A template is the same deterministic ZIP the `.opub` writer produces, with two differences:
 *
 * ```text
 * letterhead.opub-template (ZIP)
 * ├── manifest.json        # kind: "opub-template", formatVersion: 1, name, description, timestamps
 * ├── template.json        # document subset: pages, page setup, styles, stories, master pages, assets
 * ├── preview.png          # optional thumbnail
 * └── assets/<assetId>.<ext>
 * ```
 *
 * Why a separate manifest `kind` instead of reusing `document.json`: a template must be refused when
 * it is opened as a document, and a document must be refused when it is imported as a template. The
 * discriminant is the whole mechanism — no filename sniffing, no "does it look like a document".
 *
 * What a template deliberately does NOT carry (the "no user data" rule):
 *   - `Document.id` and `Document.title` (the manifest owns the template name; every import mints a
 *     fresh document id, so two documents made from one template never share an id),
 *   - `Document.displayUnit` (a per-user view preference),
 *   - `Document.mailMerge` (the CSV rows are the user's data, not the design).
 *
 * `templatePayloadFromDocument` builds the payload by picking those fields off a parsed document, so
 * the payload schema stays a *subset of `DocumentSchema`* rather than a second description of the
 * model: a change to the document schema is a change to the template format, and nothing needs to be
 * copied by hand. `TemplatePayloadSchema` is derived with `.pick`, not written out again.
 *
 * Asset policy (identical to `.opub`): metadata lives in `template.json` under `assets`, bytes live
 * in `assets/<id>.<ext>`, the writer recomputes each `sha256` from the bytes it stores, and the
 * reader refuses a missing file, a wrong extension or a digest mismatch. The ZIP itself is opened by
 * `readOpubEntries`, i.e. with the same entry-count / size / path-safety limits as any `.opub`.
 *
 * Validation order on load is what makes the errors useful: container kind → format version →
 * manifest shape → payload shape (Zod) → relational invariants → asset bytes. A `.opub` document
 * therefore fails with "this is a document, not a template" before anything is parsed, and a
 * template from a newer build fails with "newer format version" rather than a field-level complaint.
 */
import type { Zippable } from "fflate";
import { z } from "zod";

import { assertValidDocument } from "./invariants.js";
import {
  IsoDateSchema,
  OpubError,
  assetPath,
  packContainer,
  parseJsonEntry,
  readOpubEntries,
  sha256Hex,
  verifyDeclaredAssets,
} from "./opub.js";
import { DocumentSchema, parseDocument, type AssetEntry, type Document } from "./schema.js";
import type { DisplayUnit } from "./units.js";

/** Manifest discriminant. A `.opub` document has no `kind`; a template always does. */
export const OPUB_TEMPLATE_KIND = "opub-template" as const;

/** Container version of the `.opub-template` format. Independent of `Document.schemaVersion`. */
export const OPUB_TEMPLATE_FORMAT_VERSION = 1 as const;

/** The filename extension the format is offered under. */
export const OPUB_TEMPLATE_EXTENSION = ".opub-template" as const;

/** The entry carrying the template payload. Never `document.json` — that name means a document. */
export const TEMPLATE_PAYLOAD_ENTRY = "template.json" as const;

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------------------------

/** `manifest.json` of a portable template. */
export const OpubTemplateManifestSchema = z.object({
  kind: z.literal(OPUB_TEMPLATE_KIND),
  formatVersion: z.literal(OPUB_TEMPLATE_FORMAT_VERSION),
  appVersion: z.string(),
  createdIso: IsoDateSchema,
  modifiedIso: IsoDateSchema,
  /** Shown in the Template Picker; also the default title of every document imported from it. */
  name: z.string().min(1, "a template needs a name"),
  /** May be empty — the picker shows the name alone when there is no description. */
  description: z.string(),
});

export type OpubTemplateManifest = z.infer<typeof OpubTemplateManifestSchema>;

// ---------------------------------------------------------------------------------------------
// Payload (a subset of the document schema)
// ---------------------------------------------------------------------------------------------

/**
 * Everything a template carries, and nothing a document carries about its owner. Derived from
 * `DocumentSchema` with `.pick`, so structural rules, ranges and defaults are the document's own —
 * a template cannot accept something the editor would refuse to open.
 */
export const TemplatePayloadSchema = DocumentSchema.pick({
  schemaVersion: true,
  pageSetup: true,
  styles: true,
  masterPages: true,
  stories: true,
  pages: true,
  assets: true,
});

export type TemplatePayload = z.infer<typeof TemplatePayloadSchema>;

/** A payload as authored, before defaults are applied (what fixtures and callers write). */
export type TemplatePayloadInput = z.input<typeof TemplatePayloadSchema>;

/**
 * The template payload of a document: pages, page setup, styles, stories, master pages and asset
 * metadata — the design. The document id, title, display unit and mail-merge rows stay behind.
 *
 * A `role: "preview"` thumbnail asset is stripped (issue #472): it is a render of one document's
 * page 1, not part of a design, and the template format already has its own root `preview.png`.
 *
 * The input is re-parsed first, so a caller cannot export a document the editor itself would refuse
 * to open, and the returned payload is a deep copy: mutating it cannot touch the open document.
 */
export function templatePayloadFromDocument(document: Document): TemplatePayload {
  const parsed = parseDocument(document);
  const authoredAssets: Record<string, AssetEntry> = {};
  for (const [assetId, entry] of Object.entries(parsed.assets)) {
    if (entry.role !== "preview") authoredAssets[assetId] = entry;
  }
  const selected = {
    schemaVersion: parsed.schemaVersion,
    pageSetup: parsed.pageSetup,
    styles: parsed.styles,
    masterPages: parsed.masterPages,
    stories: parsed.stories,
    pages: parsed.pages,
    assets: authoredAssets,
  };
  const copy: unknown =
    typeof structuredClone === "function"
      ? structuredClone(selected)
      : JSON.parse(JSON.stringify(selected));
  return TemplatePayloadSchema.parse(copy);
}

// ---------------------------------------------------------------------------------------------
// Write
// ---------------------------------------------------------------------------------------------

export interface SerializeOpubTemplateInput {
  readonly payload: TemplatePayloadInput;
  /** Template name (trimmed); also the default title of documents imported from it. */
  readonly name: string;
  readonly description?: string;
  /** Bytes for every asset declared in `payload.assets` — exactly those, nothing more. */
  readonly assets?: Readonly<Record<string, Uint8Array>>;
  /** Optional `preview.png` payload (not validated — the format does not constrain it). */
  readonly preview?: Uint8Array;
  /** Recorded in `manifest.json`; defaults to `"0.0.0"`. */
  readonly appVersion?: string;
  /** Injectable clock; defaults to the system time. Bytes are deterministic for a fixed clock. */
  readonly now?: () => Date;
}

/**
 * Serializes a template payload plus its asset bytes into an `.opub-template` archive.
 *
 * The declared `sha256` of every asset is recomputed from the bytes handed in, so a stale digest in
 * the payload cannot produce a file the reader will reject. Missing or extra bytes are refused here,
 * with the same codes `serializeOpub` uses.
 */
export function serializeOpubTemplate(input: SerializeOpubTemplateInput): Uint8Array {
  const now = (input.now ?? (() => new Date()))();
  const nowIso = now.toISOString();

  const name = input.name.trim();
  if (name.length === 0) {
    throw new OpubError(
      "invalid-template-name",
      "serializeOpubTemplate: a template needs a non-empty name — it is what the Template Picker shows.",
    );
  }

  let payload: TemplatePayload;
  try {
    payload = TemplatePayloadSchema.parse(input.payload);
  } catch (err) {
    throw new OpubError(
      "invalid-template-payload",
      `serializeOpubTemplate: the template payload is not a valid document subset — ${messageOf(err)}`,
    );
  }

  const assets = input.assets ?? {};

  // Digests are recomputed from the bytes that are actually stored: the payload's `sha256` is
  // metadata a caller could have copied from an older asset revision, and the reader will check it.
  //
  // A `role: "preview"` asset is skipped (issue #472): a template's thumbnail is the container's own
  // `preview.png` (`input.preview`), never an `assets/<id>.<ext>` file, and a template carries design,
  // not the derived render of some document it started from. Stripping the declaration here is what
  // keeps the writer's fixed entry list — and the payload a caller reads back — free of it.
  const declared: Record<string, AssetEntry> = {};
  for (const assetId of Object.keys(payload.assets).sort()) {
    const entry = payload.assets[assetId]!;
    if (entry.role === "preview") continue;
    const bytes = assets[assetId];
    if (bytes === undefined) {
      throw new OpubError(
        "missing-asset-bytes",
        `serializeOpubTemplate: asset "${assetId}" is declared in the template but no bytes were provided for it.`,
      );
    }
    declared[assetId] = { ...entry, sha256: sha256Hex(bytes) };
  }
  for (const assetId of Object.keys(assets)) {
    // Bytes for a stripped preview declaration are not "undeclared": the payload names the asset,
    // the writer just does not store it under `assets/`. Everything else must be declared.
    if (payload.assets[assetId]?.role === "preview") continue;
    if (!Object.hasOwn(payload.assets, assetId)) {
      throw new OpubError(
        "undeclared-asset-bytes",
        `serializeOpubTemplate: bytes were provided for asset "${assetId}", which the template does not declare — the container has no mime type to derive a file name from.`,
      );
    }
  }

  const storedPayload: TemplatePayload = { ...payload, assets: declared };
  const manifest: OpubTemplateManifest = {
    kind: OPUB_TEMPLATE_KIND,
    formatVersion: OPUB_TEMPLATE_FORMAT_VERSION,
    appVersion: input.appVersion ?? "0.0.0",
    createdIso: nowIso,
    modifiedIso: nowIso,
    name,
    description: (input.description ?? "").trim(),
  };

  // Fixed entry order, like `serializeOpub`: manifest, payload, preview, then assets by id.
  const files: Zippable = {};
  files["manifest.json"] = new TextEncoder().encode(JSON.stringify(manifest));
  files[TEMPLATE_PAYLOAD_ENTRY] = new TextEncoder().encode(JSON.stringify(storedPayload));
  if (input.preview !== undefined) files["preview.png"] = input.preview;
  for (const assetId of Object.keys(declared).sort()) {
    const entry = declared[assetId]!;
    files[assetPath(assetId, entry.mimeType)] = assets[assetId]!;
  }

  return packContainer(files);
}

// ---------------------------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------------------------

export interface DeserializedOpubTemplate {
  readonly manifest: OpubTemplateManifest;
  readonly payload: TemplatePayload;
  /** Stored bytes for every asset declared in `payload.assets`, keyed by asset id. */
  readonly assets: Record<string, Uint8Array>;
  /** The `preview.png` payload, when the archive carries one. */
  readonly preview?: Uint8Array;
}

/** Id used only to run the document invariants over a payload; never handed to a caller. */
const INVARIANT_PROBE_DOCUMENT_ID = "template-invariant-probe";

/**
 * Reads and fully validates an `.opub-template`: container kind, format version, manifest shape,
 * payload shape (Zod, through `TemplatePayloadSchema`), document invariants, and per-asset presence
 * plus sha256. Every rejection is an `OpubError` with a stable `code` and a readable message.
 *
 * Importing an `.opub` document fails here with `not-an-opub-template` — the message says the file
 * is a document and how to open it, rather than reporting a missing template entry.
 */
export function deserializeOpubTemplate(bytes: Uint8Array): DeserializedOpubTemplate {
  // Same hardened ZIP layer as `.opub`: entry count, size ceilings, path safety, single inflation.
  const entries = readOpubEntries(bytes);

  if (!Object.hasOwn(entries, "manifest.json")) {
    throw new OpubError(
      "missing-manifest",
      'Missing required .opub-template entry "manifest.json" — the archive cannot be identified.',
    );
  }
  const rawManifest = parseJsonEntry(entries["manifest.json"]!, "manifest.json");
  if (typeof rawManifest !== "object" || rawManifest === null || Array.isArray(rawManifest)) {
    throw new OpubError(
      "malformed-template-manifest",
      "manifest.json must be a JSON object with kind, formatVersion, appVersion, name, description, createdIso and modifiedIso.",
    );
  }

  // Kind before version: an `.opub` document is a perfectly good file of a different type, and the
  // user needs to be told that instead of being shown a template-version complaint.
  const kind: unknown = (rawManifest as { kind?: unknown }).kind;
  if (kind !== OPUB_TEMPLATE_KIND) {
    throw new OpubError(
      "not-an-opub-template",
      kind === undefined
        ? "This file is an .opub document, not an .opub-template. Open it with File → Open; templates are imported from the Template Picker and start a new document."
        : `manifest.json declares kind ${JSON.stringify(kind)}; an .opub-template declares kind "${OPUB_TEMPLATE_KIND}".`,
    );
  }

  const formatVersion: unknown = (rawManifest as { formatVersion?: unknown }).formatVersion;
  if (formatVersion !== OPUB_TEMPLATE_FORMAT_VERSION) {
    throw new OpubError(
      "unsupported-template-format-version",
      `manifest.json has formatVersion ${JSON.stringify(formatVersion)} — expected ${OPUB_TEMPLATE_FORMAT_VERSION} (this build reads .opub-template format version ${OPUB_TEMPLATE_FORMAT_VERSION} only).`,
    );
  }

  const manifestResult = OpubTemplateManifestSchema.safeParse(rawManifest);
  if (!manifestResult.success) {
    const details = manifestResult.error.issues
      .map((issue) => `${issue.path.map(String).join(".") || "<root>"}: ${issue.message}`)
      .join("; ");
    throw new OpubError("malformed-template-manifest", `manifest.json is malformed — ${details}`);
  }
  const manifest: OpubTemplateManifest = manifestResult.data;
  if (manifest.name.trim().length === 0) {
    throw new OpubError(
      "malformed-template-manifest",
      "manifest.json declares an empty template name (only whitespace).",
    );
  }

  if (!Object.hasOwn(entries, TEMPLATE_PAYLOAD_ENTRY)) {
    throw new OpubError(
      "missing-template-payload",
      `Missing required .opub-template entry "${TEMPLATE_PAYLOAD_ENTRY}" — the archive contains no template content.`,
    );
  }
  const rawPayload = parseJsonEntry(entries[TEMPLATE_PAYLOAD_ENTRY]!, TEMPLATE_PAYLOAD_ENTRY);
  const payloadResult = TemplatePayloadSchema.safeParse(rawPayload);
  if (!payloadResult.success) {
    const details = payloadResult.error.issues
      .map((issue) => `${issue.path.map(String).join(".") || "<root>"}: ${issue.message}`)
      .join("; ");
    throw new OpubError(
      "invalid-template-payload",
      `${TEMPLATE_PAYLOAD_ENTRY}: the template content does not match the document format — ${details}`,
    );
  }
  const payload: TemplatePayload = payloadResult.data;

  // Relational rules (dangling story/master/asset ids, link symmetry, table geometry) live in
  // `validateDocument`, not in Zod — a template must satisfy them before it can become a document.
  try {
    templateDocument(payload, manifest, { id: INVARIANT_PROBE_DOCUMENT_ID });
  } catch (err) {
    if (err instanceof OpubError) throw err;
    throw new OpubError("invariant-violation", `${TEMPLATE_PAYLOAD_ENTRY}: ${messageOf(err)}`);
  }

  // A preview-role asset is the container's root `preview.png`, not an `assets/<id>.<ext>` file
  // (issue #472), so the per-asset pass runs over the authored assets only: a declaration is
  // stripped here rather than looked for under a name the template writer never produces. The
  // thumbnail itself is still returned, from the root entry, below.
  const authoredAssets: Record<string, AssetEntry> = {};
  for (const [assetId, entry] of Object.entries(payload.assets)) {
    if (entry.role !== "preview") authoredAssets[assetId] = entry;
  }

  const assets = verifyDeclaredAssets(authoredAssets, entries, `${TEMPLATE_PAYLOAD_ENTRY}.assets`);

  let preview: Uint8Array | undefined;
  if (Object.hasOwn(entries, "preview.png")) preview = entries["preview.png"];

  return { manifest, payload: { ...payload, assets: authoredAssets }, assets, preview };
}

// ---------------------------------------------------------------------------------------------
// Template → new document
// ---------------------------------------------------------------------------------------------

export interface TemplateDocumentOptions {
  /**
   * Id for the new document. Required on purpose: an import must mint a fresh id (two documents made
   * from one template are different documents), and hiding that in a random default would make the
   * "never reuse the source document" rule invisible at the call site.
   */
  readonly id: string;
  /** Overrides the template name; an empty or whitespace-only value falls back to the name. */
  readonly title?: string;
  /** Display unit of the new document; templates carry none (it is a per-user preference). */
  readonly displayUnit?: DisplayUnit;
}

/**
 * Builds a NEW document from a validated template payload: fresh id, the template's name as title,
 * and the design (pages, page setup, styles, stories, master pages, assets) copied in.
 *
 * The payload is not mutated and shares no object identity with the result (it goes through
 * `parseDocument`, which builds a new object graph). `validateDocument` runs last, so an import can
 * never hand the editor a document it would refuse to open.
 */
export function templateDocument(
  payload: TemplatePayload,
  manifest: OpubTemplateManifest,
  options: TemplateDocumentOptions,
): Document {
  const requestedTitle = options.title?.trim() ?? "";
  const document = parseDocument({
    schemaVersion: 1,
    id: options.id,
    title: requestedTitle.length > 0 ? requestedTitle : manifest.name.trim(),
    displayUnit: options.displayUnit ?? "pt",
    pageSetup: payload.pageSetup,
    styles: payload.styles,
    masterPages: payload.masterPages,
    stories: payload.stories,
    pages: payload.pages,
    assets: payload.assets,
  });
  assertValidDocument(document);
  return document;
}
