/**
 * Preflight for issue #169: the checks the panel runs before a PDF export.
 *
 * `runPreflight` is the whole decision surface, so it is tested as a pure function — detector by
 * detector, on documents built from the starter fixture (its layout is real: the engine measures
 * the bundled faces, so `hasOverflow` is the same flag the red `+` badge reads). The component and
 * the export gate only display what this returns, and `tests/e2e/preflight.spec.ts` proves that
 * wiring in a browser.
 *
 * Severity is part of the contract: a finding that loses content (`text-overflow`) or that the
 * exporter itself refuses (`missing-image`) blocks the export button; geometry outside the page is
 * advisory, because full-bleed art legitimately extends past the trim edge.
 */
import { describe, expect, it } from "vitest";

import { parseDocument, type AssetEntry, type Document, type PageObjectInput } from "@opub/core";
import { layoutDocument, type LayoutResult } from "@opub/layout";

import {
  preflightHeadline,
  runPreflight,
  type PreflightFinding,
} from "../apps/web/src/preflight/checks.js";
import { createStarterDocument } from "../apps/web/src/state/starterDocument.js";
import { loadTestRegistry } from "../packages/layout/test/helpers.js";

const registry = await loadTestRegistry();

/** Starter document plus one extra object on page 1, re-parsed so defaults are applied. */
function withObject(object: PageObjectInput, document = createStarterDocument()): Document {
  const page = document.pages[0]!;
  return parseDocument({
    ...document,
    pages: [{ ...page, objects: [...page.objects, object] }, ...document.pages.slice(1)],
  });
}

/** A kit of one finding per detector, run through the checks once. */
function find(
  document: Document,
  assetBytes: ReadonlySet<string> = new Set(),
  layout: LayoutResult | null = null,
): readonly PreflightFinding[] {
  return runPreflight({
    document,
    layout: layout ?? layoutDocument(document, registry),
    assetBytes,
  }).findings;
}

const TINY_TEXT_FRAME = {
  id: "frame_overflow",
  type: "text",
  name: "Body copy",
  x: 54,
  y: 500,
  width: 200,
  height: 24,
  storyId: "story_body",
} satisfies PageObjectInput;

const DANGLING_IMAGE = {
  id: "frame_image",
  type: "image",
  name: "Cover photo",
  x: 100,
  y: 100,
  width: 120,
  height: 80,
  assetId: "img_missing",
} satisfies PageObjectInput;

describe("runPreflight — text overflow", () => {
  it("reports a text frame whose story outruns it, as blocking, naming the page and object", () => {
    const findings = find(withObject(TINY_TEXT_FRAME));

    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      code: "text-overflow",
      severity: "blocking",
      pageIndex: 0,
      objectId: "frame_overflow",
      objectName: "Body copy",
    });
    expect(findings[0]!.message).toMatch(/overflow/i);
  });

  it("reports nothing for a frame that fits, and nothing before the layout exists", () => {
    const document = createStarterDocument();
    expect(find(document)).toEqual([]);
    // No fonts yet: the overflow signal does not exist, so it cannot be claimed either way.
    expect(runPreflight({ document, layout: null, assetBytes: new Set() }).findings).toEqual([]);
  });
});

describe("runPreflight — missing image bytes", () => {
  it("reports an image frame whose asset has no bytes in the side-car, as blocking", () => {
    const findings = find(withObject(DANGLING_IMAGE));

    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      code: "missing-image",
      severity: "blocking",
      pageIndex: 0,
      objectId: "frame_image",
    });
    expect(findings[0]!.message).toMatch(/img_missing/);
  });

  it("stays quiet when the bytes are present, and skips a hidden frame", () => {
    const document = withObject(DANGLING_IMAGE);
    expect(find(document, new Set(["img_missing"]))).toEqual([]);

    const hidden = withObject({ ...DANGLING_IMAGE, visible: false });
    expect(find(hidden)).toEqual([]);
  });
});

