import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  BUNDLED_FAMILIES,
  BUNDLED_FONTS,
  FontRegistry,
  classifyFontFamily,
  describeFontBinary,
  loadFontRegistry,
  registerEmbeddedFonts,
  type FontBinaryLoader,
  type FontFaceRef,
} from "@opub/templates";

const here = path.dirname(fileURLToPath(import.meta.url));
const fontsDir = path.resolve(here, "..", "fonts");
const goldenPath = path.resolve(here, "fixtures", "advance-widths.json");

const readFont: FontBinaryLoader = async (file) =>
  new Uint8Array(await readFile(path.join(fontsDir, file)));

/** Fixed corpus: widths must not depend on registration order, call order, or process. */
const CORPUS = [
  "",
  "i",
  "W",
  "mm",
  "The quick brown fox jumps over the lazy dog",
  "Open Publisher v1 — 1 in = 72 pt",
  "{{FirstName}} {{Address}}",
];

describe("bundled fonts", () => {
  let registry: FontRegistry;

  beforeAll(async () => {
    registry = await loadFontRegistry(BUNDLED_FONTS, readFont);
  });

  it("registers every declared face and reports real font metadata", () => {
    expect(registry.size).toBe(BUNDLED_FONTS.length);
    expect(BUNDLED_FONTS.length).toBe(28);

    for (const face of BUNDLED_FONTS) {
      expect(registry.has(face)).toBe(true);
    }

    const faces = registry.listFaces();
    expect(new Set(faces.map((face) => face.family))).toEqual(new Set(BUNDLED_FAMILIES));
    for (const face of faces) {
      expect(face.postscriptName.length).toBeGreaterThan(0);
      expect(face.unitsPerEm).toBeGreaterThan(0);
    }
  });

  // Parses all 16 bundled TTFs a second time and measures every face against the corpus: ~1 s on an
  // idle box, 5.2 s observed under 22 parallel vitest workers on the shared CI host. The explicit
  // timeout is headroom for the parser, not a relaxed assertion — the comparisons are exact.
  it("returns stable advance widths across independent registry instances", async () => {
    const second = await loadFontRegistry(BUNDLED_FONTS, readFont);
    for (const face of BUNDLED_FONTS) {
      for (const text of CORPUS) {
        const a = registry.measure(face, text, 12);
        const b = second.measure(face, text, 12);
        expect(b.advanceWidth).toBe(a.advanceWidth);
        expect(b.advanceWidthPt).toBe(a.advanceWidthPt);
        expect(b.glyphCount).toBe(a.glyphCount);
      }
    }
  }, 60_000);

  it("matches the recorded golden advance widths exactly", async () => {
    const expected = JSON.parse(await readFile(goldenPath, "utf8")) as GoldenFile;

    const actual: GoldenFile = {
      note: expected.note,
      fontSizePt: expected.fontSizePt,
      corpus: CORPUS,
      faces: {},
    };
    for (const face of BUNDLED_FONTS) {
      actual.faces[goldenKey(face)] = CORPUS.map((text) => {
        const measurement = registry.measure(face, text, expected.fontSizePt);
        return { advanceWidth: measurement.advanceWidth, glyphCount: measurement.glyphCount };
      });
    }

    if (process.env.UPDATE_GOLDEN === "1") {
      await writeFile(goldenPath, `${JSON.stringify(actual, null, 2)}\n`);
      return;
    }

    expect(actual.faces).toEqual(expected.faces);
  });

  it("scales linearly with font size", () => {
    const face: FontFaceRef = { family: "Inter", weight: 400, style: "normal" };
    const text = "Measurement at 12 pt";
    const base = registry.advanceWidthPt(face, text, 1);
    for (const size of [12, 72, 100]) {
      expect(registry.advanceWidthPt(face, text, size)).toBeCloseTo(base * size, 4);
    }
  });

  it("rejects a binary that is not the face it claims to be", async () => {
    const interRegular = await readFont("Inter-Regular.ttf");
    const bad = new FontRegistry();
    expect(() =>
      bad.register(
        { family: "Inter", weight: 700, style: "normal", file: "Inter-Regular.ttf" },
        interRegular,
      ),
    ).toThrow(/weight class 400, expected 700/);

    const loraItalic = await readFont("Lora-Italic.ttf");
    expect(() =>
      bad.register(
        { family: "Lora", weight: 400, style: "normal", file: "Lora-Italic.ttf" },
        loraItalic,
      ),
    ).toThrow(/italic but was registered as normal/);

    expect(() =>
      bad.register(
        { family: "Merriweather", weight: 400, style: "normal", file: "Inter-Regular.ttf" },
        interRegular,
      ),
    ).toThrow(/declares family "Inter"/);
  });

  it("resolves missing combinations deterministically instead of guessing", async () => {
    const tiny = new FontRegistry();
    tiny.register(
      { family: "Lora", weight: 400, style: "normal", file: "Lora-Regular.ttf" },
      await readFont("Lora-Regular.ttf"),
    );

    expect(tiny.resolveFace({ family: "Lora", weight: 700, style: "italic" })).toEqual({
      info: expect.objectContaining({ file: "Lora-Regular.ttf" }),
      exact: false,
    });
    expect(() => tiny.resolveFace({ family: "Inter", weight: 400, style: "normal" })).toThrow(
      /No font face for Inter 400 normal/,
    );
  });

  it("measures empty text as zero and wide glyphs wider than narrow ones", () => {
    const face: FontFaceRef = { family: "Merriweather", weight: 400, style: "normal" };
    expect(registry.advanceWidthPt(face, "", 12)).toBe(0);
    expect(registry.advanceWidthPt(face, "mmmm", 12)).toBeGreaterThan(
      registry.advanceWidthPt(face, "iiii", 12),
    );
    expect(() => registry.measure(face, "x", 0)).toThrow(/fontSizePt must be > 0/);
  });
});

