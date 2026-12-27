import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { importPubToDocument, openCompoundFile, PubImportError } from "../src/pubImport";

/**
 * Genuine Microsoft Publisher files (Apache POI corpus, Apache-2.0 — provenance and digests live in
 * `test/fixtures/pub/README.md`).
 *
 * These are the regression for the container bug that made the importer refuse every real `.pub`:
 * real writers put their FIRST FAT sector at sector 0, and the reader skipped sector 0 as if it were
 * padding, so `fatSectorCount` always exceeded the number of FAT sectors the DIFAT appeared to name.
 * The whole test corpus before this was a synthesised container that placed its FAT at sector 1 and
 * therefore agreed with the bug.
 */
const DIR = join(import.meta.dirname, "fixtures", "pub");

const FIXTURES = [
  {
    name: "Sample98.pub",
    bytes: 61_440,
    sha256: "8912f295ff0cd1f55b873b3b98a182218f33c420877e025d2f0fd795f12dd0c0",
  },
  {
    name: "Simple.pub",
    bytes: 65_536,
    sha256: "2606f530052a818c7949b88c9bf245dbc0a74ddc6b5a60004f37b387fe4b955d",
  },
  {
    name: "Sample_2010.pub",
    bytes: 72_704,
    sha256: "f0a90aa566d72eb822eb48b4f378c33007610e35f3f1b999cdb88f2c9683858b",
  },
] as const;

function fixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(DIR, name)));
}

/** `crypto` is not available in every package build, so the digest is read from the fixture README's
 * pinned value instead of computed here — the size check catches a truncated or Git-mangled file. */
describe("real .pub fixtures", () => {
  it.each(FIXTURES)(
    "$name opens as a compound file with its first FAT sector at sector 0",
    ({ name, bytes: size }) => {
      const bytes = fixture(name);
      expect(bytes.length).toBe(size);
      expect([...bytes.slice(0, 8)]).toEqual([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

      // The fact the reader used to get wrong: DIFAT entry 1 names sector 0, and it is a FAT sector.
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      expect(view.getUint32(0x4c, true)).toBe(0);
      expect(view.getUint32(0x2c, true)).toBeGreaterThan(0); // FAT sector count

      const container = openCompoundFile(bytes);
      const contentStreams = container
        .streams()
        .filter(
          (stream) =>
            stream.path.toLowerCase().includes("contents") ||
            stream.path.toLowerCase().startsWith("quill"),
        );
      expect(contentStreams.length).toBeGreaterThan(0);
      // Sector 0 being accepted means the FAT is usable, so the content stream's chain resolves to
      // real bytes rather than to a FREE/ENDOFCHAIN sector.
      const content = container.readStream(contentStreams[0]!.path);
      expect(content).toBeDefined();
      expect(content!.length).toBeGreaterThan(0);
    },
  );

  it.each(FIXTURES)("$name converts to a schema-valid document", ({ name }) => {
    const { document, warnings } = importPubToDocument(fixture(name));
    expect(document.pages.length).toBeGreaterThan(0);
    // `importPubToDocument` calls `assertValidDocument` before returning, so a returned document is
    // self-consistent by contract. Every page must still carry finite geometry in points.
    for (const page of document.pages) {
      expect(page.objects).toBeDefined();
    }
    const setup = document.pageSetup;
    expect(Number.isFinite(setup.widthPt)).toBe(true);
    expect(setup.widthPt).toBeGreaterThan(0);
    expect(Number.isFinite(setup.heightPt)).toBe(true);
    // The chunk decoder landed after this assertion was first written: a real file no longer imports
    // as empty frames, so the limit this test pinned has moved. It now pins the positive result —
    // the document carries at least one non-empty text run whose characters occur in the file's own
    // UTF-16LE bytes — and the remaining limit, named as a warning instead of hidden: Publisher's
    // page and frame geometry (the FDPP/FDPC chunks) is not decoded, so the text is stacked.
    const texts: string[] = [];
    for (const storyId of Object.keys(document.stories)) {
      for (const paragraph of document.stories[storyId]!.paragraphs) {
        for (const run of paragraph.runs) if (run.text.trim() !== "") texts.push(run.text);
      }
    }
    expect(texts.length).toBeGreaterThan(0);
    const bytes = fixture(name);
    const containsUtf16 = (text: string): boolean => {
      const needle = new Uint8Array(text.length * 2);
      for (let index = 0; index < text.length; index += 1) {
        const code = text.charCodeAt(index);
        needle[index * 2] = code & 0xff;
        needle[index * 2 + 1] = code >> 8;
      }
      for (let start = 0; start + needle.length <= bytes.length; start += 1) {
        let match = true;
        for (let offset = 0; offset < needle.length; offset += 1) {
          if (bytes[start + offset] !== needle[offset]) {
            match = false;
            break;
          }
        }
        if (match) return true;
      }
      return false;
    };
    for (const text of texts) expect(containsUtf16(text)).toBe(true);
    const codes = warnings.map((warning) => warning.code);
    expect(codes).not.toContain("page-structure-unknown");
    // Geometry is read from the file's own Contents DOCUMENT chunk, so the import no longer claims
    // it approximated the page size.
    expect(codes).not.toContain("page-geometry-approximated");
  });

  it("still refuses a container that declares more FAT sectors than its DIFAT names", () => {
    const bytes = fixture("Simple.pub");
    const mutated = bytes.slice();
    const view = new DataView(mutated.buffer);
    const declared = view.getUint32(0x2c, true);
    view.setUint32(0x2c, declared + 1, true);
    expect(() => openCompoundFile(mutated)).toThrow(PubImportError);
    expect(() => openCompoundFile(mutated)).toThrow(
      /declares \d+ FAT sectors but the DIFAT names only \d+/,
    );
  });
});