describe("runPreflight — geometry outside the page and bleed box", () => {
  it("warns about an object entirely off the page, and about one past the bleed box", () => {
    // US Letter is 612 pt wide with a 0 pt bleed in the starter document.
    const document = withObject(
      {
        id: "frame_offpage",
        type: "shape",
        shapeKind: "rect",
        name: "Off-page rule",
        x: -200,
        y: 40,
        width: 50,
        height: 50,
      },
      withObject({
        id: "frame_beyond_bleed",
        type: "shape",
        shapeKind: "rect",
        name: "Wide band",
        x: 560,
        y: 300,
        width: 100,
        height: 40,
      }),
    );

    const findings = find(document);
    const byId = new Map(findings.map((finding) => [finding.objectId, finding]));

    expect(byId.get("frame_offpage")).toMatchObject({
      code: "outside-page",
      severity: "warning",
      pageIndex: 0,
    });
    expect(byId.get("frame_offpage")!.message).toMatch(/outside the page/i);

    expect(byId.get("frame_beyond_bleed")).toMatchObject({
      code: "outside-bleed",
      severity: "warning",
    });
    expect(byId.get("frame_beyond_bleed")!.message).toMatch(/bleed/i);
  });

  it("measures bleed against the page setup, so a bleed-sized box is inside it", () => {
    const base = createStarterDocument();
    const bleedDocument = parseDocument({
      ...base,
      pageSetup: { ...base.pageSetup, bleedPt: 36 },
    });
    const object: PageObjectInput = {
      id: "frame_bleed_art",
      type: "shape",
      shapeKind: "rect",
      x: -18,
      y: 200,
      width: 648,
      height: 40,
    };

    // 18 pt over each edge is inside a 36 pt bleed band…
    expect(find(withObject(object, bleedDocument))).toEqual([]);
    // …and outside it when the document declares no bleed at all.
    expect(find(withObject(object))[0]).toMatchObject({ code: "outside-bleed" });
  });

  it("does not warn about an object that merely touches the trim edge", () => {
    const document = withObject({
      id: "frame_flush",
      type: "shape",
      shapeKind: "rect",
      x: 0,
      y: 300,
      width: 612,
      height: 40,
    });
    expect(find(document)).toEqual([]);
  });
});

describe("runPreflight — low-resolution images (#468)", () => {
  const SHA = "a".repeat(64);

  function asset(overrides: Partial<AssetEntry> & Pick<AssetEntry, "id">): AssetEntry {
    return {
      filename: `${overrides.id}.png`,
      mimeType: "image/png",
      sha256: SHA,
      ...overrides,
    };
  }

  /** Starter document plus one asset entry (the document's own metadata, not the byte side-car). */
  function withAsset(entry: AssetEntry, document = createStarterDocument()): Document {
    return parseDocument({ ...document, assets: { ...document.assets, [entry.id]: entry } });
  }

  const IMAGE_FRAME = {
    id: "frame_photo",
    type: "image",
    name: "Cover photo",
    x: 100,
    y: 100,
    width: 144,
    height: 90,
    assetId: "img_photo",
    fit: "contain",
  } satisfies PageObjectInput;

  it("stays quiet for a raster image placed above 150 DPI", () => {
    const document = withAsset(asset({ id: "img_photo", widthPx: 1200, heightPx: 800 }));
    expect(find(withObject(IMAGE_FRAME, document), new Set(["img_photo"]))).toEqual([]);
  });

  it("warns, with the effective DPI, for an image placed below 150 DPI", () => {
    const document = withAsset(asset({ id: "img_photo", widthPx: 96, heightPx: 60 }));
    const findings = find(withObject(IMAGE_FRAME, document), new Set(["img_photo"]));

    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      code: "low-res-image",
      severity: "warning",
      pageIndex: 0,
      objectId: "frame_photo",
      objectName: "Cover photo",
      dpi: 48,
    });
    expect(findings[0]!.message).toMatch(/48 DPI/);
    expect(findings[0]!.message).toMatch(/150 DPI/);
  });

  it("measures a cover fit at its cropped, zoomed placement, not the frame's aspect", () => {
    // 1000 × 100 px in a 200 × 100 pt frame: contain fits the width (0.2 pt/px → 360 DPI),
    // cover fills the height (1 pt/px) and a 2× zoom doubles it → 36 DPI.
    const document = withAsset(asset({ id: "img_photo", widthPx: 1000, heightPx: 100 }));
    const frame = { ...IMAGE_FRAME, width: 200, height: 100, assetId: "img_photo" } as const;

    const contained = find(
      withObject({ ...frame, fit: "contain" } as PageObjectInput, document),
      new Set(["img_photo"]),
    );
    expect(contained).toEqual([]);

    const covered = find(
      withObject(
        { ...frame, fit: "cover", cropOffsetX: 0.4, scale: 2 } as PageObjectInput,
        document,
      ),
      new Set(["img_photo"]),
    );
    expect(covered).toHaveLength(1);
    expect(covered[0]).toMatchObject({ code: "low-res-image", dpi: 36 });
  });

  it("exempts SVG and any asset without pixel dimensions: there is no resolution to judge", () => {
    const svg = withAsset(
      asset({
        id: "img_photo",
        filename: "logo.svg",
        mimeType: "image/svg+xml",
        widthPx: 96,
        heightPx: 60,
      }),
    );
    expect(find(withObject(IMAGE_FRAME, svg), new Set(["img_photo"]))).toEqual([]);

    // A raster whose dimensions were never measured is not evidence of a low resolution.
    const unmeasured = withAsset(asset({ id: "img_photo" }));
    expect(find(withObject(IMAGE_FRAME, unmeasured), new Set(["img_photo"]))).toEqual([]);
  });
});