/** Name → family expectations straight from the documented fallback table. */
const FALLBACK_CASES: readonly { family: string; expected: string }[] = [
  { family: "serif", expected: "Merriweather" },
  { family: "Times New Roman", expected: "Merriweather" },
  { family: "Georgia", expected: "Merriweather" },
  { family: "Garamond", expected: "Merriweather" },
  { family: "Cambria", expected: "Merriweather" },
  { family: "Liberation Serif", expected: "Merriweather" },
  { family: "Palatino Linotype", expected: "Merriweather" },
  { family: "Book Antiqua", expected: "Merriweather" },
  { family: "Condensed Gothic", expected: "Oswald" },
  { family: "Editorial Serif", expected: "Playfair Display" },
  { family: "Handwritten Script", expected: "Caveat" },
  { family: "Geometric Sans", expected: "Montserrat" },
  { family: "monospace", expected: "JetBrains Mono" },
  { family: "Courier New", expected: "JetBrains Mono" },
  { family: "Consolas", expected: "JetBrains Mono" },
  { family: "Menlo", expected: "JetBrains Mono" },
  { family: "sans-serif", expected: "Inter" },
  { family: "Helvetica Neue", expected: "Inter" },
  { family: "Comic Sans MS", expected: "Inter" },
  { family: "Arial", expected: "Inter" },
];

describe("unknown font fallback", () => {
  let registry: FontRegistry;

  beforeAll(async () => {
    registry = await loadFontRegistry(BUNDLED_FONTS, readFont);
  });

  it("classifies every documented name pattern", () => {
    for (const { family, expected } of FALLBACK_CASES) {
      expect(classifyFontFamily(family), family).toBe(expected);
    }
  });

  it("resolves unknown families instead of throwing, with substitutedFamily and exact:false", () => {
    for (const { family, expected } of FALLBACK_CASES) {
      const resolution = registry.resolveFace({ family, weight: 400, style: "normal" });
      expect(resolution.exact, family).toBe(false);
      expect(resolution.substitutedFamily, family).toBe(expected);
      expect(resolution.info.family, family).toBe(expected);
      expect(resolution.info.file, family).toMatch(/\.ttf$/);
    }
  });

  it("keeps exact matches unchanged", () => {
    const resolution = registry.resolveFace({ family: "Lora", weight: 700, style: "italic" });
    expect(resolution.exact).toBe(true);
    expect(resolution.substitutedFamily).toBeUndefined();
    expect(resolution.info.file).toBe("Lora-BoldItalic.ttf");
  });

  it("is stable across independent registry instances and call order", async () => {
    const second = await loadFontRegistry(BUNDLED_FONTS, readFont);
    const resolveAll = (target: FontRegistry, cases: typeof FALLBACK_CASES) =>
      cases.map(({ family }) =>
        JSON.stringify(target.resolveFace({ family, weight: 700, style: "italic" })),
      );

    const forward = resolveAll(registry, FALLBACK_CASES);
    const reverse = resolveAll(second, [...FALLBACK_CASES].reverse()).reverse();
    expect(reverse).toEqual(forward);
  });

  it("still throws when the fallback family is not registered either", () => {
    const tiny = new FontRegistry();
    expect(() => tiny.resolveFace({ family: "Georgia", weight: 400, style: "normal" })).toThrow(
      /No font face for Georgia 400 normal/,
    );
  });
});

