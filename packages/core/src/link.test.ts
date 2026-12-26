/**
 * Link schema (#486): the scheme allowlist is a structural, single-field rule and lives in
 * `schema.ts`; a dangling `pageId` is a cross-object rule and lives in `validateDocument`
 * (`invariants.ts`). This file pins both halves.
 */
import { describe, expect, it } from "vitest";

import type { Document, ShapeObject, TextFrameObject } from "./schema.js";
import { LinkSchema, parseDocument } from "./schema.js";
import { validateDocument } from "./invariants.js";

const BASE_OBJECT_DEFAULTS = {
  rotationDeg: 0,
  opacity: 1,
  locked: false,
  visible: true,
  wrap: { mode: "none", marginPt: 6 },
  shadow: null,
} as const;

function makeShape(id: string, extra: Partial<ShapeObject> = {}): ShapeObject {
  return {
    id,
    type: "shape",
    shapeKind: "rect",
    x: 10,
    y: 20,
    width: 100,
    height: 40,
    strokeWidthPt: 0,
    ...BASE_OBJECT_DEFAULTS,
    ...extra,
  };
}

function makeTextFrame(
  id: string,
  storyId: string,
  extra: Partial<TextFrameObject> = {},
): TextFrameObject {
  return {
    id,
    type: "text",
    x: 0,
    y: 0,
    width: 200,
    height: 100,
    storyId,
    prevFrameId: null,
    nextFrameId: null,
    paddingPt: { top: 0, right: 0, bottom: 0, left: 0 },
    columns: 1,
    columnGutterPt: 12,
    verticalAlign: "top",
    strokeWidthPt: 0,
    ...BASE_OBJECT_DEFAULTS,
    ...extra,
  };
}

function makeDocument(): Document {
  return {
    schemaVersion: 1,
    id: "doc-links",
    title: "Links",
    displayUnit: "pt",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      facingPages: false,
      margins: { top: 72, bottom: 72, inside: 72, outside: 72 },
      bleedPt: 0,
      columns: { count: 1, gutterPt: 12 },
    },
    styles: { paragraph: {}, character: {} },
    stories: {
      s1: { id: "s1", paragraphs: [{ id: "p1", runs: [{ text: "Read more" }] }] },
    },
    masterPages: {},
    pages: [
      {
        id: "page-1",
        masterPageId: null,
        objects: [makeTextFrame("tf1", "s1")],
        guides: [],
        panelLabels: [],
      },
      {
        id: "page-2",
        masterPageId: null,
        objects: [makeShape("sh1")],
        guides: [],
        panelLabels: [],
      },
    ],
    assets: {},
  };
}

/** A minimal parseable `.opub` payload, for the schema half of the tests. */
function docPayload(link: unknown): Record<string, unknown> {
  return {
    schemaVersion: 1,
    id: "doc-links",
    title: "Links",
    displayUnit: "pt",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      facingPages: false,
      margins: { top: 72, bottom: 72, inside: 72, outside: 72 },
      bleedPt: 0,
      columns: { count: 1, gutterPt: 12 },
    },
    styles: { paragraph: {}, character: {} },
    stories: {
      s1: { id: "s1", paragraphs: [{ id: "p1", runs: [{ text: "Read more", link }] }] },
    },
    masterPages: {},
    pages: [
      {
        id: "page-1",
        masterPageId: null,
        objects: [
          {
            id: "sh1",
            type: "shape",
            shapeKind: "rect",
            x: 10,
            y: 20,
            width: 100,
            height: 40,
            link,
          },
        ],
      },
    ],
    assets: {},
  };
}

