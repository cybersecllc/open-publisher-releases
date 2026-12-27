/**
 * Page geometry (#496 follow-up): a real `.pub` must import at the page size stored in the file,
 * not a hardcoded US Letter page.
 *
 * Publisher keeps the page size in the `Contents` document stream — the DOCUMENT chunk
 * (`u16` marker `0x0015`, width/height as `u32` EMU at `+0x14`/`+0x18`) in the 95/97/2000 dialect,
 * and the DOCUMENT_SIZE property block in the 2002+ dialect — not in the `CHNKINK ` stream that
 * holds the words. `importPubToDocument` decodes that stream with `decodePubPageGeometry` and
 * sizes the chunk-decoded pages accordingly, falling back to US Letter (with
 * `page-geometry-approximated`) only when no geometry is readable.
 *
 * All three Apache POI fixtures store A4: 7560000 × 10692000 EMU. The task brief assumed two of
 * them were Letter, but the bytes disagree in both dialects, so the tests pin the file's own size
 * and cover Letter with a synthetic 2002+ `Contents` stream.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  decodePubPageGeometry,
  importPubToDocument,
  openCompoundFile,
  type PubImportWarningCode,
} from "@opub/core";

const FIXTURES = join(import.meta.dirname, "fixtures", "pub");
const EMU_PER_INCH = 914_400;
const POINTS_PER_INCH = 72;

/** A4 as Published stores it: 210 mm × 297 mm at 36000 EMU per mm. */
const A4_WIDTH_EMU = 7_560_000;
const A4_HEIGHT_EMU = 10_692_000;
/** US Letter: 8.5 in × 11 in. */
const LETTER_WIDTH_EMU = 7_772_400;
const LETTER_HEIGHT_EMU = 10_058_400;

/** `7560000 / 914400 * 72 = 595.2755905511812`, rounded by the importer to 1/100 pt. */
const A4_WIDTH_PT = Math.round((A4_WIDTH_EMU / EMU_PER_INCH) * POINTS_PER_INCH * 100) / 100; // 595.28
/** `10692000 / 914400 * 72 = 841.8897637795277`. */
const A4_HEIGHT_PT = Math.round((A4_HEIGHT_EMU / EMU_PER_INCH) * POINTS_PER_INCH * 100) / 100; // 841.89

function readFixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(FIXTURES, name)));
}

function codes(warnings: readonly { code: PubImportWarningCode }[]): PubImportWarningCode[] {
  return warnings.map((warning) => warning.code);
}

/**
 * A version-3 compound file holding `streams` as root-level streams, in order.
 *
 * Each stream is padded to at least one 512-byte sector so the reader takes the regular (not
 * mini) stream path; the directory lives in sector 0 and the FAT in sector 1, matching what the
 * container reader expects.
 */
