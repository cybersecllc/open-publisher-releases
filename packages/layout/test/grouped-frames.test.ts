/**
 * #356: a text frame that is a child of a group must be laid out, at the group's accumulated
 * offset, not silently skipped.
 *
 * Before the fix `layoutDocument` only collected page-level text frames, so a grouped frame (every
 * Page Part ships its copy inside a group) produced no `FrameLayout`: the canvas painted an empty
 * `<g>` and the PDF drew nothing. These tests pin the three properties the fix owns:
 *
 *   1. a grouped frame yields a {@link FrameLayout} whose lines sit in page space at
 *      `group offset + frame x/y` (nested groups accumulate), keyed by the child's own id;
 *   2. layout is still deterministic — the same document serialises identically twice;
 *   3. the no-group path is unchanged, and a group at the origin reproduces it byte for byte.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { parseDocument, type Document, type PageObject } from "@opub/core";
import type { FontRegistry } from "@opub/templates";

import { layoutDocument, verticalMetrics } from "../src/index.js";
import { MAX_GROUP_DEPTH } from "../src/layout.js";

import { INTER_REGULAR, loadTestRegistry } from "./helpers.js";

/** Body copy long enough to wrap into several lines inside a 200 pt column. */
const COPY =
  "Alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango";

/** One story `s` and one 1000 × 1000 page holding `objects`, everything else at its default. */
function pageDoc(objects: PageObject[]): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "doc",
    title: "Grouped frames",
    displayUnit: "pt",
    pageSetup: {
      widthPt: 1000,
      heightPt: 1000,
      facingPages: false,
      margins: { top: 0, bottom: 0, inside: 0, outside: 0 },
      bleedPt: 0,
      columns: { count: 1, gutterPt: 12 },
    },
    styles: { paragraph: {}, character: {} },
    stories: {
      s: {
        id: "s",
        paragraphs: [{ id: "p1", runs: [{ text: COPY, fontSizePt: 10 }] }],
      },
    },
    masterPages: {},
    pages: [{ id: "pg", objects }],
    assets: {},
  });
}

/** A text frame naming the fixture story, geometry overridable. */
function textFrame(overrides: Record<string, unknown> = {}): PageObject {
  return {
    id: "tf",
    type: "text",
    x: 100,
    y: 50,
    width: 200,
    height: 300,
    storyId: "s",
    ...overrides,
  } as PageObject;
}

/** A group whose children are group-relative, as the document model authors them. */
function group(
  id: string,
  x: number,
  y: number,
  children: PageObject[],
  size = { width: 400, height: 400 },
): PageObject {
  return { id, type: "group", x, y, ...size, children } as PageObject;
}

