import { describe, expect, it } from "vitest";
import type { Document, PageObject, TextFrameObject } from "./schema.js";
import { validateDocument } from "./invariants.js";
import { resolveRunStyle } from "./styles.js";
import { MAX_GROUP_DEPTH } from "./schema.js";

/**
 * Hardening tests (issue #147) for `validateDocument` / `resolveRunStyle`: master-page frame
 * links, dangling references, map-key/id agreement, prototype-key safety and the group-depth cap
 * (which must stay inside the never-throws contract).
 */

const BASE = {
  rotationDeg: 0,
  opacity: 1,
  locked: false,
  visible: true,
  wrap: { mode: "none", marginPt: 6 },
  shadow: null,
} as const;

function textFrame(
  id: string,
  storyId: string,
  extra: Partial<TextFrameObject> = {},
): TextFrameObject {
  return {
    id,
    type: "text",
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    storyId,
    prevFrameId: null,
    nextFrameId: null,
    paddingPt: { top: 0, right: 0, bottom: 0, left: 0 },
    columns: 1,
    columnGutterPt: 12,
    verticalAlign: "top",
    strokeWidthPt: 0,
    ...BASE,
    ...extra,
  };
}

function story(id: string) {
  return { id, paragraphs: [{ id: `${id}-p`, runs: [{ text: "Hi" }] }] };
}

function validDocument(): Document {
  return {
    schemaVersion: 1,
    id: "doc-1",
    title: "Hardening",
    displayUnit: "pt",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      facingPages: false,
      margins: { top: 72, bottom: 72, inside: 72, outside: 72 },
      bleedPt: 0,
      columns: { count: 1, gutterPt: 12 },
    },
    styles: {
      paragraph: { body: { id: "body", name: "Body" } },
      character: { accent: { id: "accent", name: "Accent" } },
    },
    stories: { "story-1": story("story-1") },
    masterPages: {},
    pages: [{ id: "page-1", masterPageId: null, objects: [], guides: [], panelLabels: [] }],
    assets: {},
  };
}

const codes = (doc: Document) => validateDocument(doc).map((violation) => violation.code);

describe("validateDocument — master pages participate in frame-link checks (#147)", () => {
  it("reports a linked-frame cycle that lives entirely on a master page", () => {
    const doc = validDocument();
    doc.masterPages = {
      master: {
        id: "master",
        name: "Master",
        objects: [
          textFrame("m1", "story-1", { nextFrameId: "m2", prevFrameId: "m2" }),
          textFrame("m2", "story-1", { nextFrameId: "m1", prevFrameId: "m1" }),
        ],
      },
    };
    expect(codes(doc)).toContain("frame-cycle");
  });

  it("reports an asymmetric link between a page frame and a master-page frame", () => {
    const doc = validDocument();
    doc.pages[0]!.objects = [textFrame("p1", "story-1", { nextFrameId: "m1" })];
    doc.masterPages = {
      master: { id: "master", name: "Master", objects: [textFrame("m1", "story-1")] },
    };
    expect(codes(doc)).toContain("asymmetric-frame-link");
  });
});

describe("validateDocument — dangling frame and style references (#147)", () => {
  it("reports a nextFrameId that names no frame", () => {
    const doc = validDocument();
    doc.pages[0]!.objects = [textFrame("f1", "story-1", { nextFrameId: "ghost" })];
    const violation = validateDocument(doc).find((v) => v.code === "dangling-frame-link");
    expect(violation).toBeDefined();
    expect(violation!.path).toEqual(["pages", 0, "objects", 0]);
    expect(violation!.message).toContain('"ghost"');
  });

  it("reports a prevFrameId that names no frame", () => {
    const doc = validDocument();
    doc.pages[0]!.objects = [textFrame("f1", "story-1", { prevFrameId: "ghost" })];
    expect(codes(doc)).toContain("dangling-frame-link");
  });

  it("reports a paragraph styleId that names no paragraph style", () => {
    const doc = validDocument();
    doc.stories["story-1"]!.paragraphs[0]!.styleId = "ghost";
    const violation = validateDocument(doc).find((v) => v.code === "missing-paragraph-style");
    expect(violation).toBeDefined();
    expect(violation!.path).toEqual(["stories", "story-1", "paragraphs", 0, "styleId"]);
  });

  it("reports a run styleId that names no character style", () => {
    const doc = validDocument();
    doc.stories["story-1"]!.paragraphs[0]!.runs[0]!.styleId = "ghost";
    const violation = validateDocument(doc).find((v) => v.code === "missing-run-character-style");
    expect(violation).toBeDefined();
    expect(violation!.path).toEqual(["stories", "story-1", "paragraphs", 0, "runs", 0, "styleId"]);
  });

  it("accepts references that resolve", () => {
    const doc = validDocument();
    doc.stories["story-1"]!.paragraphs[0]!.styleId = "body";
    doc.stories["story-1"]!.paragraphs[0]!.runs[0]!.styleId = "accent";
    expect(validateDocument(doc)).toEqual([]);
  });
});

