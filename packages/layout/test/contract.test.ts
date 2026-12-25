/**
 * Contract guard for `docs/LAYOUT_CONTRACT.md`.
 *
 * The document is the authoritative statement of what `layoutDocument` returns. This test reads
 * the two machine-readable blocks it contains and asserts them against the live code:
 *
 *   1. `required-fields` — every field the doc marks required must exist on a real `LayoutResult`
 *      at that level of the tree. Dropping a field from the implementation without editing the doc
 *      (or documenting a field the code never sets) fails here.
 *   2. `fallback-metrics` — the numbers the doc quotes for a face with no decoration tables must
 *      equal the exported `DECORATION_FALLBACK` constants.
 *
 * It also checks that `docs/ARCHITECTURE.md` §5.2 links to the contract, so the doc cannot be
 * orphaned by a later edit.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { beforeAll, describe, expect, it } from "vitest";
import { parseDocument } from "@opub/core";
import type { FontRegistry } from "@opub/templates";

import {
  DECORATION_FALLBACK,
  TABLE_CELL_FONT_SIZE_PT,
  decorationSegments,
  layoutDocument,
  mergeAdjacentDecorations,
  type DecorationSegment,
  type FrameLayout,
  type LayoutLine,
  type LayoutResult,
  type LayoutRun,
  type LayoutWarning,
} from "../src/index.js";

import { loadTestRegistry } from "./helpers.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const DOCS_DIR = path.resolve(here, "..", "..", "..", "docs");

/** Field lists keyed by the type name used in the doc's `required-fields` block. */
function parseBlock(markdown: string, name: string): Map<string, string[]> {
  const pattern = new RegExp(`<!--\\s*${name}\\s*([\\s\\S]*?)-->`, "u");
  const block = pattern.exec(markdown)?.[1];
  if (block === undefined) throw new Error(`docs are missing the "${name}" block`);

  const entries = new Map<string, string[]>();
  for (const raw of block.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const separator = line.indexOf(":");
    if (separator === -1) throw new Error(`malformed "${name}" line: ${line}`);
    const type = line.slice(0, separator).trim();
    const fields = line
      .slice(separator + 1)
      .split(",")
      .map((field) => field.trim())
      .filter((field) => field !== "");
    entries.set(type, fields);
  }
  return entries;
}

/** A document whose first line carries one underline and one strikethrough. */
function decoratedDocument() {
  return parseDocument({
    schemaVersion: 1,
    id: "doc",
    title: "Contract",
    displayUnit: "pt",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      facingPages: false,
      margins: { top: 0, bottom: 0, inside: 0, outside: 0 },
      bleedPt: 0,
      columns: { count: 1, gutterPt: 12 },
    },
    styles: { paragraph: {}, character: {} },
    stories: {
      s: {
        id: "s",
        paragraphs: [
          {
            id: "p1",
            runs: [{ text: "decorated run", fontSizePt: 11, underline: true, strikethrough: true }],
          },
        ],
      },
    },
    masterPages: {},
    pages: [
      {
        id: "pg",
        objects: [{ id: "tf", type: "text", x: 0, y: 0, width: 400, height: 200, storyId: "s" }],
      },
    ],
    assets: {},
  });
}

/**
 * A document that emits all three real `LayoutWarning` variants, and whose story flows through a
 * two-frame chain so the warnings are produced by the wrapped/chained path, not just `layoutFlow`.
 *
 *   - `font-invalid`        — the document declares font asset `missing`; no bytes are supplied.
 *   - `font-substituted`    — the run asks for "Comic Sans MS", which is not bundled.
 *   - `unknown-merge-field` — the run contains `{{Missing}}` and no record defines that field.
 */