describe("runPreflight — the report", () => {
  it("distinguishes blocking from advisory, gates the export, and says 'no issues' explicitly", () => {
    const blockingDocument = withObject(DANGLING_IMAGE);
    const gated = runPreflight({
      document: blockingDocument,
      layout: layoutDocument(blockingDocument, registry),
      assetBytes: new Set(),
    });
    expect(gated.blocking).toHaveLength(1);
    expect(gated.warnings).toEqual([]);
    expect(gated.canExport).toBe(false);
    expect(gated.ok).toBe(false);
    expect(preflightHeadline(gated)).toBe("1 blocking issue");

    const advisoryDocument = withObject({
      id: "frame_offpage",
      type: "shape",
      shapeKind: "rect",
      x: -200,
      y: 40,
      width: 50,
      height: 50,
    });
    const advisory = runPreflight({
      document: advisoryDocument,
      layout: layoutDocument(advisoryDocument, registry),
      assetBytes: new Set(),
    });
    expect(advisory.blocking).toEqual([]);
    expect(advisory.warnings).toHaveLength(1);
    expect(advisory.canExport).toBe(true);
    expect(advisory.ok).toBe(false);
    expect(preflightHeadline(advisory)).toBe("1 warning");

    const clean = runPreflight({
      document: createStarterDocument(),
      layout: layoutDocument(createStarterDocument(), registry),
      assetBytes: new Set(),
    });
    expect(clean).toMatchObject({ findings: [], canExport: true, ok: true });
    expect(preflightHeadline(clean)).toBe("No issues");
  });

  it("orders blocking findings first, then by page, so the panel never buries the blocker", () => {
    const document = withObject(
      {
        id: "frame_offpage",
        type: "shape",
        shapeKind: "rect",
        x: -200,
        y: 40,
        width: 50,
        height: 50,
      },
      withObject(DANGLING_IMAGE, createStarterDocument({ pageCount: 3 })),
    );

    const report = runPreflight({
      document,
      layout: layoutDocument(document, registry),
      assetBytes: new Set(),
    });

    expect(report.findings.map((finding) => finding.code)).toEqual([
      "missing-image",
      "outside-page",
    ]);
    expect(report.findings.every((finding) => finding.id.length > 0)).toBe(true);
    expect(new Set(report.findings.map((finding) => finding.id)).size).toBe(report.findings.length);
  });

  it("checks every page, not only the active one", () => {
    const document = createStarterDocument({ pageCount: 2 });
    const secondPage = parseDocument({
      ...document,
      pages: [
        document.pages[0]!,
        { ...document.pages[1]!, objects: [...document.pages[1]!.objects, DANGLING_IMAGE] },
      ],
    });

    const findings = find(secondPage);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ pageIndex: 1, objectId: "frame_image" });
  });
});
