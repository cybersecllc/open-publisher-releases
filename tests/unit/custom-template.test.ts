/**
 * Unit tests for "Save as template": the envelope, schema revival and the storage round trip.
 *
 * Everything runs against the in-memory store, so no browser or fake-indexeddb package is needed —
 * that is the point of keeping IndexedDB behind the `CustomTemplateStore` seam.
 */
import { describe, expect, it } from "vitest";

import {
  CUSTOM_TEMPLATE_SCHEMA_VERSION,
  CustomTemplateError,
  createCustomTemplateRecord,
  createMemoryCustomTemplateStore,
  isCustomTemplateRecord,
  reviveCustomTemplate,
} from "../../apps/web/src/templates/customTemplates.js";
import { customTemplateRow } from "../../apps/web/src/templates/picker.js";
import { createStarterDocument } from "../../apps/web/src/state/starterDocument.js";

const FIXED_TIME = new Date("2026-12-21T12:00:00.000Z");

function fixtureDocument() {
  return createStarterDocument({ title: "Quarterly letter" });
}

describe("custom template records", () => {
  it("round-trips a saved document and its asset bytes through the store", async () => {
    const store = createMemoryCustomTemplateStore();
    const document = fixtureDocument();
    const bytes = new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>");
    const record = createCustomTemplateRecord(
      document,
      { asset_logo: bytes },
      {
        id: "tpl_roundtrip",
        name: "  Quarterly letterhead  ",
        description: "  Masthead and footer  ",
        now: () => FIXED_TIME,
      },
    );

    expect(record.schemaVersion).toBe(CUSTOM_TEMPLATE_SCHEMA_VERSION);
    expect(record.name).toBe("Quarterly letterhead");
    expect(record.description).toBe("Masthead and footer");
    expect(record.savedAtIso).toBe(FIXED_TIME.toISOString());

    await store.save(record);
    const listed = await store.list();
    expect(listed).toHaveLength(1);

    const revived = reviveCustomTemplate(listed[0]);
    expect(revived.document).toEqual(document);
    expect(revived.name).toBe("Quarterly letterhead");
    expect(revived.assets["asset_logo"]).toEqual(bytes);

    const fetched = reviveCustomTemplate(await store.get("tpl_roundtrip"));
    expect(fetched.document.title).toBe("Quarterly letter");

    // The picker row follows the revived record, so the Custom group shows the saved name.
    const row = customTemplateRow({
      id: revived.id,
      name: revived.name,
      description: revived.description,
      pageCount: revived.document.pages.length,
      savedAtIso: revived.savedAtIso,
    });
    expect(row.title).toBe("Quarterly letterhead");
    expect(row.pageCount).toBe(document.pages.length);
    expect(row.groupLabel).toBe("Custom");

    await store.remove("tpl_roundtrip");
    expect(await store.get("tpl_roundtrip")).toBeUndefined();
  });

  it("refuses an unnamed template", () => {
    expect(() =>
      createCustomTemplateRecord(fixtureDocument(), {}, { name: "   ", now: () => FIXED_TIME }),
    ).toThrow(CustomTemplateError);
    try {
      createCustomTemplateRecord(fixtureDocument(), {}, { name: "" });
    } catch (error) {
      expect(error).toBeInstanceOf(CustomTemplateError);
      expect((error as CustomTemplateError).code).toBe("empty-template-name");
    }
  });

  it("rejects a record from another envelope version instead of guessing", () => {
    const record = createCustomTemplateRecord(
      fixtureDocument(),
      {},
      {
        id: "tpl_v2",
        name: "Future template",
        now: () => FIXED_TIME,
      },
    );
    expect(isCustomTemplateRecord(record)).toBe(true);

    expect(() => reviveCustomTemplate({ ...record, schemaVersion: 99 })).toThrow(
      /schemaVersion 99/,
    );

    const { name: _name, ...missingName } = record;
    void _name;
    expect(isCustomTemplateRecord(missingName)).toBe(false);
    expect(() => reviveCustomTemplate(missingName)).toThrow(/missing required fields/);
  });

  it("rejects a stored document that no longer validates", () => {
    const record = createCustomTemplateRecord(
      fixtureDocument(),
      {},
      {
        id: "tpl_broken",
        name: "Broken",
        now: () => FIXED_TIME,
      },
    );
    const broken = {
      ...record,
      document: { ...record.document, pages: "not-an-array" },
    };
    expect(() => reviveCustomTemplate(broken)).toThrow(/invalid document/);
  });

  it("rejects asset bytes that are not a Uint8Array", () => {
    const record = createCustomTemplateRecord(
      fixtureDocument(),
      {},
      {
        id: "tpl_bad_asset",
        name: "Bad asset",
        now: () => FIXED_TIME,
      },
    );
    const broken = { ...record, assets: { asset_logo: "not-bytes" } };
    expect(() => reviveCustomTemplate(broken)).toThrow(/not a byte array/);
  });
});
