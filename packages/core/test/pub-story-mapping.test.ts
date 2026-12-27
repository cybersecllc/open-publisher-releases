/**
 * `.pub` story mapping (#636 slice 2): each recovered story's paragraphs land in the shape
 * rectangle that declares its story id, not all in the first rectangle.
 *
 * The mapping is read back from the fixture bytes independently of the importer: `SYID` lists the
 * story ids, `STRS` the cumulative UTF-16 code-unit lengths that split the `TEXT` payload into one
 * piece per story, and the shapes declare which rectangle owns which story id (the Escher
 * ClientTextbox `0x2001` property for the 2000+ files, the `Contents` text-box block `+0x58` word
 * for Sample98.pub). A story with no rectangle must keep its text in a deterministic fallback
 * frame and be reported as `story-shape-unmapped`, never dropped.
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

type RawBounds = readonly [left: number, top: number, right: number, bottom: number];

interface RawChunk {
  readonly name: string;
  readonly payload: Uint8Array;
}

interface RawShape {
  readonly storyId: number;
  readonly bounds: RawBounds;
}

function readFixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(FIXTURES, name)));
}

function codes(warnings: readonly { code: PubImportWarningCode }[]): PubImportWarningCode[] {
  return warnings.map((warning) => warning.code);
}

function u32(view: DataView, offset: number): number {
  return view.getUint32(offset, true);
}

/** Reads the `CHNKINK ` directory of `Quill/QuillSub/CONTENTS` straight from the fixture bytes. */
function rawChunks(bytes: Uint8Array): RawChunk[] {
  const stream = openCompoundFile(bytes).readStream("Quill/QuillSub/CONTENTS");
  if (stream === undefined) throw new Error("fixture bug: no Quill/QuillSub/CONTENTS stream");
  const view = new DataView(stream.buffer, stream.byteOffset, stream.byteLength);
  const chunks: RawChunk[] = [];
  for (let entry = 0; entry < view.getUint16(0x0c, true); entry += 1) {
    const base = 0x20 + entry * 24;
    if (view.getUint16(base, true) !== 0x18) break;
    let name = "";
    for (let index = 0; index < 4; index += 1) {
      name += String.fromCharCode(stream[base + 2 + index]!);
    }
    const offset = u32(view, base + 0x10);
    const length = u32(view, base + 0x14);
    chunks.push({ name, payload: stream.subarray(offset, offset + length) });
  }
  return chunks;
}

function chunkPayload(chunks: readonly RawChunk[], name: string): Uint8Array {
  const chunk = chunks.find((candidate) => candidate.name === name);
  if (chunk === undefined) throw new Error(`fixture bug: no ${name} chunk`);
  return chunk.payload;
}

/** Splits the raw `TEXT` payload into one raw string per `SYID` story id, using `STRS` lengths. */
function rawStories(bytes: Uint8Array): { storyId: number; text: string }[] {
  const chunks = rawChunks(bytes);
  const syid = chunkPayload(chunks, "SYID");
  const strs = chunkPayload(chunks, "STRS");
  const syidView = new DataView(syid.buffer, syid.byteOffset, syid.byteLength);
  const strsView = new DataView(strs.buffer, strs.byteOffset, strs.byteLength);
  const count = u32(syidView, 4);
  expect(u32(strsView, 0)).toBe(count);
  expect(u32(strsView, 4)).toBe(8);
  const text = new TextDecoder("utf-16le").decode(chunkPayload(chunks, "TEXT"));
  const stories: { storyId: number; text: string }[] = [];
  let offset = 0;
  for (let index = 0; index < count; index += 1) {
    const storyId = u32(syidView, 8 + index * 4);
    const length = u32(strsView, 12 + index * 4);
    stories.push({ storyId, text: text.slice(offset, offset + length) });
    offset += length;
  }
  expect(offset).toBe(text.length);
  return stories;
}

/** Paragraphs of one raw story as the importer trims them: split on `\r`, trim ends, drop blanks. */
function paragraphsOf(raw: string): string[] {
  return raw
    .split("\r")
    .map((paragraph) => paragraph.trimEnd())
    .filter((paragraph) => paragraph !== "");
}

