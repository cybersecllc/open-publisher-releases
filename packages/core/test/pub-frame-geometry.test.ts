/**
 * `.pub` frame geometry (#636 slice 1): a real file's text frames sit at the shape rectangles its
 * bytes declare, not stacked at the page margin.
 *
 * The fixtures' shapes are decoded from two independent sources — OfficeArt `SpContainer` records
 * (`ClientAnchor` property ids `0x2001`..`0x2004`) in `Escher/EscherStm`, and for the Publisher 98
 * file (whose Escher stream is empty) the `08 00 7e 76` text-box blocks named by the `Contents`
 * trailer. The tests below read those raw EMU values back out of the fixture bytes and assert the
 * converted frames are exactly those rectangles converted against the page centre, so a rounded or
 * invented position cannot pass.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  assertValidDocument,
  importPubToDocument,
  openCompoundFile,
  type Document,
  type PubImportWarningCode,
} from "@opub/core";

const FIXTURES = join(import.meta.dirname, "fixtures", "pub");
const EMU_PER_INCH = 914_400;
const POINTS_PER_INCH = 72;
const EMU_PER_PT = EMU_PER_INCH / POINTS_PER_INCH;

type RawBounds = readonly [left: number, top: number, right: number, bottom: number];

/** Text-shape anchors in Simple.pub's Escher stream, in stream order. */
const SIMPLE_RAW: readonly RawBounds[] = [
  [-3_060_000, -4_554_000, 2_916_000, -3_834_000],
  [-2_916_000, -3_582_000, 720_000, -2_559_600],
];

/** Text-shape anchors in Sample_2010.pub's Escher stream, in stream order. */
const SAMPLE_2010_RAW: readonly RawBounds[] = [
  [-2_700_000, -4_446_000, 2_376_000, -3_474_000],
  [-2_700_000, -3_294_000, 2_484_000, -2_214_000],
  [-2_952_000, -4_410_000, 2_412_000, -2_862_000],
  [-2_412_000, -2_538_000, 1_152_000, -1_880_436],
  [-2_376_000, -90_000, 2_016_000, 594_000],
  [-2_340_000, 882_000, 2_196_000, 2_610_000],
];

function readFixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(FIXTURES, name)));
}

function codes(warnings: readonly { code: PubImportWarningCode }[]): PubImportWarningCode[] {
  return warnings.map((warning) => warning.code);
}

function toPt(emu: number): number {
  return Math.round((emu / EMU_PER_INCH) * POINTS_PER_INCH * 100) / 100;
}

/** The rectangle the importer should build from centre-relative EMU bounds on this page. */
function expectedRect(
  raw: RawBounds,
  widthPt: number,
  heightPt: number,
): { x: number; y: number; width: number; height: number } {
  const halfWidth = Math.round(widthPt * EMU_PER_PT) / 2;
  const halfHeight = Math.round(heightPt * EMU_PER_PT) / 2;
  return {
    x: toPt(raw[0] + halfWidth),
    y: toPt(raw[1] + halfHeight),
    width: toPt(raw[2] - raw[0]),
    height: toPt(raw[3] - raw[1]),
  };
}

function textFrames(document: Document): { x: number; y: number; width: number; height: number }[] {
  return (document.pages[0]?.objects ?? [])
    .filter((object) => object.type === "text")
    .map((object) => ({ x: object.x, y: object.y, width: object.width, height: object.height }));
}

