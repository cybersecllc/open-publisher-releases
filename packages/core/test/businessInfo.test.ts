import { describe, expect, it } from "vitest";

import {
  BUSINESS_INFO_KEYS,
  CommandError,
  DocumentStore,
  applyBusinessInfo,
  applyCommand,
  businessInfoPlaceholders,
  businessInfoToken,
  parseBusinessInfo,
  parseDocument,
  type BusinessInfo,
  type DocumentInput,
} from "@opub/core";

/** A business card body: organization, tagline, and a three-line contact block. */
const card: DocumentInput = {
  schemaVersion: 1,
  id: "fx-card",
  title: "Business Card",
  displayUnit: "in",
  pageSetup: {
    widthPt: 252,
    heightPt: 144,
    facingPages: false,
    margins: { top: 9, bottom: 9, inside: 9, outside: 9 },
    bleedPt: 0,
    columns: { count: 1, gutterPt: 12 },
  },
  styles: {
    paragraph: { body: { id: "body", name: "Body", lineHeight: 1.2 } },
    character: {},
  },
  stories: {
    "s-card": {
      id: "s-card",
      paragraphs: [
        { id: "p-org", styleId: "body", runs: [{ text: "{{organization}}", fontWeight: 700 }] },
        { id: "p-tag", styleId: "body", runs: [{ text: "{{tagline}}" }] },
        { id: "p-addr", styleId: "body", runs: [{ text: "{{address}}" }] },
        {
          id: "p-contact",
          styleId: "body",
          runs: [{ text: "{{email}}\n{{phone}}\n{{website}}" }],
        },
      ],
    },
    // A merge story that deliberately uses a mail-merge field, not a business-info placeholder.
    "s-merge": {
      id: "s-merge",
      paragraphs: [{ id: "p-name", runs: [{ text: "{{FirstName}} {{LastName}}" }] }],
    },
  },
  masterPages: {},
  pages: [
    {
      id: "pg-card",
      guides: [],
      objects: [
        {
          id: "tf-card",
          type: "text",
          x: 9,
          y: 9,
          width: 234,
          height: 126,
          storyId: "s-card",
        },
        { id: "tf-merge", type: "text", x: 9, y: 126, width: 234, height: 12, storyId: "s-merge" },
      ],
    },
  ],
  assets: {},
};

const FULL: BusinessInfo = {
  organization: "Riverside Works",
  tagline: "Printmaking · ceramics · letterpress",
  address: "14 Mill Lane\nRiverside, CA 92501",
  phone: "(951) 555-0142",
  email: "hello@riversideworks.example",
  website: "riversideworks.example",
};

function texts(doc: ReturnType<typeof parseDocument>, storyId: string): string[] {
  return doc.stories[storyId]!.paragraphs.map((paragraph) =>
    paragraph.runs.map((run) => run.text).join(""),
  );
}

describe("BusinessInfo records", () => {
  it("publishes the six profile keys in a stable order", () => {
    expect(BUSINESS_INFO_KEYS).toEqual([
      "organization",
      "tagline",
      "address",
      "phone",
      "email",
      "website",
    ]);
    expect(businessInfoToken("phone")).toBe("{{phone}}");
  });

  it("trims values and drops blank fields, so whitespace is not a value", () => {
    const info = parseBusinessInfo({
      organization: "  Riverside Works  ",
      phone: "   ",
      email: "hello@riversideworks.example",
      website: 42,
    });

    expect(info).toEqual({
      organization: "Riverside Works",
      email: "hello@riversideworks.example",
    });
  });

  it("reads business placeholders from the document in first-appearance order", () => {
    const doc = parseDocument(card);

    expect(businessInfoPlaceholders(doc)).toEqual([
      "organization",
      "tagline",
      "address",
      "email",
      "phone",
      "website",
    ]);
  });
});