/** Text-shape rectangle and story id from an Escher ClientAnchor/ClientTextbox pair. */
function escherShapes(bytes: Uint8Array): RawShape[] {
  const stream = openCompoundFile(bytes).readStream("Escher/EscherStm");
  if (stream === undefined) return [];
  const view = new DataView(stream.buffer, stream.byteOffset, stream.byteLength);
  const shapes: RawShape[] = [];
  for (let offset = 0; offset + 8 <= stream.length; offset += 1) {
    if (view.getUint16(offset + 2, true) !== 0xf004) continue;
    if ((view.getUint16(offset, true) & 0xf) !== 0xf) continue;
    const length = view.getUint32(offset + 4, true);
    const payloadStart = offset + 8;
    const payloadEnd = payloadStart + length;
    if (payloadEnd > stream.length) continue;
    let storyId: number | undefined;
    let bounds: RawBounds | undefined;
    let child = payloadStart;
    let valid = true;
    while (child < payloadEnd) {
      if (child + 8 > payloadEnd) {
        valid = false;
        break;
      }
      const type = view.getUint16(child + 2, true);
      const recordLength = view.getUint32(child + 4, true);
      const dataStart = child + 8;
      const dataEnd = dataStart + recordLength;
      if (dataEnd > payloadEnd) {
        valid = false;
        break;
      }
      for (let base = dataStart; base + 6 <= dataEnd && storyId === undefined; base += 1) {
        if (type === 0xf00d && stream[base] === 0x01 && stream[base + 1] === 0x20) {
          const id = view.getUint32(base + 2, true);
          if (id > 0) storyId = id;
        }
      }
      for (let base = dataStart; base + 24 <= dataEnd && bounds === undefined; base += 1) {
        if (
          type === 0xf010 &&
          stream[base] === 0x01 &&
          stream[base + 1] === 0x20 &&
          stream[base + 6] === 0x02 &&
          stream[base + 7] === 0x20
        ) {
          bounds = [
            view.getInt32(base + 2, true),
            view.getInt32(base + 8, true),
            view.getInt32(base + 14, true),
            view.getInt32(base + 20, true),
          ];
        }
      }
      child = dataEnd;
    }
    if (!valid) continue;
    offset = payloadEnd - 1;
    if (storyId === undefined || bounds === undefined) continue;
    shapes.push({ storyId, bounds });
  }
  return shapes;
}

/** Text-shape blocks from Sample98.pub's 95/97 `Contents` stream, with their `+0x58` story id. */
function contentsShapes(bytes: Uint8Array): RawShape[] {
  const stream = openCompoundFile(bytes).readStream("Contents");
  if (stream === undefined) return [];
  const view = new DataView(stream.buffer, stream.byteOffset, stream.byteLength);
  const prefix = [0x08, 0x00, 0x7e, 0x76, 0x00, 0x00];
  const shapes: RawShape[] = [];
  for (let offset = 0; offset + 0x5a <= stream.length; offset += 1) {
    if (prefix.some((byte, index) => stream[offset + index] !== byte)) continue;
    const storyId = view.getUint16(offset + 0x58, true);
    if (storyId === 0) continue;
    const bounds: RawBounds = [
      view.getInt32(offset + 6, true),
      view.getInt32(offset + 10, true),
      view.getInt32(offset + 14, true),
      view.getInt32(offset + 18, true),
    ];
    if (bounds[2] <= bounds[0] || bounds[3] <= bounds[1]) continue;
    shapes.push({ storyId, bounds });
  }
  return shapes;
}

function toPt(emu: number): number {
  return Math.round((emu / EMU_PER_INCH) * POINTS_PER_INCH * 100) / 100;
}

function expectedRect(
  bounds: RawBounds,
  widthPt: number,
  heightPt: number,
): { x: number; y: number; width: number; height: number } {
  const halfWidth = Math.round(widthPt * (EMU_PER_INCH / POINTS_PER_INCH)) / 2;
  const halfHeight = Math.round(heightPt * (EMU_PER_INCH / POINTS_PER_INCH)) / 2;
  return {
    x: toPt(bounds[0] + halfWidth),
    y: toPt(bounds[1] + halfHeight),
    width: toPt(bounds[2] - bounds[0]),
    height: toPt(bounds[3] - bounds[1]),
  };
}

interface Frame {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly paragraphs: string[];
}

/** Every text frame in document order, with its own story's paragraph text. */
function framesOf(document: Document): Frame[] {
  const frames: Frame[] = [];
  for (const page of document.pages) {
    for (const object of page.objects) {
      if (object.type !== "text") continue;
      const story = document.stories[object.storyId];
      const paragraphs = (story?.paragraphs ?? [])
        .map((paragraph) => paragraph.runs.map((run) => run.text).join(""))
        .filter((text) => text !== "");
      frames.push({
        x: object.x,
        y: object.y,
        width: object.width,
        height: object.height,
        paragraphs,
      });
    }
  }
  return frames;
}

const MAPPED_FILES = [
  { name: "Simple.pub", shapes: "escher" as const },
  { name: "Sample_2010.pub", shapes: "escher" as const },
  { name: "Sample98.pub", shapes: "contents" as const },
];

