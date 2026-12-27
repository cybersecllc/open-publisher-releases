/**
 * Local Business Information profile (issue #260).
 *
 * Two halves, both testable without a browser:
 *
 *   - the `localStorage` store in `apps/web/src/io/businessInfo.ts` — a saved profile must survive a
 *     reload, and an absent/corrupt/hand-edited record must degrade to "no profile" instead of
 *     throwing during app start;
 *   - the pure `applyBusinessInfo(doc, info)` substitution contract the module header documents:
 *     the input document is never mutated, a second application is byte-identical, a document with
 *     no placeholders (or an empty profile) is returned untouched, and a partial profile is refused.
 *
 * The last block goes through the app's one DocumentStore and proves the `ApplyBusinessInfo`
 * command is a single undo step that restores the exact prior document.
 */
import { parseDocument, type BusinessInfo, type DocumentInput } from "@opub/core";
import { TEMPLATE_IDS } from "@opub/templates";
import { beforeEach, describe, expect, it } from "vitest";

import {
  BUSINESS_INFO_KEYS,
  BUSINESS_INFO_STORAGE_KEY,
  EMPTY_BUSINESS_INFO,
  applyBusinessInfo,
  businessInfoDraft,
  businessInfoDraftMatches,
  businessInfoPlaceholders,
  businessInfoStore,
  createBusinessInfoStore,
  draftToBusinessInfo,
  loadBusinessInfo,
  parsePersistedBusinessInfo,
  sameBusinessInfo,
  saveBusinessInfo,
  serializeBusinessInfo,
  type BusinessInfoStorage,
} from "../../apps/web/src/io/businessInfo.js";
import { useDocumentStore } from "../../apps/web/src/state/documentStore.js";
import {
  TEMPLATE_CONTACT_SAMPLES,
  applyBusinessInfo as applyTemplateBusinessInfo,
  businessInfoUpdateCommands,
} from "../../apps/web/src/templates/businessInfo.js";
import { documentFromBuiltinTemplate } from "../../apps/web/src/templates/commands.js";