function buildContainer(streams: readonly { name: string; payload: Uint8Array }[]): Uint8Array {
  const SECTOR = 512;
  const FREE = 0xffffffff;
  const ENDOFCHAIN = 0xfffffffe;
  const FATSECT = 0xfffffffd;
  const NOSTREAM = 0xffffffff;
  const padded = streams.map((stream) => {
    const out = new Uint8Array(
      Math.max(SECTOR, Math.ceil(stream.payload.length / SECTOR) * SECTOR),
    );
    out.set(stream.payload);
    return out;
  });
  const dataSectors = padded.reduce((total, stream) => total + stream.length / SECTOR, 0);
  const fatSector = 1;
  const dataStart = 2;
  const totalSectors = dataStart + dataSectors;

  const bytes = new Uint8Array(SECTOR + totalSectors * SECTOR);
  const view = new DataView(bytes.buffer);
  const sectorOffset = (sector: number): number => (sector + 1) * SECTOR;

  for (const [index, byte] of [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1].entries()) {
    view.setUint8(index, byte);
  }
  view.setUint16(0x18, 0x003e, true);
  view.setUint16(0x1a, 3, true);
  view.setUint16(0x1c, 0xfffe, true);
  view.setUint16(0x1e, 9, true);
  view.setUint16(0x20, 6, true);
  view.setUint32(0x2c, 1, true); // one FAT sector
  view.setUint32(0x30, 0, true); // directory at sector 0
  view.setUint32(0x38, 4096, true);
  view.setUint32(0x3c, ENDOFCHAIN, true);
  view.setUint32(0x40, 0, true);
  view.setUint32(0x44, ENDOFCHAIN, true);
  view.setUint32(0x48, 0, true);
  for (let entry = 0; entry < 109; entry += 1) {
    view.setUint32(0x4c + entry * 4, entry === 0 ? fatSector : FREE, true);
  }

  const fat = new Uint32Array(SECTOR / 4).fill(FREE);
  fat[0] = ENDOFCHAIN; // single directory sector
  fat[fatSector] = FATSECT;
  for (let index = 0; index < dataSectors; index += 1) {
    const sector = dataStart + index;
    fat[sector] = index === dataSectors - 1 ? ENDOFCHAIN : sector + 1;
  }
  for (const [index, value] of fat.entries()) {
    view.setUint32(sectorOffset(fatSector) + index * 4, value, true);
  }

  const writeEntry = (
    offset: number,
    entryName: string,
    type: number,
    child: number,
    right: number,
    start: number,
    size: number,
  ): void => {
    const units = [...entryName].map((character) => character.charCodeAt(0));
    units.push(0);
    for (let index = 0; index < units.length; index += 1) {
      view.setUint16(offset + index * 2, units[index]!, true);
    }
    view.setUint16(offset + 0x40, units.length * 2, true);
    view.setUint8(offset + 0x42, type);
    view.setUint8(offset + 0x43, 1);
    view.setUint32(offset + 0x44, NOSTREAM, true);
    view.setUint32(offset + 0x48, right, true);
    view.setUint32(offset + 0x4c, child, true);
    view.setUint32(offset + 0x74, start, true);
    view.setUint32(offset + 0x78, size, true);
    view.setUint32(offset + 0x7c, 0, true);
  };

  writeEntry(sectorOffset(0), "Root Entry", 5, 1, NOSTREAM, ENDOFCHAIN, 0);
  let nextSector = dataStart;
  for (const [index, stream] of padded.entries()) {
    writeEntry(
      sectorOffset(0) + (index + 1) * 128,
      streams[index]!.name,
      2,
      NOSTREAM,
      index + 1 < padded.length ? index + 2 : NOSTREAM,
      nextSector,
      stream.length,
    );
    bytes.set(stream, sectorOffset(nextSector));
    nextSector += stream.length / SECTOR;
  }
  return bytes;
}

/** A 2002+ `Contents` stream (`E8 AC 2C 00`) whose DOCUMENT_SIZE block declares `w × h` EMU. */
function contentsStream(widthEmu: number, heightEmu: number): Uint8Array {
  const bytes = new Uint8Array(4096);
  const view = new DataView(bytes.buffer);
  bytes.set([0xe8, 0xac, 0x2c, 0x00]);
  // Block prefix `00 88 <u32 length>`, then the width/height property pair.
  const base = 0x40;
  view.setUint8(base, 0x00);
  view.setUint8(base + 1, 0x88);
  view.setUint32(base + 2, 0x28, true);
  view.setUint8(base + 6, 0x03);
  view.setUint8(base + 7, 0x20);
  view.setUint32(base + 8, widthEmu, true);
  view.setUint8(base + 12, 0x04);
  view.setUint8(base + 13, 0x20);
  view.setUint32(base + 14, heightEmu, true);
  return bytes;
}

/** A `CHNKINK ` stream with one `TEXT` chunk carrying `text` as UTF-16LE. */
function chunkTextStream(text: string): Uint8Array {
  const bytes = new Uint8Array(4096);
  const view = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode("CHNKINK "));
  view.setUint16(0x0c, 1, true); // one directory entry
  const entry = 0x20;
  view.setUint16(entry, 0x18, true);
  bytes.set(new TextEncoder().encode("TEXT"), entry + 0x02);
  view.setUint16(entry + 0x06, 0, true); // chunk index
  const payload = new Uint8Array(text.length * 2);
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    payload[index * 2] = code & 0xff;
    payload[index * 2 + 1] = code >> 8;
  }
  const dataOffset = 0x200;
  view.setUint32(entry + 0x10, dataOffset, true);
  view.setUint32(entry + 0x14, payload.length, true);
  bytes.set(payload, dataOffset);
  return bytes;
}