describe("LinkSchema", () => {
  it("accepts the three allowlisted schemes, case-insensitively", () => {
    for (const href of [
      "https://example.com/a?b=1#c",
      "http://example.com",
      "mailto:someone@example.com",
      "HTTPS://EXAMPLE.COM/Path",
    ]) {
      expect(LinkSchema.safeParse({ kind: "url", href }).success).toBe(true);
    }
  });

  it("accepts a page target", () => {
    expect(LinkSchema.safeParse({ kind: "page", pageId: "page-2" }).success).toBe(true);
  });

  it.each([
    ["javascript:", "javascript:alert(1)"],
    ["data:", "data:text/html,<script>alert(1)</script>"],
    ["file:", "file:///etc/passwd"],
    ["vbscript:", "vbscript:msgbox(1)"],
    ["no scheme", "example.com/path"],
    ["scheme-relative", "//example.com/path"],
    ["empty", ""],
    ["embedded control character", "java\nscript:alert(1)"],
    ["embedded tab", "https\t://example.com"],
  ])("rejects an unsafe or ambiguous href (%s)", (_label, href) => {
    expect(LinkSchema.safeParse({ kind: "url", href }).success).toBe(false);
  });

  it("rejects a page target with no page id", () => {
    expect(LinkSchema.safeParse({ kind: "page" }).success).toBe(false);
    expect(LinkSchema.safeParse({ kind: "page", pageId: "" }).success).toBe(false);
  });

  it("is absent by default, so a pre-#486 document still parses", () => {
    const payload = docPayload(undefined);
    const doc = parseDocument(payload);
    expect(doc.pages[0]?.objects[0]?.link).toBeUndefined();
    expect(doc.stories.s1?.paragraphs[0]?.runs[0]?.link).toBeUndefined();
  });

  it("round-trips a url link through the document schema", () => {
    const doc = parseDocument(docPayload({ kind: "url", href: "https://example.com/x" }));
    expect(doc.pages[0]?.objects[0]?.link).toEqual({ kind: "url", href: "https://example.com/x" });
    expect(doc.stories.s1?.paragraphs[0]?.runs[0]?.link).toEqual({
      kind: "url",
      href: "https://example.com/x",
    });
  });

  it("refuses an unsafe scheme anywhere in the document", () => {
    expect(() => parseDocument(docPayload({ kind: "url", href: "javascript:alert(1)" }))).toThrow();
  });
});

describe("validateDocument — link targets", () => {
  it("accepts a page link whose target exists", () => {
    const doc = makeDocument();
    doc.pages[0]?.objects.push(makeShape("sh2", { link: { kind: "page", pageId: "page-2" } }));
    expect(validateDocument(doc)).toEqual([]);
  });

  it("accepts a run-level page link whose target exists", () => {
    const doc = makeDocument();
    doc.stories.s1 = {
      id: "s1",
      paragraphs: [
        { id: "p1", runs: [{ text: "Read more", link: { kind: "page", pageId: "page-1" } }] },
      ],
    };
    expect(validateDocument(doc)).toEqual([]);
  });

  it("reports a dangling pageId on an object", () => {
    const doc = makeDocument();
    doc.pages[0]?.objects.push(makeShape("sh2", { link: { kind: "page", pageId: "page-9" } }));
    expect(validateDocument(doc)).toEqual([
      {
        code: "dangling-link-target",
        path: ["pages", 0, "objects", 1, "link"],
        message: 'Link references missing page "page-9"',
      },
    ]);
  });

  it("reports a dangling pageId on a story run", () => {
    const doc = makeDocument();
    doc.stories.s1 = {
      id: "s1",
      paragraphs: [
        { id: "p1", runs: [{ text: "Read more", link: { kind: "page", pageId: "page-9" } }] },
      ],
    };
    expect(validateDocument(doc)).toEqual([
      {
        code: "dangling-link-target",
        path: ["stories", "s1", "paragraphs", 0, "runs", 0, "link"],
        message: 'Link references missing page "page-9"',
      },
    ]);
  });

  it("reports a dangling pageId inside a group", () => {
    const doc = makeDocument();
    doc.pages[1]?.objects.push({
      id: "g1",
      type: "group",
      x: 5,
      y: 5,
      width: 100,
      height: 100,
      ...BASE_OBJECT_DEFAULTS,
      children: [makeShape("sh3", { link: { kind: "page", pageId: "nope" } })],
    });
    expect(validateDocument(doc)).toEqual([
      {
        code: "dangling-link-target",
        path: ["pages", 1, "objects", 1, "children", 0, "link"],
        message: 'Link references missing page "nope"',
      },
    ]);
  });
});
