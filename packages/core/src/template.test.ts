/**
 * Portable `.opub-template` format (#198).
 *
 * Two claims are under test, in the order a user meets them:
 *
 *   1. **The round trip is lossless for the design.** Export takes the pages, page setup, styles,
 *      stories, master pages and asset bytes; import rebuilds a document whose pages and styles are
 *      `toEqual` the source. The document's own identity (id, title), its display unit and its
 *      mail-merge rows are *not* in the file, and the open document is never touched.
 *   2. **Wrong input fails as the wrong kind.** The `.opub` and `.opub-template` containers are the
 *      same ZIP; the manifest `kind` is what separates them, so each opener refuses the other's file
 *      with a specific code, and a newer `formatVersion` is refused before any field is read.
 */
import { unzipSync, zipSync } from "fflate";
import { describe, expect, it } from "vitest";

import {
  OPUB_TEMPLATE_FORMAT_VERSION,
  OPUB_TEMPLATE_KIND,
  OpubTemplateManifestSchema,
  TEMPLATE_PAYLOAD_ENTRY,
  TemplatePayloadSchema,
  deserializeOpubTemplate,
  serializeOpubTemplate,
  templateDocument,
  templatePayloadFromDocument,
} from "./template.js";
import { OpubError, deserializeOpub, serializeOpub, sha256Hex } from "./opub.js";
import { parseDocument, type Document, type DocumentInput } from "./schema.js";

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

/** 1×1 transparent PNG. The bytes only need to be stable — nothing here decodes an image. */
const PNG_BYTES = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
    "base64",
  ),
);

const FIXED_NOW = () => new Date(Date.UTC(2026, 11, 23, 9, 0, 0));

/**
 * A document with everything a template has to carry: two pages, a master page, named paragraph and
 * character styles, a linked story, an image asset — and the user data a template must drop
 * (title, id, display unit, mail-merge rows).
 */
function documentInput(): DocumentInput {
  return {
    schemaVersion: 1,
    id: "doc_source",
    title: "Quarterly letter",
    displayUnit: "in",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
    },
    styles: {
      paragraph: {
        body: { id: "body", name: "Body", fontSizePt: 11, align: "left", lineHeight: 1.3 },
      },
      character: {
        emphasis: { id: "emphasis", name: "Emphasis", italic: true, color: "#334455" },
      },
    },
    stories: {
      story_1: {
        id: "story_1",
        paragraphs: [
          { id: "p1", styleId: "body", runs: [{ text: "Hello ", styleId: "emphasis" }] },
        ],
      },
    },
    masterPages: { master_1: { id: "master_1", name: "Letterhead", objects: [] } },
    pages: [
      { id: "page_1", masterPageId: "master_1", objects: [] },
      {
        id: "page_2",
        objects: [
          {
            type: "text",
            id: "text_1",
            x: 54,
            y: 72,
            width: 300,
            height: 120,
            storyId: "story_1",
          },
          {
            type: "image",
            id: "img_1",
            x: 420,
            y: 72,
            width: 100,
            height: 100,
            assetId: "logo",
          },
        ],
      },
    ],
    assets: {
      logo: {
        id: "logo",
        filename: "logo.png",
        mimeType: "image/png",
        widthPx: 1,
        heightPx: 1,
        sha256: sha256Hex(PNG_BYTES),
      },
    },
    mailMerge: {
      headers: ["Name"],
      rows: [{ Name: "Ada Lovelace" }],
      activePreviewRowIndex: 0,
    },
  };
}

function sourceDocument(): Document {
  return parseDocument(documentInput());
}

/** Exports the fixture document as template bytes with a fixed clock. */
function templateBytes(document: Document = sourceDocument()): Uint8Array {
  return serializeOpubTemplate({
    payload: templatePayloadFromDocument(document),
    name: "Quarterly letterhead",
    description: "Masthead, footer and body styles",
    assets: { logo: PNG_BYTES },
    now: FIXED_NOW,
  });
}

/** Rewrites one JSON entry of a (store-only, deterministic) archive, leaving everything else. */
function rewriteEntry(
  bytes: Uint8Array,
  entryName: string,
  rewrite: (value: Record<string, unknown>) => unknown,
): Uint8Array {
  const entries = unzip(bytes);
  const text = new TextDecoder().decode(entries[entryName]!);
  const value = JSON.parse(text) as Record<string, unknown>;
  entries[entryName] = new TextEncoder().encode(JSON.stringify(rewrite(value)));
  return buildArchive(entries);
}

function unzip(bytes: Uint8Array): Record<string, Uint8Array> {
  // A store-only ZIP is still a ZIP; reading it through fflate keeps the test honest about what the
  // reader sees rather than reaching into the writer's internals.
  const out: Record<string, Uint8Array> = {};
  for (const [name, data] of Object.entries(unzipSync(bytes))) out[name] = data;
  return out;
}