describe("applyBusinessInfo", () => {
  it("substitutes every placeholder from a full profile and keeps run styles", () => {
    const doc = parseDocument(card);
    const result = applyBusinessInfo(doc, FULL);

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected a resolved document");
    expect(result.applied).toEqual([
      "organization",
      "tagline",
      "address",
      "email",
      "phone",
      "website",
    ]);
    expect(texts(result.document, "s-card")).toEqual([
      "Riverside Works",
      "Printmaking · ceramics · letterpress",
      "14 Mill Lane\nRiverside, CA 92501",
      "hello@riversideworks.example\n(951) 555-0142\nriversideworks.example",
    ]);
    expect(result.document.stories["s-card"]!.paragraphs[0]!.runs[0]!.fontWeight).toBe(700);
    // The input document is untouched.
    expect(texts(doc, "s-card")[0]).toBe("{{organization}}");
  });

  it("leaves mail-merge fields that are not business info alone", () => {
    const doc = parseDocument(card);
    const result = applyBusinessInfo(doc, FULL);

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected a resolved document");
    expect(texts(result.document, "s-merge")).toEqual(["{{FirstName}} {{LastName}}"]);
  });

  it("rejects a partial profile and lists every unresolved key", () => {
    const doc = parseDocument(card);
    const result = applyBusinessInfo(doc, {
      organization: "Riverside Works",
      email: "hello@riversideworks.example",
    });

    expect(result).toEqual({
      ok: false,
      unresolved: ["tagline", "address", "phone", "website"],
    });
    expect(texts(doc, "s-card")[0]).toBe("{{organization}}");
  });

  it("treats a whitespace-only field as unresolved", () => {
    const doc = parseDocument(card);
    const result = applyBusinessInfo(doc, { ...FULL, phone: "   " });

    expect(result).toEqual({ ok: false, unresolved: ["phone"] });
  });

  it("leaves the document untouched when no profile is saved", () => {
    const doc = parseDocument(card);
    const result = applyBusinessInfo(doc, {});

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected the untouched document");
    expect(result.document).toBe(doc);
    expect(result.applied).toEqual([]);
    expect(texts(doc, "s-card")[0]).toBe("{{organization}}");
  });

  it("accepts a document that has no business placeholders", () => {
    const doc = parseDocument(card);
    const plain = parseDocument({ ...card, stories: { "s-merge": doc.stories["s-merge"]! } });
    const result = applyBusinessInfo(plain, FULL);

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected a resolved document");
    expect(result.applied).toEqual([]);
    expect(result.document).toBe(plain);
  });

  it("honours the mail-merge escape, so {{{{organization}} stays literal", () => {
    const doc = parseDocument({
      ...card,
      stories: {
        "s-card": {
          id: "s-card",
          paragraphs: [{ id: "p-org", runs: [{ text: "{{{{organization}}" }] }],
        },
      },
    });

    expect(businessInfoPlaceholders(doc)).toEqual([]);
    const result = applyBusinessInfo(doc, FULL);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected a resolved document");
    expect(result.document).toBe(doc);
  });
});

describe("ApplyBusinessInfo command", () => {
  it("applies the profile through the typed command engine and undoes cleanly", () => {
    const doc = parseDocument(card);
    const { document, patches, inversePatches } = applyCommand(doc, {
      type: "ApplyBusinessInfo",
      info: FULL,
    });

    expect(texts(document, "s-card")[0]).toBe("Riverside Works");
    expect(patches.length).toBeGreaterThan(0);
    expect(inversePatches.length).toBeGreaterThan(0);
    expect(texts(doc, "s-card")[0]).toBe("{{organization}}");

    // The store records one undo step, and undoing it restores every placeholder.
    const store = new DocumentStore({ initialDocument: doc });
    store.execute({ type: "ApplyBusinessInfo", info: FULL });
    expect(texts(store.getDocument(), "s-card")[0]).toBe("Riverside Works");
    store.undo();
    expect(texts(store.getDocument(), "s-card")[0]).toBe("{{organization}}");
  });

  it("rejects with a CommandError naming the unresolved placeholders", () => {
    const doc = parseDocument(card);
    let caught: unknown;
    try {
      applyCommand(doc, { type: "ApplyBusinessInfo", info: { organization: "Riverside Works" } });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(CommandError);
    const commandError = caught as CommandError;
    expect(commandError.code).toBe("unresolved-placeholders");
    expect(commandError.details).toEqual(["tagline", "address", "phone", "email", "website"]);
    expect(commandError.message).toContain("tagline");
    // The document is left exactly as it was.
    expect(texts(doc, "s-card")[0]).toBe("{{organization}}");
  });

  it("rejects a command whose info is not a business-info record", () => {
    const doc = parseDocument(card);
    let caught: unknown;
    try {
      applyCommand(doc, {
        type: "ApplyBusinessInfo",
        info: { organization: 7 } as unknown as BusinessInfo,
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(CommandError);
    expect((caught as CommandError).code).toBe("invalid-command");
  });
});