function warningDocument() {
  return parseDocument({
    schemaVersion: 1,
    id: "warn",
    title: "Warnings contract",
    displayUnit: "pt",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      facingPages: false,
      margins: { top: 0, bottom: 0, inside: 0, outside: 0 },
      bleedPt: 0,
      columns: { count: 1, gutterPt: 12 },
    },
    styles: {
      paragraph: { body: { id: "body", name: "Body", align: "justify", lineHeight: 1.4 } },
      character: {},
    },
    stories: {
      s: {
        id: "s",
        paragraphs: [
          {
            id: "p1",
            runs: [
              { text: "Dear {{Missing}} friend,", fontSizePt: 11, fontFamily: "Comic Sans MS" },
            ],
          },
          {
            id: "p2",
            styleId: "body",
            runs: [
              {
                text: Array.from({ length: 120 }, () => "contract").join(" "),
                fontSizePt: 11,
                fontFamily: "Comic Sans MS",
              },
            ],
          },
        ],
      },
    },
    masterPages: {},
    pages: [
      {
        id: "pg1",
        objects: [
          {
            id: "f1",
            type: "text",
            x: 40,
            y: 40,
            width: 300,
            height: 90,
            storyId: "s",
            nextFrameId: "f2",
          },
        ],
      },
      {
        id: "pg2",
        objects: [
          {
            id: "f2",
            type: "text",
            x: 40,
            y: 40,
            width: 300,
            height: 400,
            storyId: "s",
            prevFrameId: "f1",
          },
        ],
      },
    ],
    assets: {
      missing: {
        id: "missing",
        filename: "Missing.ttf",
        mimeType: "font/ttf",
        sha256: "0".repeat(64),
      },
    },
  });
}

/**
 * A document that drives all three `LayoutRun` producers in one pass:
 *
 *   - `solo`   — a standalone frame with no exclusions, laid out by `layoutFlow`;
 *   - `chain1`/`chain2` — a linked frame pair, laid out by `layoutWrapped`;
 *   - `table`  — cell runs placed by `layoutTable`, one styled at 14 pt and one left to the
 *                `TABLE_CELL_FONT_SIZE_PT` default.
 *
 * Every run must carry the size it was shaped at; the exporter never re-measures to recover it.
 */
function fontSizeDocument() {
  return parseDocument({
    schemaVersion: 1,
    id: "sizes",
    title: "Point sizes",
    displayUnit: "pt",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      facingPages: false,
      margins: { top: 0, bottom: 0, inside: 0, outside: 0 },
      bleedPt: 0,
      columns: { count: 1, gutterPt: 12 },
    },
    styles: { paragraph: {}, character: {} },
    stories: {
      solo: {
        id: "solo",
        paragraphs: [{ id: "solo-p", runs: [{ text: "Standalone flow", fontSizePt: 12 }] }],
      },
      chained: {
        id: "chained",
        paragraphs: [
          { id: "chain-p1", runs: [{ text: "First linked paragraph", fontSizePt: 9 }] },
          { id: "chain-p2", runs: [{ text: "Second linked paragraph", fontSizePt: 9 }] },
        ],
      },
    },
    masterPages: {},
    pages: [
      {
        id: "pg1",
        objects: [
          { id: "solo", type: "text", x: 40, y: 40, width: 280, height: 60, storyId: "solo" },
          {
            id: "chain1",
            type: "text",
            x: 40,
            y: 140,
            width: 280,
            height: 40,
            storyId: "chained",
            nextFrameId: "chain2",
          },
          {
            id: "table",
            type: "table",
            x: 340,
            y: 140,
            width: 200,
            height: 24,
            rows: 1,
            cols: 2,
            colWidthsPt: [100, 100],
            rowHeightsPt: [24],
            cells: [[{ text: "Styled", style: { fontSizePt: 14 } }, { text: "Default" }]],
            borderColor: "#000000",
          },
        ],
      },
      {
        id: "pg2",
        objects: [
          {
            id: "chain2",
            type: "text",
            x: 40,
            y: 40,
            width: 280,
            height: 400,
            storyId: "chained",
            prevFrameId: "chain1",
          },
        ],
      },
    ],
    assets: {},
  });
}

/** Every number reachable from `value`, with the property path, for the 6-decimal invariant. */
function numbersIn(value: unknown, path = "$"): { path: string; value: number }[] {
  if (typeof value === "number") return [{ path, value }];
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => numbersIn(item, `${path}[${index}]`));
  }
  if (value !== null && typeof value === "object") {
    return Object.entries(value).flatMap(([key, child]) => numbersIn(child, `${path}.${key}`));
  }
  return [];
}

