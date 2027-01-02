/**
 * Genuine Publisher files (#496): the `CHNKINK ` chunk stream decodes to real words.
 *
 * The three fixtures in `fixtures/pub` are real `.pub` files written by Publisher (they come from
 * the Apache POI HPBF test set), not synthesized containers: their text lives in a `TEXT` chunk of
 * the `Quill/QuillSub/CONTENTS` stream, as plain UTF-16LE after a 24-byte-per-entry chunk directory.
 * These tests hold the decoder to the things that matter for a real import:
 *
 * - the characters in the converted document are the characters in the file (each run is searched
 *   for in the file's own UTF-16LE bytes, so filler or invented text cannot pass);
 * - the conversion is a pure function of the bytes (two runs are byte-identical);
 * - the geometry is finite and inside the page;
 * - a stream with the magic but an unreadable directory still falls back to a warning, not a throw.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { assertValidDocument, importPubToDocument, type PubImportWarningCode } from "@opub/core";

const FIXTURES = join(import.meta.dirname, "fixtures", "pub");

const REAL_FILES = ["Sample98.pub", "Simple.pub", "Sample_2010.pub"] as const;

function readFixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(FIXTURES, name)));
}

/** Every non-empty run text of a converted document, in document order. */
function runTexts(document: ReturnType<typeof importPubToDocument>["document"]): string[] {
  return Object.keys(document.stories)
    .sort()
    .flatMap((storyId) =>
      (document.stories[storyId]?.paragraphs ?? []).flatMap((paragraph) =>
        paragraph.runs.map((run) => run.text).filter((text) => text.length > 0),
      ),
    );
}

/** UTF-16LE encoding of `text` (code unit by code unit, no BOM). */
function utf16le(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length * 2);
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    bytes[index * 2] = code & 0xff;
    bytes[index * 2 + 1] = code >> 8;
  }
  return bytes;
}