/** A business card: organization, tagline, address and a three-line contact block. */
const CARD: DocumentInput = {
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
    // A story that uses mail-merge fields, not business placeholders: applying must leave it alone.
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

function memoryStorage(): BusinessInfoStorage & { readonly data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

function fullDraft(): Record<(typeof BUSINESS_INFO_KEYS)[number], string> {
  return {
    organization: FULL.organization ?? "",
    tagline: FULL.tagline ?? "",
    address: FULL.address ?? "",
    phone: FULL.phone ?? "",
    email: FULL.email ?? "",
    website: FULL.website ?? "",
  };
}

describe("Business Information persistence", () => {
  it("round-trips a saved profile through storage, trimmed", () => {
    const storage = memoryStorage();
    const store = createBusinessInfoStore(storage);
    expect(store.getState().info).toEqual(EMPTY_BUSINESS_INFO);

    const draft = { ...fullDraft(), organization: "  Riverside Works  " };
    const saved = store.getState().save(draft);
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    expect(saved.info.organization).toBe("Riverside Works");
    expect(store.getState().info).toEqual(FULL);

    // A second store over the same storage is a simulated reload: same profile, no extra state.
    const reloaded = createBusinessInfoStore(storage);
    expect(reloaded.getState().info).toEqual(FULL);
    expect(loadBusinessInfo(storage)).toEqual(FULL);
    expect(businessInfoDraft(reloaded.getState().info)).toEqual(fullDraft());
  });

  it("drops blank fields rather than storing empty strings", () => {
    const storage = memoryStorage();
    const store = createBusinessInfoStore(storage);
    store.getState().save({ ...fullDraft(), tagline: "   ", website: "" });
    expect(store.getState().info).toEqual({
      organization: FULL.organization,
      address: FULL.address,
      phone: FULL.phone,
      email: FULL.email,
    });
    expect(Object.keys(store.getState().info)).not.toContain("tagline");
  });

  it("clears the profile on this machine", () => {
    const storage = memoryStorage();
    const store = createBusinessInfoStore(storage);
    store.getState().save(fullDraft());
    expect(storage.data.size).toBe(1);
    store.getState().clear();
    expect(store.getState().info).toEqual(EMPTY_BUSINESS_INFO);
    expect(storage.data.has(BUSINESS_INFO_STORAGE_KEY)).toBe(false);
    expect(createBusinessInfoStore(storage).getState().info).toEqual(EMPTY_BUSINESS_INFO);
  });

  it("reads a change written by another tab on reload", () => {
    const storage = memoryStorage();
    const store = createBusinessInfoStore(storage);
    expect(store.getState().info).toEqual(EMPTY_BUSINESS_INFO);
    saveBusinessInfo(storage, { organization: "Riverside Works" });
    store.getState().reload();
    expect(store.getState().info).toEqual({ organization: "Riverside Works" });
  });

  it("falls back to empty defaults for absent or corrupt records, never throwing", () => {
    const overLong = "x".repeat(600);
    const raw = serializeBusinessInfo(FULL);
    const corruptEntries: string[] = [
      "",
      "not json",
      "{",
      "null",
      "[]",
      '"a string"',
      "42",
      JSON.stringify({ schemaVersion: 2, organization: "From the future" }),
      JSON.stringify({ organization: "No version" }),
      JSON.stringify({ schemaVersion: 1, organization: overLong }),
      JSON.stringify({ schemaVersion: 1, organization: { nested: true }, phone: 42 }),
    ];

    for (const entry of corruptEntries) {
      expect(parsePersistedBusinessInfo(entry)).toEqual(EMPTY_BUSINESS_INFO);
    }
    // A record that is valid but holds only unknown fields reads as empty, not as a throw.
    expect(
      parsePersistedBusinessInfo(JSON.stringify({ schemaVersion: 1, unknown: "field" })),
    ).toEqual(EMPTY_BUSINESS_INFO);
    // The good record still reads back (the fallbacks above are not swallowing everything).
    expect(parsePersistedBusinessInfo(raw)).toEqual(FULL);

    const storage = memoryStorage();
    storage.setItem(BUSINESS_INFO_STORAGE_KEY, "{ broken");
    expect(() => createBusinessInfoStore(storage)).not.toThrow();
    expect(createBusinessInfoStore(storage).getState().info).toEqual(EMPTY_BUSINESS_INFO);
  });

  it("survives a storage that refuses to read, write or clear", () => {
    const hostile: BusinessInfoStorage = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("quota");
      },
      removeItem: () => {
        throw new Error("blocked");
      },
    };
    expect(() => createBusinessInfoStore(hostile)).not.toThrow();
    const store = createBusinessInfoStore(hostile);
    expect(store.getState().info).toEqual(EMPTY_BUSINESS_INFO);
    expect(store.getState().save(fullDraft()).ok).toBe(true);
    expect(store.getState().info).toEqual(FULL);
    expect(() => store.getState().clear()).not.toThrow();
    expect(loadBusinessInfo(null)).toEqual(EMPTY_BUSINESS_INFO);
  });

  it("reports a too-long field instead of accepting or throwing", () => {
    const store = createBusinessInfoStore(memoryStorage());
    const result = store.getState().save({ ...fullDraft(), address: "x".repeat(600) });
    expect(result).toEqual({ ok: false, error: "Keep each field under 500 characters." });
    expect(store.getState().info).toEqual(EMPTY_BUSINESS_INFO);
  });

  it("normalises a draft the same way a save does", () => {
    const info = draftToBusinessInfo({ ...fullDraft(), phone: "  " });
    expect(info.phone).toBeUndefined();
    expect(sameBusinessInfo(info, { ...FULL, phone: undefined })).toBe(true);
    expect(businessInfoDraftMatches(fullDraft(), andWithout(FULL, "tagline"))).toBe(false);
    expect(businessInfoDraftMatches(fullDraft(), FULL)).toBe(true);
  });
});

/** `FULL` minus one key — a small readability helper for the comparison test above. */
function andWithout(info: BusinessInfo, key: keyof BusinessInfo): BusinessInfo {
  const copy: Record<string, string> = {};
  for (const candidate of BUSINESS_INFO_KEYS) {
    if (candidate === key) continue;
    const value = info[candidate];
    if (value !== undefined) copy[candidate] = value;
  }
  return copy;
}