describe("validateDocument — map key must equal the entity id (#147)", () => {
  it("reports a story stored under the wrong key", () => {
    const doc = validDocument();
    doc.stories = { wrong: story("story-1") };
    const violation = validateDocument(doc).find((v) => v.code === "id-key-mismatch");
    expect(violation).toBeDefined();
    expect(violation!.path).toEqual(["stories", "wrong"]);
  });

  it("reports an asset stored under the wrong key", () => {
    const doc = validDocument();
    doc.assets = {
      wrong: { id: "asset-1", filename: "x.png", mimeType: "image/png", sha256: "a".repeat(64) },
    };
    expect(codes(doc)).toContain("id-key-mismatch");
  });

  it("reports a master page and a named style stored under the wrong key", () => {
    const doc = validDocument();
    doc.masterPages = { wrong: { id: "master-1", name: "M", objects: [] } };
    doc.styles.paragraph = { wrong: { id: "body", name: "Body" } };
    doc.styles.character = { wrong: { id: "accent", name: "Accent" } };
    const mismatches = validateDocument(doc).filter((v) => v.code === "id-key-mismatch");
    expect(mismatches.map((v) => v.path)).toEqual([
      ["styles", "paragraph", "wrong"],
      ["styles", "character", "wrong"],
      ["masterPages", "wrong"],
    ]);
  });
});

describe("validateDocument — prototype keys are not references (#147)", () => {
  it("treats a prototype key storyId/assetId as missing", () => {
    const doc = validDocument();
    doc.pages[0]!.objects = [
      textFrame("f1", "constructor"),
      {
        id: "i1",
        type: "image",
        x: 0,
        y: 0,
        width: 100,
        height: 100,
        assetId: "toString",
        fit: "contain",
        cropOffsetX: 0,
        cropOffsetY: 0,
        scale: 1,
        cornerRadiusPt: 0,
        strokeWidthPt: 0,
        ...BASE,
      } as PageObject,
    ];
    const found = validateDocument(doc);
    expect(found.some((v) => v.code === "missing-story")).toBe(true);
    expect(found.some((v) => v.code === "missing-asset")).toBe(true);
  });

  it("does not resolve a prototype key as a paragraph character style", () => {
    const doc = validDocument();
    doc.styles.paragraph = {
      body: { id: "body", name: "Body", characterStyleId: "constructor" },
    };
    const found = validateDocument(doc);
    expect(found.some((v) => v.code === "missing-character-style")).toBe(true);
    expect(found.some((v) => v.code === "id-key-mismatch")).toBe(false);
  });
});

describe("resolveRunStyle — prototype keys are not styles (#147)", () => {
  it.each(["constructor", "toString", "__proto__", "prototype"])(
    "warns and falls back to defaults for styleId %s",
    (styleId) => {
      const doc = validDocument();
      const paragraph = { id: "p", styleId, runs: [] };
      const run = { text: "x", styleId };
      const resolved = resolveRunStyle(doc, paragraph, run);

      expect(resolved.fontFamily).toBe("Inter");
      expect(resolved.color).toBe("#000000");
      expect(resolved.warnings.map((warning) => warning.styleId)).toEqual([styleId, styleId]);
    },
  );
});

describe("validateDocument — MAX_GROUP_DEPTH (#147)", () => {
  function nested(depth: number): PageObject {
    let child = {
      id: "leaf",
      type: "shape",
      shapeKind: "rect",
      x: 0,
      y: 0,
      width: 10,
      height: 10,
      strokeWidthPt: 0,
      ...BASE,
    } as PageObject;
    for (let level = depth - 1; level >= 0; level--) {
      child = {
        id: `g-${level}`,
        type: "group",
        x: 0,
        y: 0,
        width: 10,
        height: 10,
        children: [child],
        ...BASE,
      } as PageObject;
    }
    return child;
  }

  it("reports group-too-deep instead of overflowing the stack", () => {
    const doc = validDocument();
    doc.pages[0]!.objects = [nested(MAX_GROUP_DEPTH + 10)];
    let found: ReturnType<typeof validateDocument> | undefined;
    expect(() => {
      found = validateDocument(doc);
    }).not.toThrow();
    expect(found!.some((v) => v.code === "group-too-deep")).toBe(true);
  });

  it("accepts groups nested exactly to the limit", () => {
    const doc = validDocument();
    doc.pages[0]!.objects = [nested(MAX_GROUP_DEPTH)];
    expect(validateDocument(doc).filter((v) => v.code === "group-too-deep")).toEqual([]);
  });

  it("handles a 5 000-deep chain without throwing", () => {
    const doc = validDocument();
    doc.pages[0]!.objects = [nested(5000)];
    expect(() => validateDocument(doc)).not.toThrow();
  });
});
