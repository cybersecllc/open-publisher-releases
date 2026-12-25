/**
 * Portable `.opub-template` round trip (issue #198, `docs/SPEC.md` §3.4).
 *
 * The bytes come from the same `@opub/core` container the editor's `.opub` I/O uses, so these tests
 * drive the real writer and reader through the web wrapper: a saved custom template is exported,
 * read back, and re-exported. The assertions are deliberately about bytes and documents, not about
 * the UI: exporting the same record twice must give identical files, an imported template must
 * carry the same design and the same asset bytes, and a file of the wrong kind or a damaged one
 * must be refused with a stable container code (the picker turns that code into plain language).
 */
import {
  OpubError,
  deserializeOpubTemplate,
  parseDocument,
  serializeOpub,
  sha256Hex,
  type Document,
} from "@opub/core";
import { describe, expect, it } from "vitest";

import { createStarterDocument } from "../../apps/web/src/state/starterDocument.js";
import { createCustomTemplateRecord } from "../../apps/web/src/templates/customTemplates.js";
import {
  exportTemplateFile,
  importTemplateFile,
  templateFileName,
} from "../../apps/web/src/templates/portableTemplates.js";

const FIXED_TIME = new Date("2026-12-21T12:00:00.000Z");

/** A 1×1 RGBA PNG — the container only cares that the bytes are an image. */
const PNG_BYTES = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
    "base64",
  ),
);

const PHOTO = "asset_photo";

/** Starter document plus one image frame that references `PHOTO`. */
function documentWithImage(): Document {
  const base = createStarterDocument({ title: "Quarterly letter" });
  const page = base.pages[0]!;
  return parseDocument({
    ...base,
    assets: {
      [PHOTO]: {
        id: PHOTO,
        filename: "photo.png",
        mimeType: "image/png",
        widthPx: 1,
        heightPx: 1,
        sha256: sha256Hex(PNG_BYTES),
      },
    },
    pages: [
      {
        ...page,
        objects: [
          ...page.objects,
          {
            id: "photo-frame",
            type: "image",
            x: 100,
            y: 100,
            width: 120,
            height: 80,
            assetId: PHOTO,
            fit: "stretch",
          },
        ],
      },
    ],
  });
}

function recordWithAsset() {
  return createCustomTemplateRecord(
    documentWithImage(),
    { [PHOTO]: PNG_BYTES },
    {
      id: "tpl_portable",
      name: "  Quarterly letterhead  ",
      description: "  Masthead and footer  ",
      now: () => FIXED_TIME,
    },
  );
}

describe("portable .opub-template export", () => {
  it("names the file after the template through the same sanitiser as a .opub save", () => {
    expect(templateFileName("Quarterly letterhead")).toBe("Quarterly letterhead.opub-template");
    expect(templateFileName("  Q3 / letterhead  ")).toBe("Q3 - letterhead.opub-template");
    expect(templateFileName("")).toBe("Untitled.opub-template");
  });

  it("is deterministic: two exports of one record are byte-identical", () => {
    const record = recordWithAsset();
    const first = exportTemplateFile(record);
    const second = exportTemplateFile(record);
    expect(first.fileName).toBe("Quarterly letterhead.opub-template");
    expect(Buffer.from(first.bytes).equals(Buffer.from(second.bytes))).toBe(true);
  });

  it("carries the design but not the document's identity or mail-merge rows", () => {
    const record = recordWithAsset();
    const { payload, manifest } = deserializeOpubTemplate(exportTemplateFile(record).bytes);

    expect(manifest.name).toBe("Quarterly letterhead");
    expect(manifest.description).toBe("Masthead and footer");
    expect(manifest.createdIso).toBe(FIXED_TIME.toISOString());
    // The template is a subset of DocumentSchema, so these keys cannot exist at all.
    expect(Object.hasOwn(payload, "id")).toBe(false);
    expect(Object.hasOwn(payload, "title")).toBe(false);
    expect(Object.hasOwn(payload, "mailMerge")).toBe(false);
    expect(payload.pages).toEqual(record.document.pages);
    expect(payload.assets[PHOTO]?.sha256).toBe(sha256Hex(PNG_BYTES));
  });
});

describe("portable .opub-template import", () => {
  it("round-trips the document and its asset bytes", () => {
    const record = recordWithAsset();
    const file = exportTemplateFile(record);
    const imported = importTemplateFile(file.bytes, {
      id: "tpl_imported",
      now: () => FIXED_TIME,
    });

    expect(imported.id).toBe("tpl_imported");
    // A fresh document id is minted and the template's name becomes the title.
    expect(imported.document.id).toBe("tpl_imported");
    expect(imported.document.title).toBe("Quarterly letterhead");
    expect(imported.name).toBe("Quarterly letterhead");
    expect(imported.description).toBe("Masthead and footer");
    expect(imported.savedAtIso).toBe(FIXED_TIME.toISOString());

    // The design is byte-for-byte the exported document's design.
    expect(imported.document.pages).toEqual(record.document.pages);
    expect(imported.document.pageSetup).toEqual(record.document.pageSetup);
    expect(imported.document.styles).toEqual(record.document.styles);
    expect(imported.document.stories).toEqual(record.document.stories);
    expect(imported.document.masterPages).toEqual(record.document.masterPages);
    expect(imported.document.assets).toEqual(record.document.assets);

    // Assets must survive the trip: the same bytes under the same id.
    expect(Object.keys(imported.assets)).toEqual([PHOTO]);
    expect(Buffer.from(imported.assets[PHOTO]!).equals(Buffer.from(PNG_BYTES))).toBe(true);

    // Re-exporting what was imported gives the input bytes back, unchanged.
    const again = exportTemplateFile(imported);
    expect(again.fileName).toBe(file.fileName);
    expect(Buffer.from(again.bytes).equals(Buffer.from(file.bytes))).toBe(true);
  });

  it("refuses an .opub document with the kind discriminant, before parsing anything", () => {
    const document = createStarterDocument({ title: "Not a template" });
    const opub = serializeOpub({ document, assets: {}, now: () => FIXED_TIME });

    expect(() => importTemplateFile(opub)).toThrow(OpubError);
    try {
      importTemplateFile(opub);
    } catch (error) {
      expect((error as OpubError).code).toBe("not-an-opub-template");
    }
  });

  it("refuses a file that is not a ZIP at all", () => {
    expect(() => importTemplateFile(new TextEncoder().encode("not a zip archive"))).toThrow(
      OpubError,
    );
    try {
      importTemplateFile(new TextEncoder().encode("not a zip archive"));
    } catch (error) {
      expect((error as OpubError).code).toBe("unreadable-zip");
    }
  });
});