describe("layout contract document", () => {
  let markdown = "";
  let required = new Map<string, string[]>();
  let registry: FontRegistry;
  let result: LayoutResult;
  let warned: LayoutResult;

  beforeAll(async () => {
    markdown = await readFile(path.join(DOCS_DIR, "LAYOUT_CONTRACT.md"), "utf8");
    required = parseBlock(markdown, "required-fields");
    registry = await loadTestRegistry();
    result = layoutDocument(decoratedDocument(), registry);
    // No bytes supplied for the declared font asset, so the real `font-invalid` path runs.
    warned = layoutDocument(warningDocument(), registry, { assets: {} });
  });

  /** Asserts each documented field is an own property of `sample`. */
  function expectFields(type: string, sample: object | undefined): void {
    const fields = required.get(type);
    expect(fields, `doc lists no fields for ${type}`).toBeDefined();
    expect(sample, `no produced ${type} to inspect`).toBeDefined();
    for (const field of fields ?? []) {
      expect(
        Object.prototype.hasOwnProperty.call(sample, field),
        `${type}.${field} is documented as required but missing from the produced object`,
      ).toBe(true);
    }
  }

  it("lists every level of the tree", () => {
    for (const type of [
      "LayoutResult",
      "FrameLayout",
      "LayoutLine",
      "LayoutRun",
      "LayoutWarning",
      "DecorationSegment",
    ]) {
      expect(required.has(type), `doc does not describe ${type}`).toBe(true);
    }
  });

  it("every documented required field exists on a produced result", () => {
    const frame: FrameLayout | undefined = result.frames[0];
    const line: LayoutLine | undefined = frame?.lines[0];
    const run: LayoutRun | undefined = line?.runs[0];
    const decoration: DecorationSegment | undefined = line?.decorations.find(
      (segment) => segment.kind === "underline",
    );
    // Every warning below is produced by `layoutDocument` itself (see `warningDocument`), never a
    // hand-written probe: dropping a field from a warning type fails this test.
    const warning: LayoutWarning | undefined = warned.warnings[0];

    expectFields("LayoutResult", result);
    expectFields("FrameLayout", frame);
    expectFields("LayoutLine", line);
    expectFields("LayoutRun", run);
    expectFields("DecorationSegment", decoration);
    expectFields("LayoutWarning", warning);
  });

  it("emits all three real warning variants and checks every one against the documented fields", () => {
    expect(warned.warnings.length).toBeGreaterThanOrEqual(3);
    const codes = new Set(warned.warnings.map((warning) => warning.code));
    expect([...codes].sort()).toEqual(["font-invalid", "font-substituted", "unknown-merge-field"]);

    const fields = required.get("LayoutWarning") ?? [];
    for (const warning of warned.warnings) {
      for (const field of fields) {
        expect(
          Object.prototype.hasOwnProperty.call(warning, field),
          `LayoutWarning.${field} missing on emitted ${warning.code}`,
        ).toBe(true);
      }
      expect(typeof warning.message).toBe("string");
      expect(warning.message.length).toBeGreaterThan(0);
      if (warning.code === "font-invalid") expect(typeof warning.assetId).toBe("string");
      if (warning.code === "font-substituted") {
        expect(typeof warning.resolved).toBe("string");
        expect(typeof warning.requested.family).toBe("string");
      }
      if (warning.code === "unknown-merge-field") expect(warning.field).toBe("Missing");
    }
  });

  it("exercises the chained/wrapped path and keeps every number at 6 decimals", () => {
    // A two-frame chain: f1 is small, f2 continues the same story, so both are laid out by
    // `layoutWrapped` rather than `layoutFlow`.
    expect(warned.frames.map((frame) => frame.frameId)).toEqual(["f1", "f2"]);
    const [first, second] = warned.frames;
    expect(first?.lines.length).toBeGreaterThan(0);
    expect(second?.lines.length).toBeGreaterThan(0);
    expect(first?.hasOverflow).toBe(false);
    expect(second?.hasOverflow).toBe(false);

    const numbers = numbersIn(warned.frames);
    expect(numbers.length).toBeGreaterThan(100);
    for (const { path, value } of numbers) {
      expect(Number.isFinite(value), `${path} is not finite`).toBe(true);
      expect(value * 1e6, `${path} has more than 6 decimals`).toBeCloseTo(
        Math.round(value * 1e6),
        6,
      );
    }

    // Runs never carry the inter-word spaces; the gap is implied by `x` (contract §5).
    for (const frame of warned.frames) {
      for (const line of frame.lines) {
        for (const run of line.runs) expect(run.text).not.toMatch(/\s/u);
      }
    }
  });

  it("carries the measured point size on every run from every producer", () => {
    const sized = layoutDocument(fontSizeDocument(), registry);
    // One layoutFlow frame, one layoutWrapped chain of two, one layoutTable.
    expect(sized.frames.map((frame) => frame.frameId)).toEqual(["solo", "chain1", "chain2"]);
    expect(sized.tables.map((table) => table.tableId)).toEqual(["table"]);

    const frameRuns = sized.frames.flatMap((frame) =>
      frame.lines.flatMap((line) => line.runs.map((run) => ({ frameId: frame.frameId, run }))),
    );
    expect(frameRuns.length).toBeGreaterThan(0);
    for (const { frameId, run } of frameRuns) {
      expect(
        Object.prototype.hasOwnProperty.call(run, "fontSizePt"),
        'LayoutRun.fontSizePt is missing from run "' + run.text + '" in ' + frameId,
      ).toBe(true);
      expect(
        Number.isFinite(run.fontSizePt) && run.fontSizePt > 0,
        "LayoutRun.fontSizePt must be positive, got " + run.fontSizePt + " for " + frameId,
      ).toBe(true);
      // The advance is measured here, so no renderer has to recover a size from it.
      expect(run.widthPt, "LayoutRun.widthPt is missing a measured advance").toBeGreaterThan(0);
    }
    // Each producer keeps the authored size exactly; a width-derived guess would not.
    expect(
      new Set(
        frameRuns.filter(({ frameId }) => frameId === "solo").map(({ run }) => run.fontSizePt),
      ),
    ).toEqual(new Set([12]));
    expect(
      new Set(
        frameRuns.filter(({ frameId }) => frameId !== "solo").map(({ run }) => run.fontSizePt),
      ),
    ).toEqual(new Set([9]));

    const tableRuns = sized.tables.flatMap((table) => table.cells.flatMap((cell) => cell.runs));
    // Row-major: the styled cell first, then the cell using the table default size.
    expect(tableRuns.map((run) => run.text)).toEqual(["Styled", "Default"]);
    expect(tableRuns.map((run) => run.fontSizePt)).toEqual([14, TABLE_CELL_FONT_SIZE_PT]);
    for (const run of tableRuns) {
      expect(
        Object.prototype.hasOwnProperty.call(run, "fontSizePt"),
        'table cell run "' + run.text + '" has no fontSizePt',
      ).toBe(true);
      expect(run.widthPt, "table cell run has no measured advance").toBeGreaterThan(0);
      expect(run.resolvedFace.file.length, "table cell run names no face file").toBeGreaterThan(0);
    }
  });

  it("quotes fallback metrics that match the exported constants", () => {
    const fallback = parseBlock(markdown, "fallback-metrics");
    const quoted = new Map<string, number>();
    for (const [key, values] of fallback) quoted.set(key, Number(values[0]));

    for (const [key, value] of Object.entries(DECORATION_FALLBACK)) {
      expect(quoted.has(key), `doc does not quote ${key}`).toBe(true);
      expect(quoted.get(key), `${key} differs between docs and code`).toBeCloseTo(value, 6);
    }
  });

  it("describes the exported entry points and is linked from ARCHITECTURE §5.2", async () => {
    expect(typeof decorationSegments).toBe("function");
    expect(typeof mergeAdjacentDecorations).toBe("function");
    expect(markdown).toContain("layoutDocument");
    expect(markdown).toContain("decorationSegments");

    const architecture = await readFile(path.join(DOCS_DIR, "ARCHITECTURE.md"), "utf8");
    const section = architecture.slice(architecture.indexOf("### 5.2"));
    expect(section).toContain("LAYOUT_CONTRACT.md");
  });
});