describe("applyBusinessInfo contract", () => {
  it("returns a substituted document without mutating its input", () => {
    const doc = parseDocument(CARD);
    const snapshot = JSON.stringify(doc);

    const result = applyBusinessInfo(doc, FULL);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.document).not.toBe(doc);
    // Purity: the caller's document still deep-equals the snapshot taken before the call.
    expect(JSON.stringify(doc)).toBe(snapshot);
    expect(texts(doc, "s-card")).toEqual([
      "{{organization}}",
      "{{tagline}}",
      "{{address}}",
      "{{email}}\n{{phone}}\n{{website}}",
    ]);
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
  });

  it("is idempotent: a second application is byte-identical", () => {
    const doc = parseDocument(CARD);
    const once = applyBusinessInfo(doc, FULL);
    expect(once.ok).toBe(true);
    if (!once.ok) return;

    const twice = applyBusinessInfo(once.document, FULL);
    expect(twice.ok).toBe(true);
    if (!twice.ok) return;

    expect(JSON.stringify(twice.document)).toBe(JSON.stringify(once.document));
    // Nothing left to rewrite, so the second call returns the same document object.
    expect(twice.document).toBe(once.document);
    expect(twice.applied).toEqual([]);
    expect(businessInfoPlaceholders(twice.document)).toEqual([]);
  });

  it("leaves a document it has no fields for untouched", () => {
    const doc = parseDocument({
      ...CARD,
      stories: {
        "s-merge": {
          id: "s-merge",
          paragraphs: [{ id: "p-name", runs: [{ text: "{{FirstName}} {{LastName}}" }] }],
        },
      },
      pages: [{ id: "pg-merge", guides: [], objects: [] }],
    });
    const result = applyBusinessInfo(doc, FULL);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.document).toBe(doc);
    expect(result.applied).toEqual([]);
  });

  it("leaves a template's sample copy alone until a profile exists", () => {
    const doc = parseDocument(CARD);
    const result = applyBusinessInfo(doc, EMPTY_BUSINESS_INFO);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.document).toBe(doc);
    expect(texts(result.document, "s-card")[0]).toBe("{{organization}}");
  });

  it("refuses a partial profile and names every unresolved key", () => {
    const doc = parseDocument(CARD);
    const result = applyBusinessInfo(doc, { organization: "Riverside Works" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.unresolved).toEqual(["tagline", "address", "email", "phone", "website"]);
    // The caller still holds the untouched document.
    expect(texts(doc, "s-card")[0]).toBe("{{organization}}");
  });

  it("leaves non-business mail-merge fields as authored", () => {
    const doc = parseDocument(CARD);
    const result = applyBusinessInfo(doc, FULL);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(texts(result.document, "s-merge")).toEqual(["{{FirstName}} {{LastName}}"]);
  });
});