describe.each(MAPPED_FILES)("$name story mapping from SYID/STRS", ({ name, shapes }) => {
  const bytes = readFixture(name);
  const result = importPubToDocument(bytes, { title: name });
  const stories = rawStories(bytes);
  const rawShapes = shapes === "escher" ? escherShapes(bytes) : contentsShapes(bytes);
  const { widthPt, heightPt } = result.document.pageSetup;

  it("reads one TEXT slice per SYID id, and the slices cover the payload exactly", () => {
    expect(stories.length).toBeGreaterThan(1);
    // The story ids in SYID are the ids the shapes declare, up to the unmatched ones.
    const shapeIds = new Set(rawShapes.map((shape) => shape.storyId));
    expect(stories.some((story) => shapeIds.has(story.storyId))).toBe(true);
    for (const shape of rawShapes) {
      expect(stories.some((story) => story.storyId === shape.storyId)).toBe(true);
    }
  });

  it("places each rectangle-owned story's paragraphs at the shape that declares its id", () => {
    expect(() => assertValidDocument(result.document)).not.toThrow();
    const frames = framesOf(result.document);
    expect(frames.length).toBeGreaterThanOrEqual(rawShapes.length);
    rawShapes.forEach((shape, index) => {
      const expected = paragraphsOf(stories.find((story) => story.storyId === shape.storyId)!.text);
      expect(frames[index]!.paragraphs).toEqual(expected);
      expect({
        x: frames[index]!.x,
        y: frames[index]!.y,
        width: frames[index]!.width,
        height: frames[index]!.height,
      }).toEqual(expectedRect(shape.bounds, widthPt, heightPt));
    });
  });

  it("keeps every recovered paragraph exactly once: nothing dropped, nothing duplicated", () => {
    const expected = stories.flatMap((story) => paragraphsOf(story.text)).sort();
    const placed = framesOf(result.document)
      .flatMap((frame) => frame.paragraphs)
      .sort();
    expect(placed).toEqual(expected);
  });
});

describe("Simple.pub story mapping", () => {
  const bytes = readFixture("Simple.pub");
  const result = importPubToDocument(bytes, { title: "Simple" });

  it("puts story 1's table in the first rectangle and story 3's in the second", () => {
    const stories = rawStories(bytes);
    const frames = framesOf(result.document);
    expect(frames).toHaveLength(2);
    expect(stories.map((story) => story.storyId)).toEqual([1, 3]);
    expect(frames[0]!.paragraphs).toEqual(paragraphsOf(stories[0]!.text));
    expect(frames[1]!.paragraphs).toEqual(paragraphsOf(stories[1]!.text));
    // The first story is the short 3-paragraph table, the second the 4-paragraph one.
    expect(frames[0]!.paragraphs).toHaveLength(3);
    expect(frames[1]!.paragraphs).toHaveLength(4);
  });
});

describe("Sample_2010.pub story mapping", () => {
  const bytes = readFixture("Sample_2010.pub");
  const result = importPubToDocument(bytes, { title: "Sample_2010" });
  const shapes = escherShapes(bytes);

  it("maps all six stories to their own shapes, including the table on page 2", () => {
    const stories = rawStories(bytes);
    const frames = framesOf(result.document);
    expect(shapes.map((shape) => shape.storyId)).toEqual([1, 3, 4, 6, 7, 8]);
    expect(frames).toHaveLength(6);
    const tableStory = stories.find((story) => story.storyId === 6)!;
    expect(paragraphsOf(tableStory.text)).toEqual([
      "Table on page 2",
      "Top right",
      "P2 table left",
      "P2 table right",
      "Bottom Left",
      "Bottom Right",
    ]);
    const tableFrame = frames[3]!;
    expect(tableFrame.paragraphs).toEqual(paragraphsOf(tableStory.text));
    expect({
      x: tableFrame.x,
      y: tableFrame.y,
      width: tableFrame.width,
      height: tableFrame.height,
    }).toEqual(
      expectedRect(
        shapes[3]!.bounds,
        result.document.pageSetup.widthPt,
        result.document.pageSetup.heightPt,
      ),
    );
  });
});

describe("Sample98.pub story mapping with an unmatched story", () => {
  const bytes = readFixture("Sample98.pub");
  const result = importPubToDocument(bytes, { title: "Sample98" });
  const shapes = contentsShapes(bytes);

  it("leaves story 6 out of the five rectangles because no shape declares it", () => {
    expect(shapes.map((shape) => shape.storyId)).toEqual([1, 3, 4, 7, 8]);
    const stories = rawStories(bytes);
    expect(stories.map((story) => story.storyId)).toEqual([1, 3, 4, 6, 7, 8]);
    const frames = framesOf(result.document);
    expect(frames).toHaveLength(shapes.length + 1);
    // Every rectangle-owned frame carries its own shape's story, in shape order.
    shapes.forEach((shape, index) => {
      expect(frames[index]!.paragraphs).toEqual(
        paragraphsOf(stories.find((story) => story.storyId === shape.storyId)!.text),
      );
    });
    // Story 6's text is not in any rectangle; it survives in the stacked fallback frame.
    const story6 = paragraphsOf(stories.find((story) => story.storyId === 6)!.text);
    expect(story6[0]).toBe("Table on page 2");
    for (const frame of frames.slice(0, shapes.length)) {
      expect(frame.paragraphs).not.toEqual(story6);
    }
    const fallback = frames[shapes.length]!;
    expect(fallback.paragraphs).toEqual(story6);
    expect(fallback.x).toBe(36);
    expect(codes(result.warnings)).toContain("story-shape-unmapped");
  });

  it("names the unmatched story id in the warning", () => {
    const warning = result.warnings.find((entry) => entry.code === "story-shape-unmapped");
    expect(warning?.message).toContain("story id 6");
  });
});
