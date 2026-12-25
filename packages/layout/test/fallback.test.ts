/**
 * Issue #44: unknown families never fail layout, substitutions are reported once per requested
 * face in document order, embedded fonts are used, and corrupt embedded bytes degrade gracefully.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";

import { beforeAll, describe, expect, it } from "vitest";
import { parseDocument, type Document } from "@opub/core";
import { FontRegistry } from "@opub/templates";

import { layoutDocument } from "../src/index.js";

import { FONTS_DIR, loadTestRegistry } from "./helpers.js";

interface RunSpec {
  readonly text: string;
  readonly fontFamily?: string;
  readonly fontWeight?: 400 | 700;
  readonly italic?: boolean;
}

/** One page, one frame, one paragraph per `RunSpec` array (each array is its own paragraph). */
function storyDoc(paragraphs: readonly (readonly RunSpec[])[], assets = {}): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "fallback",
    title: "Fallback test",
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
        paragraphs: paragraphs.map((runs, index) => ({
          id: `p-${index}`,
          runs: runs.map((run) => ({
            text: run.text,
            fontSizePt: 12,
            ...(run.fontFamily === undefined ? {} : { fontFamily: run.fontFamily }),
            ...(run.fontWeight === undefined ? {} : { fontWeight: run.fontWeight }),
            ...(run.italic === undefined ? {} : { italic: run.italic }),
          })),
        })),
      },
    },
    masterPages: {},
    pages: [
      {
        id: "pg",
        objects: [{ id: "tf", type: "text", x: 50, y: 50, width: 500, height: 500, storyId: "s" }],
      },
    ],
    assets,
  });
}

async function readBundled(file: string): Promise<Uint8Array> {
  return new Uint8Array(await readFile(path.join(FONTS_DIR, file)));
}