describe("decodePubPageGeometry", () => {
  it("reads A4 out of Sample_2010.pub's 2002+ DOCUMENT_SIZE block", () => {
    const container = openCompoundFile(readFixture("Sample_2010.pub"));
    const contents = container.readStream("Contents");
    expect(contents).toBeDefined();
    // 7560000 EMU / 914400 EMU-per-inch = 8.2677 in; × 72 pt-per-inch = 595.28 pt.
    // 10692000 EMU / 914400 = 11.6929 in; × 72 = 841.89 pt.
    expect(decodePubPageGeometry(contents!)).toEqual({
      widthPt: A4_WIDTH_PT,
      heightPt: A4_HEIGHT_PT,
    });
    expect(A4_WIDTH_PT).toBe(595.28);
    expect(A4_HEIGHT_PT).toBe(841.89);
  });

  it("reads the same A4 size from every fixture's Contents document", () => {
    // The brief expected Sample98.pub and Simple.pub to be Letter; their own DOCUMENT chunk and
    // DOCUMENT_SIZE block both store 7560000 × 10692000 EMU (the 95/97 dialect at Contents+0x5e0,
    // type marker 0x0015), so all three files are A4.
    for (const name of ["Sample98.pub", "Simple.pub", "Sample_2010.pub"]) {
      const contents = openCompoundFile(readFixture(name)).readStream("Contents");
      expect(decodePubPageGeometry(contents!)).toEqual({
        widthPt: A4_WIDTH_PT,
        heightPt: A4_HEIGHT_PT,
      });
    }
  });

  it("returns undefined for a stream that is not a Contents document", () => {
    expect(decodePubPageGeometry(new Uint8Array(0))).toBeUndefined();
    expect(decodePubPageGeometry(new Uint8Array(4096))).toBeUndefined();
  });
});

describe("importPubToDocument page size", () => {
  it("imports Sample_2010.pub at A4, the size its bytes store", () => {
    const { document, warnings } = importPubToDocument(readFixture("Sample_2010.pub"));
    // This is the assertion that fails while the importer hardcodes 612 × 792: the file's own
    // DOCUMENT_SIZE block says 595.28 × 841.89 pt, not US Letter.
    expect(document.pageSetup.widthPt).toBe(A4_WIDTH_PT);
    expect(document.pageSetup.heightPt).toBe(A4_HEIGHT_PT);
    expect(document.pageSetup.widthPt).not.toBe(612);
    expect(document.pageSetup.heightPt).not.toBe(792);
    expect(codes(warnings)).not.toContain("page-geometry-approximated");
  });

  it.each(["Sample98.pub", "Simple.pub"])("sizes %s from its own document chunk", (name) => {
    const { document, warnings } = importPubToDocument(readFixture(name));
    expect(document.pageSetup.widthPt).toBe(A4_WIDTH_PT);
    expect(document.pageSetup.heightPt).toBe(A4_HEIGHT_PT);
    expect(codes(warnings)).not.toContain("page-geometry-approximated");
  });

  it("decodes Letter from a synthetic 2002+ document and reports no approximation", () => {
    const bytes = buildContainer([
      { name: "Contents", payload: contentsStream(LETTER_WIDTH_EMU, LETTER_HEIGHT_EMU) },
      { name: "Quill/QuillSub/CONTENTS", payload: chunkTextStream("Letter page text") },
    ]);
    const { document, warnings } = importPubToDocument(bytes);
    // 7772400 / 12700 = 612 pt; 10058400 / 12700 = 792 pt.
    expect(document.pageSetup.widthPt).toBe(612);
    expect(document.pageSetup.heightPt).toBe(792);
    expect(codes(warnings)).not.toContain("page-geometry-approximated");
    // The synthetic Content stream declares a page size but no shape rectangles, so the frame
    // geometry warning is the honest report for this fallback path.
    expect(codes(warnings)).toContain("frame-geometry-approximated");
    expect(
      Object.values(document.stories).some((story) =>
        story.paragraphs.some((paragraph) =>
          paragraph.runs.some((run) => run.text.includes("Letter page text")),
        ),
      ),
    ).toBe(true);
  });

  it("falls back to US Letter with page-geometry-approximated when geometry is zeroed", () => {
    const bytes = buildContainer([
      // A Contents header with no DOCUMENT_SIZE pair: the size is unreadable.
      { name: "Contents", payload: contentsStream(0, 0) },
      { name: "Quill/QuillSub/CONTENTS", payload: chunkTextStream("Fallback text") },
    ]);
    const { document, warnings } = importPubToDocument(bytes);
    expect(document.pageSetup.widthPt).toBe(612);
    expect(document.pageSetup.heightPt).toBe(792);
    expect(codes(warnings)).toContain("page-geometry-approximated");
  });

  it("is deterministic: two conversions of the same bytes are identical", () => {
    const bytes = readFixture("Sample_2010.pub");
    const first = importPubToDocument(bytes, { title: "Sample_2010" });
    const second = importPubToDocument(bytes, { title: "Sample_2010" });
    expect(JSON.stringify(second.document)).toBe(JSON.stringify(first.document));
    expect(second.warnings).toEqual(first.warnings);
  });
});