describe("describeFontBinary", () => {
  it("returns the face the binary declares, without borrowing a file name", async () => {
    expect(describeFontBinary(await readFont("Inter-Bold.ttf"))).toEqual({
      family: "Inter",
      weight: 700,
      style: "normal",
    });
    expect(describeFontBinary(await readFont("Lora-Italic.ttf"))).toEqual({
      family: "Lora",
      weight: 400,
      style: "italic",
    });
  });

  it("throws for bytes that are not a single face, so the importer can wrap the failure", () => {
    // fontkit rejects an unparseable header itself ("Unknown font format"); the shape of the throw
    // is the contract `readFontAsset` relies on — it catches and replaces the message with one fit
    // to show a user, so the exact text is deliberately not asserted here.
    expect(() => describeFontBinary(new Uint8Array([1, 2, 3, 4]))).toThrow();
    // A truncated real face parses far enough to fail later, which must also throw rather than
    // return a half-derived face.
    expect(() => describeFontBinary(new Uint8Array(64))).toThrow();
  });
});

describe("embedded fonts", () => {
  it("registers bytes under the family/weight/style of their own tables", async () => {
    const registry = new FontRegistry();
    const warnings = registerEmbeddedFonts(registry, [
      { assetId: "asset-inter", mimeType: "font/ttf", data: await readFont("Inter-Regular.ttf") },
    ]);

    expect(warnings).toEqual([]);
    const resolution = registry.resolveFace({ family: "Inter", weight: 400, style: "normal" });
    expect(resolution.exact).toBe(true);
    expect(resolution.substitutedFamily).toBeUndefined();
    expect(resolution.info.file).toBe("asset-inter");
    expect(resolution.info.postscriptName).toContain("Inter");
  });

  it("measures with the embedded binary's own advance widths", async () => {
    const bytes = await readFont("Inter-Bold.ttf");
    const embedded = new FontRegistry();
    registerEmbeddedFonts(embedded, [{ assetId: "bold", mimeType: "font/ttf", data: bytes }]);

    const bundled = await loadFontRegistry(BUNDLED_FONTS, readFont);
    const face: FontFaceRef = { family: "Inter", weight: 700, style: "normal" };
    for (const text of CORPUS) {
      expect(embedded.measure(face, text, 12)).toEqual(bundled.measure(face, text, 12));
    }
  });

  it("lets an embedded face replace the bundled face of the same family", async () => {
    const registry = await loadFontRegistry(BUNDLED_FONTS, readFont);
    registerEmbeddedFonts(registry, [
      { assetId: "own-inter", mimeType: "font/ttf", data: await readFont("Inter-Regular.ttf") },
    ]);

    const face = registry
      .listFaces()
      .find(
        (entry) => entry.family === "Inter" && entry.weight === 400 && entry.style === "normal",
      );
    expect(face?.file).toBe("own-inter");
    expect(registry.size).toBe(BUNDLED_FONTS.length);
  });

  it("reports corrupt bytes as font-invalid instead of throwing", () => {
    const registry = new FontRegistry();
    const warnings = registerEmbeddedFonts(registry, [
      { assetId: "broken", mimeType: "font/ttf", data: new Uint8Array([1, 2, 3, 4]) },
    ]);

    expect(warnings).toEqual([
      { code: "font-invalid", assetId: "broken", message: expect.any(String) },
    ]);
    expect(registry.size).toBe(0);
  });

  // #55: the embedded mapping sends OS/2 classes 1–599 to weight 400 and 600–1000 to 700, so its
  // own worst-case distance is 399 (class 1). A 200 pt tolerance rejected real thin (100) and heavy
  // (1000) faces: `faceFromBinary` derived the right weight, then `assertBinaryMatches` refused it.
  it("keeps an embedded face whose weight class sits at either end of the 1–1000 scale", async () => {
    const regular = await readFont("Inter-Regular.ttf");

    const thin = patchSfntTable(regular, "OS/2", 4, [0x00, 0x64]); // usWeightClass = 100
    const thinRegistry = new FontRegistry();
    expect(
      registerEmbeddedFonts(thinRegistry, [{ assetId: "thin", mimeType: "font/ttf", data: thin }]),
    ).toEqual([]);
    expect(thinRegistry.has({ family: "Inter", weight: 400, style: "normal" })).toBe(true);

    const heavy = patchSfntTable(regular, "OS/2", 4, [0x03, 0xe8]); // usWeightClass = 1000
    const heavyRegistry = new FontRegistry();
    expect(
      registerEmbeddedFonts(heavyRegistry, [
        { assetId: "heavy", mimeType: "font/ttf", data: heavy },
      ]),
    ).toEqual([]);
    expect(heavyRegistry.has({ family: "Inter", weight: 700, style: "normal" })).toBe(true);
  });

  // #55: `faceFromBinary` treats a non-zero italicAngle as italic, `assertBinaryMatches` used `??`
  // and therefore only consulted the angle when `fsSelection.italic` was absent. An oblique face
  // with a clear flag was derived as italic and then rejected as upright by its own registration.
  it("treats a sharp italic angle as italic even when OS/2 fsSelection.italic is clear", async () => {
    const oblique = patchSfntTable(
      await readFont("Inter-Regular.ttf"),
      "post",
      4,
      [0x00, 0x00, 0x40, 0x00], // italicAngle = 0.25°, fsSelection.italic left clear
    );

    const registry = new FontRegistry();
    expect(
      registerEmbeddedFonts(registry, [
        { assetId: "oblique", mimeType: "font/ttf", data: oblique },
      ]),
    ).toEqual([]);
    expect(registry.has({ family: "Inter", weight: 400, style: "italic" })).toBe(true);
  });

  it("ignores assets that are not font/ttf or font/otf", () => {
    const registry = new FontRegistry();
    const warnings = registerEmbeddedFonts(registry, [
      { assetId: "logo", mimeType: "image/png", data: new Uint8Array([1, 2, 3]) },
    ]);

    expect(warnings).toEqual([]);
    expect(registry.size).toBe(0);
  });
});