function containsBytes(haystack: Uint8Array, needle: Uint8Array): boolean {
  if (needle.length === 0 || needle.length > haystack.length) return false;
  for (let start = 0; start <= haystack.length - needle.length; start += 1) {
    let matched = true;
    for (let offset = 0; offset < needle.length; offset += 1) {
      if (haystack[start + offset] !== needle[offset]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

/** Bytes of the `01 20 <i32> 02 20 <i32> 03 20 <i32> 04 20 <i32>` anchor property sequence. */
function anchorPattern(raw: RawBounds): Uint8Array {
  const bytes = new Uint8Array(24);
  const view = new DataView(bytes.buffer);
  for (const [index, id] of [0x01, 0x02, 0x03, 0x04].entries()) {
    bytes[index * 6] = id;
    bytes[index * 6 + 1] = 0x20;
    view.setInt32(index * 6 + 2, raw[index]!, true);
  }
  return bytes;
}

/** Scans Sample98.pub's chunked `Contents` for text-box blocks and returns their raw EMU bounds. */
function sample98RawBounds(bytes: Uint8Array): RawBounds[] {
  const contents = openCompoundFile(bytes).readStream("Contents");
  if (contents === undefined) throw new Error("fixture bug: Sample98.pub has no Contents stream");
  const view = new DataView(contents.buffer, contents.byteOffset, contents.byteLength);
  const prefix = [0x08, 0x00, 0x7e, 0x76, 0x00, 0x00];
  const bounds: RawBounds[] = [];
  for (let offset = 0; offset + 0x5a <= contents.length; offset += 1) {
    let matchesPrefix = true;
    for (let index = 0; index < prefix.length; index += 1) {
      if (contents[offset + index] !== prefix[index]) {
        matchesPrefix = false;
        break;
      }
    }
    if (!matchesPrefix) continue;
    if (view.getUint16(offset + 0x58, true) === 0) continue; // empty template block
    const raw: RawBounds = [
      view.getInt32(offset + 6, true),
      view.getInt32(offset + 10, true),
      view.getInt32(offset + 14, true),
      view.getInt32(offset + 18, true),
    ];
    if (raw[2] <= raw[0] || raw[3] <= raw[1]) continue;
    bounds.push(raw);
  }
  return bounds;
}

describe.each([
  { name: "Simple.pub", raw: SIMPLE_RAW, source: "escher" as const },
  { name: "Sample_2010.pub", raw: SAMPLE_2010_RAW, source: "escher" as const },
])("$name frame geometry from Escher ClientAnchor", ({ name, raw, source }) => {
  const bytes = readFixture(name);
  const result = importPubToDocument(bytes, { title: name });

  it("places every text frame at the declared shape rectangle", () => {
    expect(() => assertValidDocument(result.document)).not.toThrow();
    const { widthPt, heightPt } = result.document.pageSetup;
    expect(textFrames(result.document)).toEqual(
      raw.map((bounds) => expectedRect(bounds, widthPt, heightPt)),
    );
  });

  it("heads the production path: each rectangle's raw EMU values occur in the Escher stream", () => {
    const escher = openCompoundFile(bytes).readStream("Escher/EscherStm");
    expect(escher).toBeDefined();
    expect(escher!.length).toBeGreaterThan(0);
    for (const bounds of raw) {
      expect(containsBytes(escher!, anchorPattern(bounds))).toBe(true);
    }
    expect(source).toBe("escher");
  });

  it("does not report frame geometry as approximated", () => {
    expect(codes(result.warnings)).not.toContain("frame-geometry-approximated");
  });
});

describe("Sample98.pub frame geometry from Contents blocks", () => {
  const bytes = readFixture("Sample98.pub");
  const result = importPubToDocument(bytes, { title: "Sample98" });
  const raw = sample98RawBounds(bytes);

  it("decodes five text boxes whose frames are not all identical or at the origin", () => {
    expect(raw.length).toBe(5);
    expect(result.document.pages.length).toBeGreaterThan(0);
    const frames = textFrames(result.document);
    // Five rectangle-owned frames plus the stacked fallback frame for story 6, which carries text
    // ("Table on page 2"...) but has no shape rectangle in this file (see #636 slice 2).
    expect(frames).toHaveLength(raw.length + 1);
    expect(new Set(frames.map((frame) => JSON.stringify(frame))).size).toBeGreaterThan(1);
    expect(frames.some((frame) => frame.x !== 36 || frame.y !== 36)).toBe(true);
  });

  it("places each frame at the bounds stored in its `08 00 7e 76` block", () => {
    const { widthPt, heightPt } = result.document.pageSetup;
    // The rectangles come first, in shape stream order; the unmatched story's stacked frame
    // follows at the page margin because this file has no shape that declares story 6.
    expect(textFrames(result.document).slice(0, raw.length)).toEqual(
      raw.map((bounds) => expectedRect(bounds, widthPt, heightPt)),
    );
  });

  it("reports the story with no owning rectangle instead of dropping its text", () => {
    expect(codes(result.warnings)).toContain("story-shape-unmapped");
    expect(codes(result.warnings)).not.toContain("frame-geometry-approximated");
  });
});