/** True when `needle` occurs in `haystack` as a contiguous byte sequence. */
function containsBytes(haystack: Uint8Array, needle: Uint8Array): boolean {
  if (needle.length === 0 || needle.length > haystack.length) return false;
  const last = haystack.length - needle.length;
  for (let start = 0; start <= last; start += 1) {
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

function codes(warnings: readonly { code: PubImportWarningCode }[]): PubImportWarningCode[] {
  return warnings.map((warning) => warning.code);
}

/** Every text run in the converted document, in sorted story/paragraph order. */
function allRuns(document: ReturnType<typeof importPubToDocument>["document"]) {
  return Object.keys(document.stories)
    .sort()
    .flatMap((storyId) =>
      (document.stories[storyId]?.paragraphs ?? []).flatMap((paragraph) => paragraph.runs),
    );
}

/**
 * A version-3 compound file holding one root-level stream.
 *
 * Used only for the corrupt-input case below: a genuine fixture's container cannot be corrupted in
 * place without a directory reader, and the point of the test is the decoder's fallback, not the
 * container reader's (which `pub-hardening.test.ts` covers).
 */
function buildSingleStreamContainer(name: string, payload: Uint8Array): Uint8Array {
  const SECTOR = 512;
  const FREE = 0xffffffff;
  const ENDOFCHAIN = 0xfffffffe;
  const FATSECT = 0xfffffffd;
  const NOSTREAM = 0xffffffff;
  const padded = new Uint8Array(Math.max(SECTOR, Math.ceil(payload.length / SECTOR) * SECTOR));
  padded.set(payload);
  const dataSectors = padded.length / SECTOR;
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
    view.setUint32(offset + 0x48, NOSTREAM, true);
    view.setUint32(offset + 0x4c, child, true);
    view.setUint32(offset + 0x74, start, true);
    view.setUint32(offset + 0x78, size, true);
    view.setUint32(offset + 0x7c, 0, true);
  };
  writeEntry(sectorOffset(0), "Root Entry", 5, 1, ENDOFCHAIN, 0);
  writeEntry(sectorOffset(0) + 128, name, 2, NOSTREAM, dataStart, padded.length);

  bytes.set(padded, sectorOffset(dataStart));
  return bytes;
}

describe.each(REAL_FILES)("importPubToDocument on the real file %s", (name) => {
  const bytes = readFixture(name);
  const result = importPubToDocument(bytes, { title: name });
  const texts = runTexts(result.document);

  it("carries real words: every run occurs in the file's own UTF-16LE bytes", () => {
    expect(() => assertValidDocument(result.document)).not.toThrow();
    expect(texts.length).toBeGreaterThan(0);
    for (const text of texts) {
      expect(text.length).toBeGreaterThan(0);
      expect(containsBytes(bytes, utf16le(text))).toBe(true);
    }
  });

  it("places at least one text frame per page inside the page setup, with finite geometry", () => {
    expect(result.document.pages.length).toBeGreaterThan(0);
    const { widthPt, heightPt } = result.document.pageSetup;
    expect(widthPt).toBeGreaterThan(0);
    expect(heightPt).toBeGreaterThan(0);
    for (const page of result.document.pages) {
      expect(page.objects.some((object) => object.type === "text")).toBe(true);
      for (const object of page.objects) {
        for (const value of [object.x, object.y, object.width, object.height]) {
          expect(Number.isFinite(value)).toBe(true);
        }
        expect(object.x).toBeGreaterThanOrEqual(0);
        expect(object.y).toBeGreaterThanOrEqual(0);
        expect(object.x + object.width).toBeLessThanOrEqual(widthPt);
        expect(object.y + object.height).toBeLessThanOrEqual(heightPt);
      }
    }
  });

  it("does not claim the page structure is unknown, and names what it could not carry", () => {
    expect(codes(result.warnings)).not.toContain("page-structure-unknown");
    expect(codes(result.warnings)).not.toContain("page-geometry-approximated");
    expect(codes(result.warnings)).toContain("chunk-payload-unsupported");
    // The chapters' names are in the warning, so a reader can see what was dropped.
    const unsupported = result.warnings.find(
      (warning) => warning.code === "chunk-payload-unsupported",
    );
    expect(unsupported?.message).toContain("STSH");
    expect(unsupported?.message).toContain("FDPP");
  });

  it("is a pure function of the bytes: two conversions are identical", () => {
    const again = importPubToDocument(bytes, { title: name });
    expect(JSON.stringify(again.document)).toBe(JSON.stringify(result.document));
    expect(again.warnings).toEqual(result.warnings);
  });
});

describe("real file text content", () => {
  it("recovers the paragraphs of the sample document verbatim", () => {
    const result = importPubToDocument(readFixture("Sample98.pub"), { title: "Sample98" });
    const texts = runTexts(result.document);
    expect(texts).toContain("This is some text on the first page");
    expect(texts).toContain("This is in bold and italic");
    expect(texts).toContain("This is the second page");
    expect(texts).toContain("Within doc to page 1");
  });

  it("recovers the letter/digit table of the smaller sample", () => {
    const result = importPubToDocument(readFixture("Simple.pub"), { title: "Simple" });
    const texts = runTexts(result.document);
    expect(texts).toContain("0123456789");
    expect(texts).toContain("0123456789abcdef");
  });
});

describe("per-run character formatting from FDPC/STSH/FONT (#688)", () => {
  it.each(["Sample98.pub", "Sample_2010.pub"] as const)(
    "%s decodes bold+italic 20 pt Arial runs and inherits 10 pt Times New Roman",
    (name) => {
      const result = importPubToDocument(readFixture(name), { title: name });
      expect(() => assertValidDocument(result.document)).not.toThrow();
      const runs = allRuns(result.document);

      const boldRun = runs.find((run) => run.text === "This is in bold and italic");
      expect(boldRun).toBeDefined();
      expect(boldRun?.fontWeight).toBe(700);
      expect(boldRun?.italic).toBe(true);
      expect(boldRun?.fontSizePt).toBe(20);
      expect(boldRun?.fontFamily).toBe("Arial");

      const ariaRun = runs.find((run) => run.text === "It’s Arial, 20 point font");
      expect(ariaRun?.fontWeight).toBe(700);
      expect(ariaRun?.italic).toBe(true);
      expect(ariaRun?.fontSizePt).toBe(20);
      expect(ariaRun?.fontFamily).toBe("Arial");

      const plainRun = runs.find((run) => run.text === "This is some text on the first page");
      expect(plainRun).toBeDefined();
      expect(plainRun?.fontWeight).toBeUndefined();
      expect(plainRun?.italic).toBeUndefined();
      expect(plainRun?.underline).toBeUndefined();
      expect(plainRun?.fontSizePt).toBe(10);
      expect(plainRun?.fontFamily).toBe("Times New Roman");
    },
  );

  it.each(["Sample98.pub", "Sample_2010.pub"] as const)(
    "%s decodes the underlined hyperlink run",
    (name) => {
      const result = importPubToDocument(readFixture(name), { title: name });
      const linkRun = allRuns(result.document).find((run) =>
        run.text.includes("This is a link to Apache POI"),
      );
      expect(linkRun).toBeDefined();
      expect(linkRun?.underline).toBe(true);
    },
  );

  it("keeps Simple.pub runs plain 10 pt Times New Roman", () => {
    const result = importPubToDocument(readFixture("Simple.pub"), { title: "Simple" });
    const runs = allRuns(result.document).filter((run) => run.text.length > 0);
    expect(runs.length).toBeGreaterThan(0);
    expect(runs.some((run) => run.text === "0123456789")).toBe(true);
    for (const run of runs) {
      expect(run.fontWeight).toBeUndefined();
      expect(run.italic).toBeUndefined();
      expect(run.underline).toBeUndefined();
      expect(run.fontSizePt).toBe(10);
      expect(run.fontFamily).toBe("Times New Roman");
    }
  });
});

describe("text colour from the Contents palette and Quill PL chunk (#691)", () => {
  it.each(["Sample98.pub", "Sample_2010.pub"] as const)(
    "%s resolves the hyperlink runs to #0066ff",
    (name) => {
      const result = importPubToDocument(readFixture(name), { title: name });
      expect(() => assertValidDocument(result.document)).not.toThrow();
      const runs = allRuns(result.document);
      const links = runs.filter((run) => run.text.includes("This is a link to Apache POI"));
      expect(links.length).toBeGreaterThan(0);
      for (const link of links) {
        expect(link.color).toBe("#0066ff");
        expect(link.underline).toBe(true);
      }
      // The value is fixed by the fixtures' own bytes, not by a constant:
      // - Sample98.pub (95/97/2000): FDPC spans 4/6/9/11 carry `2e 22 05 00 e4 e0`, i.e. a `0x2e`
      //   reference 0xE0E40005 whose low byte 5 indexes the Contents palette record `0x11d`
      //   (marker 0x47 at chunk offset 3596); slot 5 at chunk+0xA0+5*4 is raw `0x1e`, the
      //   built-in blue.
      // - Sample_2010.pub (2002+): FDPC spans 19/20/22 carry
      //   `44 8a 0a 00 00 00 00 22 01 00 00 00` (0x44 container, child value 1 = PL entry 1);
      //   the Quill `PL  ` chunk holds entry[1] = 0x08000005, and the Contents palette chunk
      //   type 0x5c at offset 7094 stores 0xff6600 (BGR) in slot 5.
      // Both resolve through slot 5 to RGB (0,102,255) = #0066ff.
      const plain = runs.find((run) => run.text === "This is some text on the first page");
      expect(plain).toBeDefined();
      expect(plain?.color).toBeUndefined();
    },
  );

  it("leaves Simple.pub's default runs without a colour", () => {
    const result = importPubToDocument(readFixture("Simple.pub"), { title: "Simple" });
    const runs = allRuns(result.document).filter((run) => run.text.length > 0);
    expect(runs.length).toBeGreaterThan(0);
    // Simple.pub's FDPC carries no colour token and its STSH `0x44` child is 0, which resolves
    // through PL entry 0 (0x08000000) to the dummy palette slot 0: no explicit colour.
    for (const run of runs) expect(run.color).toBeUndefined();
  });

  it.each(["Sample98.pub", "Sample_2010.pub"] as const)(
    "%s colour decoding is deterministic and schema-valid",
    (name) => {
      const first = importPubToDocument(readFixture(name), { title: name });
      const second = importPubToDocument(readFixture(name), { title: name });
      expect(() => assertValidDocument(first.document)).not.toThrow();
      expect(JSON.stringify(second.document)).toBe(JSON.stringify(first.document));
    },
  );
});

describe("CHNKINK streams that cannot be decoded", () => {
  it("falls back to a warning instead of throwing when the chunk directory is zeroed", () => {
    const stream = new Uint8Array(4096);
    stream.set(new TextEncoder().encode("CHNKINK "));
    const bytes = buildSingleStreamContainer("Contents", stream);
    const result = importPubToDocument(bytes);
    // No exception, a schema-valid document, and the failure is named rather than silent.
    expect(() => assertValidDocument(result.document)).not.toThrow();
    expect(codes(result.warnings)).toContain("page-structure-unknown");
    expect(codes(result.warnings)).toContain("empty-page");
    expect(runTexts(result.document)).toEqual([]);
  });

  it("falls back when the stream declares an entry the directory cannot hold", () => {
    const stream = new Uint8Array(4096);
    const view = new DataView(stream.buffer);
    stream.set(new TextEncoder().encode("CHNKINK "));
    view.setUint16(0x0c, 1, true); // declares one entry, but the entry slot stays zeroed
    const result = importPubToDocument(buildSingleStreamContainer("Contents", stream));
    expect(codes(result.warnings)).toContain("page-structure-unknown");
  });
});