interface GoldenFile {
  note: string;
  fontSizePt: number;
  corpus: string[];
  faces: Record<string, { advanceWidth: number; glyphCount: number }[]>;
}

function goldenKey(face: FontFaceRef): string {
  return `${face.family}|${face.weight}|${face.style}`;
}

/**
 * Returns a copy of an SFNT binary with `bytes` written at `offset` inside the `tag` table.
 *
 * Test-only: real faces with a 100/1000 weight class or a `post.italicAngle` without
 * `fsSelection.italic` are rare in the bundled catalog, and the tables are addressed the same way
 * on every platform — read the table directory, then patch the table's own bytes. `fontkit` does
 * not verify checksums, so a patched copy parses.
 */
function patchSfntTable(
  data: Uint8Array | ArrayBuffer,
  tag: string,
  offset: number,
  bytes: readonly number[],
): Uint8Array {
  const copy = new Uint8Array(data instanceof Uint8Array ? data : data.slice(0));
  const view = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
  const decoder = new TextDecoder("latin1");
  const numTables = view.getUint16(4);
  for (let index = 0; index < numTables; index += 1) {
    const record = 12 + index * 16;
    if (decoder.decode(copy.subarray(record, record + 4)) !== tag) continue;
    const tableOffset = view.getUint32(record + 8);
    bytes.forEach((byte, position) => {
      copy[tableOffset + offset + position] = byte;
    });
    return copy;
  }
  throw new Error(`SFNT table ${tag} not found`);
}
