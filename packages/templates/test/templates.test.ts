import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

import {
  BUNDLED_FAMILIES,
  BUNDLED_FONTS,
  QUARTER_FOLD_PANEL,
  TEMPLATE_IDS,
  TEMPLATE_MANIFEST,
  createTemplate,
  isTemplateId,
  loadFontRegistry,
  type FontBinaryLoader,
  type FontRegistry,
  type TemplateId,
} from "@opub/templates";
import {
  deserializeOpub,
  listMergeFields,
  parseDocument,
  serializeOpub,
  validateDocument,
  violationPathString,
  type Document,
  type PageObject,
  type TextFrameObject,
} from "@opub/core";
import { layoutDocument } from "@opub/layout";
import { exportToPdf } from "@opub/pdf";
import { PDFDocument } from "pdf-lib";

const here = path.dirname(fileURLToPath(import.meta.url));
const fontsDir = path.resolve(here, "..", "fonts");

const readFont: FontBinaryLoader = async (file) =>
  new Uint8Array(await readFile(path.join(fontsDir, file)));

/** Fixed clock: `.opub` bytes must not depend on when the test runs. */
const FIXED_NOW = () => new Date(Date.UTC(2026, 11, 21, 9, 0, 0));

const docs = new Map<TemplateId, Document>();

/** Every object on every page and master page, flattened (groups included). */
function allObjects(doc: Document): PageObject[] {
  const collected: PageObject[] = [];
  const walk = (objects: readonly PageObject[]): void => {
    for (const object of objects) {
      collected.push(object);
      if (object.type === "group") walk(object.children);
    }
  };
  for (const page of doc.pages) walk(page.objects);
  for (const master of Object.values(doc.masterPages)) walk(master.objects);
  return collected;
}

/** Pages only — master-page objects are not part of the page count or the chain graph. */
function pageTextFrames(doc: Document, pageIndex: number) {
  return doc.pages[pageIndex]!.objects.filter((object) => object.type === "text");
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return Buffer.from(a).equals(Buffer.from(b));
}