describe("business information fills a newly created bundle template (#260)", () => {
  const PROFILE: BusinessInfo = {
    organization: "Acme Letterpress",
    tagline: "Wedding stationery, since 1998",
    address: "88 Kiln Street\nPortland, OR 97209",
    phone: "(555) 010-0000",
    email: "hello@acmeletterpress.example",
    website: "acmeletterpress.example",
  };

  /** Every run text in every story, so a template can be searched as a text corpus. */
  function allText(doc: ReturnType<typeof parseDocument>): string {
    return Object.values(doc.stories)
      .flatMap((story) => story.paragraphs)
      .map((paragraph) => paragraph.runs.map((run) => run.text).join(""))
      .join("\n");
  }

  beforeEach(() => {
    businessInfoStore.getState().replace({});
  });

  it("keeps a template exactly as authored when no profile is saved", () => {
    const doc = documentFromBuiltinTemplate("business-cards");
    // The same template created with an explicitly empty profile: with no saved profile the two
    // documents must be textually identical, i.e. nothing was substituted and nothing was blanked.
    const authored = documentFromBuiltinTemplate("business-cards", undefined, {});

    // The shipped sample copy is still there: a user who never filled the form sees the template
    // the designer made, not a document full of literals or blanks.
    expect(allText(doc)).toContain("Riverside Works");
    expect(allText(doc)).toContain("jordan@riversideworks.example");
    expect(allText(doc)).toBe(allText(authored));
  });

  it("substitutes the profile into the sample contact copy on creation", () => {
    businessInfoStore.getState().replace(PROFILE);
    const text = allText(documentFromBuiltinTemplate("business-cards"));

    expect(text).toContain("Acme Letterpress");
    expect(text).toContain("hello@acmeletterpress.example");
    // The sample copy the profile replaced is gone, so nothing reads as a placeholder left behind.
    expect(text).not.toContain("jordan@riversideworks.example");
  });

  it("fills only the fields the profile actually has", () => {
    businessInfoStore.getState().replace({ phone: "(555) 010-0000" });
    const text = allText(documentFromBuiltinTemplate("business-cards"));

    expect(text).toContain("(555) 010-0000");
    // An empty profile field leaves its sample copy alone rather than blanking it.
    expect(text).toContain("Riverside Works");
    expect(text).toContain("jordan@riversideworks.example");
  });

  it("is pure and idempotent: the input is untouched and a second fill is a no-op", () => {
    const input = documentFromBuiltinTemplate("tri-fold-brochure", undefined, {});
    const snapshot = JSON.parse(JSON.stringify(input)) as unknown;

    const first = applyTemplateBusinessInfo(input, PROFILE);
    const second = applyTemplateBusinessInfo(first.document, PROFILE);

    expect(JSON.parse(JSON.stringify(input))).toEqual(snapshot);
    expect(second.document).toBe(first.document);
    expect(second.applied).toEqual([]);
    expect(first.applied.length).toBeGreaterThan(0);
  });

  it("declares only samples the bundled templates actually author", () => {
    // The table is only honest if each sample it lists is really in a bundled template: a template
    // that changes its sample copy then fails here instead of silently never filling.
    const corpus = TEMPLATE_IDS.map((id) => allText(documentFromBuiltinTemplate(id))).join("\n");
    for (const sample of TEMPLATE_CONTACT_SAMPLES) {
      expect(corpus, `sample for ${sample.key} is missing from every bundled template`).toContain(
        sample.text,
      );
    }
  });
});

describe("ApplyBusinessInfo through the document store", () => {
  beforeEach(() => {
    useDocumentStore.getState().setDocument(parseDocument(CARD));
  });

  it("is one undo step that returns the exact prior document", () => {
    const store = useDocumentStore.getState();
    const before = JSON.parse(JSON.stringify(store.document)) as unknown;

    store.executeCommand({ type: "ApplyBusinessInfo", info: FULL });

    const applied = useDocumentStore.getState();
    expect(applied.canUndo).toBe(true);
    expect(texts(applied.document, "s-card")[0]).toBe("Riverside Works");
    expect(texts(applied.document, "s-merge")).toEqual(["{{FirstName}} {{LastName}}"]);

    useDocumentStore.getState().undo();

    const undone = useDocumentStore.getState();
    expect(undone.document).toEqual(before);
    expect(texts(undone.document, "s-card")[0]).toBe("{{organization}}");
    expect(undone.canUndo).toBe(false);
  });

  it("refuses a profile with a missing field without changing the document", () => {
    const store = useDocumentStore.getState();
    store.executeCommand({ type: "ApplyBusinessInfo", info: { organization: "Riverside Works" } });
    const after = useDocumentStore.getState();
    expect(texts(after.document, "s-card")[0]).toBe("{{organization}}");
    expect(after.canUndo).toBe(false);
  });
});

/**
 * A template-shaped document with the bundled sample contact copy — no `{{tokens}}` — spread over
 * two stories, which is what a Tri-Fold Brochure looks like once it is open.
 */