describe("grouped text frames (#356)", () => {
  let registry: FontRegistry;
  let ascent10 = 0;

  beforeAll(async () => {
    registry = await loadTestRegistry();
    ascent10 = verticalMetrics(registry.getFont(INTER_REGULAR), 10).ascentPt;
  });

  it("lays out a text frame inside a group at the group offset", () => {
    // Group at (120, 80), child at (22, 16): the frame is painted at (142, 96) in page space.
    const doc = pageDoc([group("g", 120, 80, [textFrame({ x: 22, y: 16 })])]);
    const result = layoutDocument(doc, registry);

    expect(result.frames).toHaveLength(1);
    const frame = result.frames[0];
    expect(frame?.frameId).toBe("tf");
    expect(frame?.pageIndex).toBe(0);
    expect(frame?.lines.length).toBeGreaterThan(0);
    expect(frame?.hasOverflow).toBe(false);

    for (const line of frame?.lines ?? []) {
      expect(line.x).toBe(142);
      expect(line.runs.length).toBeGreaterThan(0);
    }
    expect(frame?.lines[0]?.baselineY).toBeCloseTo(80 + 16 + ascent10, 6);
  });

  it("accumulates offsets through nested groups", () => {
    const doc = pageDoc([
      group("outer", 10, 20, [group("inner", 30, 40, [textFrame({ x: 5, y: 7 })])]),
    ]);
    const frame = layoutDocument(doc, registry).frames[0];

    expect(frame?.lines[0]?.x).toBe(10 + 30 + 5);
    expect(frame?.lines[0]?.baselineY).toBeCloseTo(20 + 40 + 7 + ascent10, 6);
  });

  it("serialises identically when the same grouped document is laid out twice", () => {
    const doc = pageDoc([
      textFrame({ id: "top", x: 10, y: 10 }),
      group("g", 200, 300, [textFrame({ id: "inner", x: 10, y: 10 })]),
    ]);

    const first = JSON.stringify(layoutDocument(doc, registry));
    const second = JSON.stringify(layoutDocument(doc, registry));

    expect(second).toBe(first);
    expect(first.length).toBeGreaterThan(100);
  });

  it("keeps the frame count of a document with no groups", () => {
    const result = layoutDocument(pageDoc([textFrame()]), registry);

    // One page-level text frame, one layout — the count before #356 changed anything.
    expect(result.frames.map((frame) => frame.frameId)).toEqual(["tf"]);
  });

  it("reproduces the no-group layout exactly when the group sits at the origin", () => {
    const plain = layoutDocument(pageDoc([textFrame()]), registry);
    const grouped = layoutDocument(
      pageDoc([group("g", 0, 0, [textFrame()], { width: 1000, height: 1000 })]),
      registry,
    );

    expect(JSON.stringify(grouped.frames.map((frame) => frame.lines))).toBe(
      JSON.stringify(plain.frames.map((frame) => frame.lines)),
    );
  });

  it("ends a chain at a link into a grouped frame instead of continuing through it", () => {
    // `top` links to the grouped frame; grouped frames are not chain nodes (the master-page rule),
    // so the link ends the chain and both frames lay the whole story out from its start.
    const doc = pageDoc([
      textFrame({ id: "top", x: 10, y: 10, nextFrameId: "inner" }),
      group("g", 200, 300, [textFrame({ id: "inner", x: 10, y: 10, prevFrameId: "top" })]),
    ]);
    const result = layoutDocument(doc, registry);

    expect(result.frames.map((frame) => frame.frameId)).toEqual(["top", "inner"]);
    for (const frame of result.frames) {
      expect(frame.hasOverflow).toBe(false);
      expect(
        frame.lines.map((line) => line.runs.map((run) => run.text).join("")).join(" "),
      ).toContain("Alpha");
    }
    // Both placed the same first baseline, i.e. neither resumed from the other's cursor.
    expect(result.frames[1]?.lines[0]?.runs[0]?.x).toBe(200 + 10);
    expect(result.frames[1]?.lines[0]?.baselineY).toBeCloseTo(300 + 10 + ascent10, 6);
  });

  it("descends up to MAX_GROUP_DEPTH and stops there instead of following a crafted tree", () => {
    // `parseDocument` refuses nesting past the schema's own limit, so a document that deep can only
    // be built programmatically (the same reason the layout engine bounds the walk itself).
    const nest = (levels: number): Document => {
      const base = pageDoc([textFrame()]);
      // The leaf is a *parsed* frame (schema defaults filled); the wrappers are geometry only.
      let objects: PageObject[] = [...(base.pages[0] as Document["pages"][number]).objects];
      for (let level = 0; level < levels; level += 1) {
        objects = [group(`g${String(level)}`, 0, 0, objects)];
      }
      return {
        ...base,
        pages: [{ ...(base.pages[0] as Document["pages"][number]), objects }],
      } as Document;
    };

    expect(layoutDocument(nest(MAX_GROUP_DEPTH), registry).frames).toHaveLength(1);
    // One level past the bound the subtree contributes no frame; the layout still returns.
    expect(layoutDocument(nest(MAX_GROUP_DEPTH + 1), registry).frames).toHaveLength(0);
  });
});