/** Frames of the linked chain that shares `storyId`, ordered by frame id. */
function chainForStory(doc: Document, storyId: string): TextFrameObject[] {
  const frames = allObjects(doc).filter(
    (object): object is TextFrameObject => object.type === "text" && object.storyId === storyId,
  );
  return frames.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

let registry: FontRegistry;

beforeAll(async () => {
  registry = await loadFontRegistry(BUNDLED_FONTS, readFont);
  for (const id of TEMPLATE_IDS) docs.set(id, createTemplate(id));
});

describe("template manifest", () => {
  it("lists every built-in template with a unique id and a known family", () => {
    expect(TEMPLATE_MANIFEST).toHaveLength(TEMPLATE_IDS.length);
    expect(new Set(TEMPLATE_MANIFEST.map((entry) => entry.id))).toEqual(new Set(TEMPLATE_IDS));
    for (const entry of TEMPLATE_MANIFEST) {
      expect(entry.title.length).toBeGreaterThan(0);
      expect(entry.description.length).toBeGreaterThan(0);
      expect(entry.pageCount).toBeGreaterThan(0);
      expect(entry.family.length).toBeGreaterThan(0);
      expect(isTemplateId(entry.id)).toBe(true);
    }
  });

  it("matches each manifest row to the document it builds", () => {
    for (const entry of TEMPLATE_MANIFEST) {
      const doc = docs.get(entry.id)!;
      expect(doc.title, entry.id).toBe(entry.title);
      expect(doc.pages.length, entry.id).toBe(entry.pageCount);
      expect(doc.id.startsWith("tpl-"), entry.id).toBe(true);
    }
  });
});

describe("document validity", () => {
  it("parses and validates every template against the document schema", () => {
    for (const entry of TEMPLATE_MANIFEST) {
      const doc = docs.get(entry.id)!;
      // createTemplate already parsed once; parsing the parsed document must be a no-op.
      expect(() => parseDocument(doc), entry.id).not.toThrow();
      const violations = validateDocument(doc);
      expect(
        violations.map((violation) => `${violation.code} @ ${violationPathString(violation.path)}`),
        entry.id,
      ).toEqual([]);
    }
  });
});

describe("styles", () => {
  it("references only paragraph and character styles the template defines", () => {
    for (const entry of TEMPLATE_MANIFEST) {
      const doc = docs.get(entry.id)!;
      for (const story of Object.values(doc.stories)) {
        for (const paragraph of story.paragraphs) {
          if (paragraph.styleId !== undefined) {
            expect(
              doc.styles.paragraph[paragraph.styleId],
              `${entry.id} ${paragraph.id}`,
            ).toBeDefined();
          }
          for (const run of paragraph.runs) {
            if (run.styleId !== undefined) {
              expect(
                doc.styles.character[run.styleId],
                `${entry.id} ${paragraph.id}`,
              ).toBeDefined();
            }
          }
        }
      }
    }
  });
});

describe("layout", () => {
  it("lays every template out without unexpected warnings or overflow", () => {
    for (const entry of TEMPLATE_MANIFEST) {
      const result = layoutDocument(docs.get(entry.id)!, registry);
      // Mail-merge templates place `{{Field}}` tokens that no CSV has bound yet; the contract
      // reports those as `unknown-merge-field` and leaves the token visible. Every other warning
      // (substituted face, invalid font) is still a failure.
      const warnings = result.warnings.filter((warning) => warning.code !== "unknown-merge-field");
      expect(warnings, entry.id).toEqual([]);
      expect(result.frames.length, entry.id).toBeGreaterThan(0);
      expect(
        result.frames.filter((frame) => frame.hasOverflow).map((frame) => frame.frameId),
        entry.id,
      ).toEqual([]);
    }
  });

  it("resolves the newsletter's page-number tokens on every page", () => {
    const doc = docs.get("newsletter")!;
    const result = layoutDocument(doc, registry);

    const footer = result.frames.filter((frame) => frame.frameId === "tf-news-page-number");
    expect(footer).toHaveLength(4);
    expect(footer.map((frame) => frame.pageIndex)).toEqual([0, 1, 2, 3]);

    const drawn = footer
      .map((frame) => frame.lines.flatMap((line) => line.runs.map((run) => run.text)).join(" "))
      .join(" | ");
    expect(drawn).toContain("PAGE 1 OF 4");
    expect(drawn).toContain("PAGE 4 OF 4");
    expect(drawn).not.toContain("{{");
  });
});

describe("fonts", () => {
  it("references only bundled font families", () => {
    const registryFamilies = new Set(registry.listFaces().map((face) => face.family));
    expect(registryFamilies).toEqual(new Set(BUNDLED_FAMILIES));

    for (const entry of TEMPLATE_MANIFEST) {
      const doc = docs.get(entry.id)!;
      const referenced = new Set<string>();
      for (const style of Object.values(doc.styles.character)) {
        if (style.fontFamily !== undefined) referenced.add(style.fontFamily);
      }
      for (const object of allObjects(doc)) {
        if (object.type !== "text") continue;
        for (const paragraph of doc.stories[object.storyId]?.paragraphs ?? []) {
          for (const run of paragraph.runs) {
            if (run.fontFamily !== undefined) referenced.add(run.fontFamily);
          }
        }
      }

      expect(referenced.size, entry.id).toBeGreaterThan(0);
      for (const family of referenced) {
        expect(registryFamilies.has(family), `${entry.id} references "${family}"`).toBe(true);
      }
    }
  });
});

describe(".opub round-trip", () => {
  it("round-trips every template byte-identically", () => {
    for (const entry of TEMPLATE_MANIFEST) {
      const doc = docs.get(entry.id)!;
      const first = serializeOpub({ document: doc, assets: {}, now: FIXED_NOW });
      const opened = deserializeOpub(first);
      expect(opened.document, entry.id).toEqual(doc);

      const second = serializeOpub({
        document: opened.document,
        assets: opened.assets,
        now: FIXED_NOW,
      });
      expect(bytesEqual(first, second), entry.id).toBe(true);
    }
  });
});

describe("createTemplate", () => {
  it("returns an independent, deterministic document per call", () => {
    for (const id of TEMPLATE_IDS) {
      const a = createTemplate(id);
      const b = createTemplate(id);
      expect(a).not.toBe(b);
      expect(a.pages).not.toBe(b.pages);
      expect(b).toEqual(a);

      a.title = "mutated copy";
      expect(createTemplate(id).title).not.toBe("mutated copy");
    }
  });

  it("rejects an unknown template id", () => {
    expect(() => createTemplate("does-not-exist" as TemplateId)).toThrow(
      /Unknown template id "does-not-exist"/,
    );
  });
});

describe("structural intent", () => {
  it("gives the tri-fold brochure three panels per side and fold guides on both", () => {
    const doc = docs.get("tri-fold-brochure")!;
    expect(doc.pages).toHaveLength(2);
    for (const [index, page] of doc.pages.entries()) {
      expect(pageTextFrames(doc, index), `page ${index}`).toHaveLength(3);
      expect(page.guides.map((guide) => guide.positionPt).sort((a, b) => a - b)).toEqual([
        264, 528,
      ]);
    }
  });

  it("links the newsletter story across four frames on facing, master-bound pages", () => {
    const doc = docs.get("newsletter")!;
    expect(doc.pages).toHaveLength(4);
    expect(doc.pageSetup.facingPages).toBe(true);

    const master = Object.values(doc.masterPages)[0];
    expect(master).toBeDefined();
    for (const page of doc.pages) expect(page.masterPageId).toBe(master!.id);

    const masterText = master!.objects
      .filter((object) => object.type === "text")
      .flatMap((object) => doc.stories[object.storyId]?.paragraphs ?? [])
      .flatMap((paragraph) => paragraph.runs.map((run) => run.text))
      .join(" ");
    expect(masterText).toContain("{{pageNumber}}");
    expect(masterText).toContain("{{pageCount}}");

    const chain = chainForStory(doc, "s-news-body");
    expect(chain).toHaveLength(4);
    expect(chain.map((frame) => frame.id)).toEqual([
      "tf-news-body-1",
      "tf-news-body-2",
      "tf-news-body-3",
      "tf-news-body-4",
    ]);
    expect(chain.map((frame) => frame.prevFrameId ?? null)).toEqual([
      null,
      "tf-news-body-1",
      "tf-news-body-2",
      "tf-news-body-3",
    ]);
    expect(chain.map((frame) => frame.nextFrameId ?? null)).toEqual([
      "tf-news-body-2",
      "tf-news-body-3",
      "tf-news-body-4",
      null,
    ]);
  });

  it("holds ten business-card frames that share one story", () => {
    const doc = docs.get("business-cards")!;
    const cards = pageTextFrames(doc, 0);
    expect(cards).toHaveLength(10);
    expect(new Set(cards.map((card) => card.storyId))).toEqual(new Set(["s-bc-card"]));
    for (const card of cards) {
      expect(card.width).toBe(252 - 34);
      expect(card.height).toBe(144 - 32);
    }
  });

  it("holds six name badges, three rows of two, that share one merge story", () => {
    const doc = docs.get("name-badges")!;
    const badges = pageTextFrames(doc, 0);
    expect(badges).toHaveLength(6);
    expect(new Set(badges.map((badge) => badge.storyId))).toEqual(new Set(["s-nb-badge"]));
    expect(new Set(badges.map((badge) => badge.width))).toEqual(new Set([252 - 42]));
    expect(new Set(badges.map((badge) => badge.height))).toEqual(new Set([162 - 34]));

    // Two columns at x = 58 / 346, three rows at y = 72 / 333 / 594 (badge plus inset).
    expect(badges.map((badge) => badge.x).sort((a, b) => a - b)).toEqual([
      58, 58, 58, 346, 346, 346,
    ]);
    expect(badges.map((badge) => badge.y).sort((a, b) => a - b)).toEqual([
      72, 72, 333, 333, 594, 594,
    ]);
  });

  it("holds thirty address labels on the Avery 5160 3 × 10 grid", () => {
    const doc = docs.get("address-labels")!;
    const labels = pageTextFrames(doc, 0);
    expect(labels).toHaveLength(30);
    expect(new Set(labels.map((label) => label.storyId))).toEqual(new Set(["s-al-address"]));
    expect(new Set(labels.map((label) => label.width))).toEqual(new Set([189]));
    expect(new Set(labels.map((label) => label.height))).toEqual(new Set([72]));
    expect(Math.min(...labels.map((label) => label.x))).toBe(13.5);
    expect(Math.max(...labels.map((label) => label.x))).toBe(13.5 + 198 * 2);
    expect(Math.min(...labels.map((label) => label.y))).toBe(36);
    expect(Math.max(...labels.map((label) => label.y))).toBe(36 + 72 * 9);
  });

  it("detects every declared merge field on the badge and label templates", () => {
    expect(listMergeFields(docs.get("name-badges")!).names).toEqual([
      "FirstName",
      "LastName",
      "Organization",
      "Role",
    ]);
    expect(listMergeFields(docs.get("address-labels")!).names).toEqual([
      "Name",
      "Street",
      "CityStateZip",
    ]);
  });

  it("imposes the quarter-fold card as four panels of a twice-folded Letter sheet", () => {
    const doc = docs.get("greeting-card-quarter-fold")!;
    // One page per finished panel: front cover, inside upper, inside lower, back cover.
    expect(doc.pages).toHaveLength(4);
    expect(doc.pages.map((page) => page.id)).toEqual([
      "pg-qgc-front",
      "pg-qgc-inside-upper",
      "pg-qgc-inside-lower",
      "pg-qgc-back",
    ]);

    // US Letter is 612 × 792 pt; a quarter fold is two half-folds, so the panel is half in both
    // directions: 612 / 2 = 306 pt (4.25 in) wide, 792 / 2 = 396 pt (5.5 in) tall.
    expect(doc.pageSetup.widthPt).toBe(612 / 2);
    expect(doc.pageSetup.heightPt).toBe(792 / 2);
    expect(doc.pageSetup.widthPt).toBe(4.25 * 72);
    expect(doc.pageSetup.heightPt).toBe(5.5 * 72);
    expect(doc.pageSetup.widthPt).toBe(QUARTER_FOLD_PANEL.widthPt);
    expect(doc.pageSetup.heightPt).toBe(QUARTER_FOLD_PANEL.heightPt);
    // Four such panels tile the sheet exactly, with no remainder to trim.
    expect(doc.pageSetup.widthPt * 2).toBe(612);
    expect(doc.pageSetup.heightPt * 2).toBe(792);

    for (const page of doc.pages) {
      expect(page.panelLabels, page.id).toEqual([]);
      expect(page.masterPageId ?? null, page.id).toBeNull();
      for (const object of page.objects) {
        expect(object.x, `${page.id} ${object.id}`).toBeGreaterThanOrEqual(0);
        expect(object.y, `${page.id} ${object.id}`).toBeGreaterThanOrEqual(0);
        expect(object.x + object.width, `${page.id} ${object.id}`).toBeLessThanOrEqual(
          doc.pageSetup.widthPt,
        );
        expect(object.y + object.height, `${page.id} ${object.id}`).toBeLessThanOrEqual(
          doc.pageSetup.heightPt,
        );
      }
    }
  });

  it("folds the greeting card down the centre on both sides", () => {
    const doc = docs.get("greeting-card")!;
    expect(doc.pages).toHaveLength(2);
    for (const page of doc.pages) {
      expect(page.guides.map((guide) => guide.positionPt)).toEqual([396]);
    }
  });

  it("gives the postcard distinct front and back pages", () => {
    const doc = docs.get("postcard")!;
    expect(doc.pages).toHaveLength(2);
    expect(doc.pageSetup.widthPt).toBe(432);
    expect(doc.pageSetup.heightPt).toBe(288);

    const front = doc.pages[0]!.objects;
    const back = doc.pages[1]!.objects;
    expect(front.some((object) => object.type === "shape" && object.fillColor !== null)).toBe(true);
    expect(back.some((object) => object.type === "text" && object.storyId === "s-pc-address")).toBe(
      true,
    );
    expect(
      front.some((object) => object.type === "text" && object.storyId === "s-pc-address"),
    ).toBe(false);
  });

  it("gives the social promo a single 810 × 810 pt page inside the 72 pt safe area", () => {
    const doc = docs.get("social-promo-square")!;
    expect(doc.pages).toHaveLength(1);
    expect(doc.pageSetup.widthPt).toBe(810);
    expect(doc.pageSetup.heightPt).toBe(810);
    // 1080 px at the 96 px/in CSS reference density is exactly 810 pt — nothing rounded.
    expect(doc.pageSetup.widthPt * (96 / 72)).toBe(1080);

    const page = doc.pages[0]!;
    // One full-bleed rectangle carries the background; the two colour bands bleed by design.
    expect(
      page.objects.some(
        (object) =>
          object.type === "shape" &&
          object.fillColor !== null &&
          object.width === 810 &&
          object.height === 810,
      ),
    ).toBe(true);

    const frames = pageTextFrames(doc, 0);
    expect(frames.length).toBeGreaterThan(0);
    for (const frame of frames) {
      expect(frame.x, frame.id).toBeGreaterThanOrEqual(72);
      expect(frame.y, frame.id).toBeGreaterThanOrEqual(72);
      expect(frame.x + frame.width, frame.id).toBeLessThanOrEqual(810 - 72);
      expect(frame.y + frame.height, frame.id).toBeLessThanOrEqual(810 - 72);
    }
  });
});

/**
 * The M5 verification gate needs the bundled templates to survive the whole pipeline, not only
 * layout: every template must export a real PDF whose page count matches its manifest entry.
 * `exportToPdf` consumes the same `LayoutResult` the canvas draws, so this also proves the
 * templates do not depend on anything the exporter cannot render.
 *
 * The 60 s ceiling is harness headroom, not a relaxed comparison: each case exports the template
 * twice (the byte-equality check) and parses it again with pdf-lib, so under a contended
 * self-hosted runner the pair legitimately crosses vitest's 5 s default — observed as
 * `TestTimeoutError: Test timed out in 5000ms` on the Linux lane while the Windows lane ran on
 * the same chip. The assertions are unchanged, and the 4000 ms export budget is measured by
 * `packages/pdf/test/export-performance.test.ts`, which this ceiling does not touch.
 */
describe("bundled templates export to PDF", () => {
  it.each(TEMPLATE_IDS)(
    "%s exports valid PDF bytes with a matching page count",
    async (id) => {
      const doc = docs.get(id)!;
      const layout = layoutDocument(doc, registry);
      const bytes = await exportToPdf(doc, layout, { loadFont: readFont });

      expect(bytes.byteLength).toBeGreaterThan(0);
      // Every PDF starts with the %PDF- header magic.
      expect(Buffer.from(bytes.subarray(0, 5)).toString("ascii")).toBe("%PDF-");

      const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
      const manifest = TEMPLATE_MANIFEST.find((entry) => entry.id === id);
      expect(manifest).toBeDefined();
      expect(pdf.getPageCount()).toBe(doc.pages.length);
      expect(pdf.getPageCount()).toBe(manifest!.pageCount);

      // Deterministic bytes: the exporter must not consult a wall clock.
      const again = await exportToPdf(doc, layoutDocument(doc, registry), { loadFont: readFont });
      expect(bytesEqual(bytes, again)).toBe(true);
    },
    60_000,
  );
});