const SAMPLE_COPY: DocumentInput = {
  schemaVersion: 1,
  id: "fx-sample",
  title: "Sample Copy",
  displayUnit: "in",
  pageSetup: {
    widthPt: 324,
    heightPt: 216,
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
    "s-cover": {
      id: "s-cover",
      paragraphs: [
        { id: "p-org", styleId: "body", runs: [{ text: "Riverside Works", fontWeight: 700 }] },
        {
          id: "p-contact",
          styleId: "body",
          runs: [{ text: "(951) 555-0142\njordan@riversideworks.example" }],
        },
      ],
    },
    "s-inside": {
      id: "s-inside",
      paragraphs: [
        { id: "p-org-2", styleId: "body", runs: [{ text: "Riverside Works" }] },
        { id: "p-addr", styleId: "body", runs: [{ text: "14 Mill Lane\nRiverside, CA 92501" }] },
      ],
    },
  },
  masterPages: {},
  pages: [
    {
      id: "pg-outside",
      guides: [],
      objects: [
        { id: "tf-cover", type: "text", x: 9, y: 9, width: 150, height: 100, storyId: "s-cover" },
      ],
    },
    {
      id: "pg-inside",
      guides: [],
      objects: [
        { id: "tf-inside", type: "text", x: 9, y: 9, width: 150, height: 100, storyId: "s-inside" },
      ],
    },
  ],
  assets: {},
};

const BATCH_PROFILE: BusinessInfo = {
  organization: "Acme Letterpress",
  address: "88 Kiln Street\nPortland, OR 97209",
  phone: "(555) 010-0000",
  email: "hello@acmeletterpress.example",
};

/** How many times `needle` appears across every run of every story — the observable to revert. */
function countText(doc: ReturnType<typeof parseDocument>, needle: string): number {
  const corpus = Object.values(doc.stories)
    .flatMap((story) => story.paragraphs)
    .map((paragraph) => paragraph.runs.map((run) => run.text).join(""))
    .join("\n");
  return corpus.split(needle).length - 1;
}

describe("Apply to current document is one undo step (#588)", () => {
  beforeEach(() => {
    useDocumentStore.getState().setDocument(parseDocument(SAMPLE_COPY));
  });

  it("substitutes every sample-copy occurrence and a single undo restores the count", () => {
    const plan = businessInfoUpdateCommands(useDocumentStore.getState().document, BATCH_PROFILE);
    // Two stories hold sample copy, so the batch really is more than one command.
    expect(plan.commands.map((command) => command.type)).toEqual(["UpdateText", "UpdateText"]);
    expect(plan.applied).toEqual(["organization", "address", "phone", "email"]);

    const before = countText(useDocumentStore.getState().document, "Riverside Works");
    expect(before).toBe(2);

    useDocumentStore.getState().executeBatch(plan.commands);

    const applied = useDocumentStore.getState();
    expect(countText(applied.document, "Riverside Works")).toBe(0);
    expect(countText(applied.document, "Acme Letterpress")).toBe(2);
    expect(countText(applied.document, "(951) 555-0142")).toBe(0);
    expect(applied.canUndo).toBe(true);

    // ONE undo, not one per command: this is the claim that would fail if the batch were split.
    useDocumentStore.getState().undo();

    const undone = useDocumentStore.getState();
    expect(countText(undone.document, "Riverside Works")).toBe(before);
    expect(countText(undone.document, "Acme Letterpress")).toBe(0);
    expect(undone.document).toEqual(parseDocument(SAMPLE_COPY));
    expect(undone.canUndo).toBe(false);
  });

  it("leaves half the document filled if the same commands are dispatched one at a time", () => {
    // The control case: the commands, not the substitution, must be what makes one undo enough.
    const { commands } = businessInfoUpdateCommands(
      useDocumentStore.getState().document,
      BATCH_PROFILE,
    );
    for (const command of commands) useDocumentStore.getState().executeCommand(command);

    useDocumentStore.getState().undo();

    // One undo only reached the newest story; the older substitution is still there.
    expect(countText(useDocumentStore.getState().document, "Riverside Works")).toBe(1);
  });

  it("plans nothing for a document that has no sample copy or placeholders", () => {
    useDocumentStore.getState().setDocument(parseDocument(CARD));
    const plan = businessInfoUpdateCommands(
      useDocumentStore.getState().document,
      EMPTY_BUSINESS_INFO,
    );
    expect(plan.commands).toEqual([]);
    expect(plan.applied).toEqual([]);
  });
});