describe("unknown font fallback in layout", () => {
  let registry: FontRegistry;

  beforeAll(async () => {
    registry = await loadTestRegistry();
  });

  it("lays out a story naming Comic Sans MS and reports exactly one substitution", () => {
    const doc = storyDoc([
      [{ text: "Comic Sans MS text lays out fine.", fontFamily: "Comic Sans MS" }],
    ]);

    const result = layoutDocument(doc, registry);

    expect(result.frames[0]?.lines.length).toBeGreaterThan(0);
    expect(result.warnings).toEqual([
      {
        code: "font-substituted",
        requested: { family: "Comic Sans MS", weight: 400, style: "normal" },
        resolved: "Inter-Regular.ttf",
        message: expect.any(String),
      },
    ]);
  });

  it("deduplicates per requested face and keeps first-encounter order", () => {
    const doc = storyDoc([
      [
        { text: "first", fontFamily: "Georgia" },
        { text: "second", fontFamily: "Georgia" },
      ],
      [{ text: "third", fontFamily: "Courier New" }],
      [{ text: "fourth", fontFamily: "Georgia", fontWeight: 700 }],
    ]);

    const result = layoutDocument(doc, registry);

    expect(result.warnings).toEqual([
      {
        code: "font-substituted",
        requested: { family: "Georgia", weight: 400, style: "normal" },
        resolved: "Merriweather-Regular.ttf",
        message: expect.any(String),
      },
      {
        code: "font-substituted",
        requested: { family: "Courier New", weight: 400, style: "normal" },
        resolved: "JetBrainsMono-Regular.ttf",
        message: expect.any(String),
      },
      {
        code: "font-substituted",
        requested: { family: "Georgia", weight: 700, style: "normal" },
        resolved: "Merriweather-Bold.ttf",
        message: expect.any(String),
      },
    ]);
  });

  it("is identical across two layouts and warning order is stable", () => {
    const doc = storyDoc([
      [{ text: "alpha", fontFamily: "Palatino" }],
      [{ text: "beta", fontFamily: "Menlo" }],
    ]);

    const first = layoutDocument(doc, registry);
    const second = layoutDocument(doc, registry);

    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(first.warnings).toEqual([
      {
        code: "font-substituted",
        requested: { family: "Palatino", weight: 400, style: "normal" },
        resolved: "Merriweather-Regular.ttf",
        message: expect.any(String),
      },
      {
        code: "font-substituted",
        requested: { family: "Menlo", weight: 400, style: "normal" },
        resolved: "JetBrainsMono-Regular.ttf",
        message: expect.any(String),
      },
    ]);
  });

  it("uses an embedded font asset instead of the bundled face and keeps its advances", async () => {
    const bytes = await readBundled("Merriweather-Bold.ttf");
    const doc = storyDoc(
      [[{ text: "Embedded Merriweather Bold", fontFamily: "Merriweather", fontWeight: 700 }]],
      {
        embedded: {
          id: "embedded",
          filename: "Merriweather-Bold.ttf",
          mimeType: "font/ttf",
          sha256: "0".repeat(64),
        },
      },
    );

    // Empty registry: only the embedded asset can provide the face.
    const embeddedOnly = new FontRegistry();
    const result = layoutDocument(doc, embeddedOnly, { assets: { embedded: bytes } });

    expect(result.warnings).toEqual([]);
    const runs = result.frames[0]?.lines[0]?.runs ?? [];
    const run = runs[0];
    expect(run?.resolvedFace.file).toBe("embedded");
    expect(run?.resolvedFace.family).toBe("Merriweather");
    expect(run?.resolvedFace.weight).toBe(700);
    expect(runs.map((placed) => placed.text).join(" ")).toBe("Embedded Merriweather Bold");
    // Runs are per-word (contract §5: spaces are not part of a run), so each run's advance must
    // match the bundled face measured on that run's own text.
    for (const placed of runs) {
      expect(placed.widthPt).toBeCloseTo(
        registry.measure({ family: "Merriweather", weight: 700, style: "normal" }, placed.text, 12)
          .advanceWidthPt,
        5,
      );
    }
  });

  it("warns font-invalid for corrupt embedded bytes and falls back deterministically", () => {
    const doc = storyDoc([[{ text: "Fallback please", fontFamily: "Comic Sans MS" }]], {
      broken: {
        id: "broken",
        filename: "Broken.ttf",
        mimeType: "font/ttf",
        sha256: "0".repeat(64),
      },
    });

    const result = layoutDocument(doc, registry, {
      assets: { broken: new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]) },
    });

    expect(result.frames[0]?.lines.length).toBeGreaterThan(0);
    expect(result.warnings).toEqual([
      { code: "font-invalid", assetId: "broken", message: expect.any(String) },
      {
        code: "font-substituted",
        requested: { family: "Comic Sans MS", weight: 400, style: "normal" },
        resolved: "Inter-Regular.ttf",
        message: expect.any(String),
      },
    ]);
  });

  it("warns font-invalid when a declared font asset has no bytes", () => {
    const doc = storyDoc([[{ text: "Missing bytes", fontFamily: "serif" }]], {
      missing: {
        id: "missing",
        filename: "Missing.ttf",
        mimeType: "font/otf",
        sha256: "0".repeat(64),
      },
    });

    const result = layoutDocument(doc, registry, { assets: {} });

    expect(result.warnings[0]).toEqual({
      code: "font-invalid",
      assetId: "missing",
      message: expect.any(String),
    });
    expect(result.warnings[1]).toEqual({
      code: "font-substituted",
      requested: { family: "serif", weight: 400, style: "normal" },
      resolved: "Merriweather-Regular.ttf",
      message: expect.any(String),
    });
  });

  it("does not warn for bundled and exact embedded faces", async () => {
    const bytes = await readBundled("Inter-Regular.ttf");
    const doc = storyDoc([[{ text: "Inter", fontFamily: "Inter" }]], {
      embedded: {
        id: "embedded",
        filename: "Inter-Regular.ttf",
        mimeType: "font/ttf",
        sha256: "0".repeat(64),
      },
    });

    const result = layoutDocument(doc, registry, { assets: { embedded: bytes } });

    expect(result.warnings).toEqual([]);
    expect(result.frames[0]?.lines[0]?.runs[0]?.resolvedFace).toEqual(
      expect.objectContaining({ file: "embedded", family: "Inter" }),
    );
  });
});