/** Builds a deterministic archive the way the writers do (store, local-midnight epoch). */
function buildArchive(files: Record<string, Uint8Array>): Uint8Array {
  return zipSync(files, { level: 0, mtime: new Date(1980, 0, 1, 0, 0, 0) });
}

/** The stable `OpubErrorCode` a rejection carries. */
function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof OpubError) return error.code;
    throw error;
  }
  throw new Error("expected the call to throw an OpubError");
}

function messageOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("expected the call to throw");
}

// ---------------------------------------------------------------------------------------------
// Schema derivation
// ---------------------------------------------------------------------------------------------

describe(".opub-template schema", () => {
  it("derives the payload from DocumentSchema — no user-owned field is part of a template", () => {
    const payload = templatePayloadFromDocument(sourceDocument());

    expect(Object.keys(payload).sort()).toEqual([
      "assets",
      "masterPages",
      "pageSetup",
      "pages",
      "schemaVersion",
      "stories",
      "styles",
    ]);
    for (const excluded of ["id", "title", "displayUnit", "mailMerge"]) {
      expect(TemplatePayloadSchema.safeParse({ ...payload, ...{ [excluded]: "x" } }).success).toBe(
        true,
      );
      expect(Object.hasOwn(payload, excluded)).toBe(false);
    }

    // The payload applies the document's own defaults, so pages carry `guides` etc. exactly as a
    // parsed document does.
    expect(payload.pages).toEqual(sourceDocument().pages);
  });

  it("pins the template manifest's kind and format version", () => {
    expect(OPUB_TEMPLATE_KIND).toBe("opub-template");
    expect(OPUB_TEMPLATE_FORMAT_VERSION).toBe(1);
    expect(TEMPLATE_PAYLOAD_ENTRY).toBe("template.json");
    expect(
      OpubTemplateManifestSchema.safeParse({
        kind: "opub-template",
        formatVersion: 1,
        appVersion: "0.0.0",
        createdIso: "2026-12-23T09:00:00.000Z",
        modifiedIso: "2026-12-23T09:00:00.000Z",
        name: "Letterhead",
        description: "",
      }).success,
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// Round trip
// ---------------------------------------------------------------------------------------------

describe("portable .opub-template round trip", () => {
  it("exports a document and imports it back as a NEW document with identical pages and styles", () => {
    const source = sourceDocument();
    const before = JSON.parse(JSON.stringify(source)) as unknown;

    const opened = deserializeOpubTemplate(templateBytes(source));

    expect(opened.manifest.kind).toBe(OPUB_TEMPLATE_KIND);
    expect(opened.manifest.formatVersion).toBe(1);
    expect(opened.manifest.name).toBe("Quarterly letterhead");
    expect(opened.manifest.description).toBe("Masthead, footer and body styles");

    // The design survives byte-for-byte through JSON, and so do the asset bytes.
    expect(opened.payload.pages).toEqual(source.pages);
    expect(opened.payload.styles).toEqual(source.styles);
    expect(opened.payload.stories).toEqual(source.stories);
    expect(opened.payload.masterPages).toEqual(source.masterPages);
    expect(opened.payload.pageSetup).toEqual(source.pageSetup);
    expect(opened.payload.assets).toEqual(source.assets);
    expect(opened.assets["logo"]).toEqual(PNG_BYTES);

    const imported = templateDocument(opened.payload, opened.manifest, { id: "doc_imported" });
    expect(imported.id).toBe("doc_imported");
    expect(imported.title).toBe("Quarterly letterhead");
    expect(imported.pages).toEqual(source.pages);
    expect(imported.styles).toEqual(source.styles);
    // Per-user and per-document state is not carried by a template.
    expect(imported.displayUnit).toBe("pt");
    expect(imported.mailMerge).toBeUndefined();
    expect(imported.id).not.toBe(source.id);

    // Importing never touches the document it came from.
    expect(JSON.parse(JSON.stringify(source))).toEqual(before);
  });

  it("serializes byte-identically for a fixed clock", () => {
    const document = sourceDocument();
    expect(Array.from(templateBytes(document))).toEqual(Array.from(templateBytes(document)));
  });

  it("recomputes each asset digest from the bytes it stores", () => {
    const payload = templatePayloadFromDocument(sourceDocument());
    // A stale digest in the payload (the schema only requires 64 lowercase hex characters).
    const stale = {
      ...payload,
      assets: { logo: { ...payload.assets["logo"]!, sha256: "0".repeat(64) } },
    };

    const bytes = serializeOpubTemplate({
      payload: stale,
      name: "Letterhead",
      assets: { logo: PNG_BYTES },
      now: FIXED_NOW,
    });
    const opened = deserializeOpubTemplate(bytes);
    expect(opened.payload.assets["logo"]!.sha256).toBe(sha256Hex(PNG_BYTES));
  });

  it("accepts a title override and falls back to the template name for a blank one", () => {
    const opened = deserializeOpubTemplate(templateBytes());
    expect(
      templateDocument(opened.payload, opened.manifest, { id: "d1", title: "  March  " }).title,
    ).toBe("March");
    expect(
      templateDocument(opened.payload, opened.manifest, { id: "d1", title: "   " }).title,
    ).toBe("Quarterly letterhead");
  });
});

// ---------------------------------------------------------------------------------------------
// Wrong type / wrong version
// ---------------------------------------------------------------------------------------------

describe(".opub-template rejects the wrong kind of file", () => {
  it("refuses an .opub document imported as a template", () => {
    const documentBytes = serializeOpub({
      document: sourceDocument(),
      assets: { logo: PNG_BYTES },
      now: FIXED_NOW,
    });

    expect(codeOf(() => deserializeOpubTemplate(documentBytes))).toBe("not-an-opub-template");
    expect(messageOf(() => deserializeOpubTemplate(documentBytes))).toContain(
      "is an .opub document, not an .opub-template",
    );
  });

  it("refuses a template opened as a document", () => {
    expect(codeOf(() => deserializeOpub(templateBytes()))).toBe("not-an-opub-document");
  });

  it("refuses a manifest that declares another kind", () => {
    const bytes = rewriteEntry(templateBytes(), "manifest.json", (manifest) => ({
      ...manifest,
      kind: "opub-document",
    }));
    expect(codeOf(() => deserializeOpubTemplate(bytes))).toBe("not-an-opub-template");
    expect(messageOf(() => deserializeOpubTemplate(bytes))).toContain(
      'declares kind "opub-document"',
    );
  });

  it("refuses a template from a newer format version, before reading the payload", () => {
    const bytes = rewriteEntry(templateBytes(), "manifest.json", (manifest) => ({
      ...manifest,
      formatVersion: 2,
      kind: "opub-template",
    }));
    expect(codeOf(() => deserializeOpubTemplate(bytes))).toBe(
      "unsupported-template-format-version",
    );
  });

  it("refuses an archive with no template payload", () => {
    const entries = unzip(templateBytes());
    delete entries[TEMPLATE_PAYLOAD_ENTRY];
    expect(codeOf(() => deserializeOpubTemplate(buildArchive(entries)))).toBe(
      "missing-template-payload",
    );
  });

  it("refuses a payload that is not a document subset", () => {
    const bytes = rewriteEntry(templateBytes(), TEMPLATE_PAYLOAD_ENTRY, (payload) => ({
      ...payload,
      // A page narrower than the 1 pt the schema allows, and no valid `pages` member either.
      pages: [{ id: "page_1", objects: [], guides: [] }],
      pageSetup: {
        widthPt: 0,
        heightPt: 792,
        margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
      },
    }));
    expect(codeOf(() => deserializeOpubTemplate(bytes))).toBe("invalid-template-payload");
  });

  it("refuses a payload that breaks the document invariants", () => {
    const bytes = rewriteEntry(templateBytes(), TEMPLATE_PAYLOAD_ENTRY, (payload) => {
      const pages = payload.pages as unknown[];
      return {
        ...payload,
        // A text frame pointing at a story that is not in the archive: structurally fine, relationally
        // broken — exactly the class of rule `validateDocument` owns.
        stories: {},
        pages,
      };
    });
    expect(codeOf(() => deserializeOpubTemplate(bytes))).toBe("invariant-violation");
  });

  it("refuses stored asset bytes that do not match the declared digest", () => {
    const entries = unzip(templateBytes());
    entries["assets/logo.png"] = new Uint8Array([1, 2, 3, 4]);
    expect(codeOf(() => deserializeOpubTemplate(buildArchive(entries)))).toBe(
      "asset-sha256-mismatch",
    );
  });
});

// ---------------------------------------------------------------------------------------------
// Write-path refusals
// ---------------------------------------------------------------------------------------------

describe(".opub-template write path", () => {
  it("refuses an empty template name", () => {
    expect(
      codeOf(() =>
        serializeOpubTemplate({
          payload: templatePayloadFromDocument(sourceDocument()),
          name: "   ",
          assets: { logo: PNG_BYTES },
        }),
      ),
    ).toBe("invalid-template-name");
  });

  it("refuses bytes for an asset the template does not declare", () => {
    expect(
      codeOf(() =>
        serializeOpubTemplate({
          payload: templatePayloadFromDocument(sourceDocument()),
          name: "Letterhead",
          assets: { logo: PNG_BYTES, stray: new Uint8Array([9]) },
        }),
      ),
    ).toBe("undeclared-asset-bytes");
  });

  it("refuses a declared asset with no bytes", () => {
    expect(
      codeOf(() =>
        serializeOpubTemplate({
          payload: templatePayloadFromDocument(sourceDocument()),
          name: "Letterhead",
          assets: {},
        }),
      ),
    ).toBe("missing-asset-bytes");
  });
});
