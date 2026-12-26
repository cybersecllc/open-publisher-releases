import { create, type Font, type FontCollection } from "fontkit";

import { classifyFontFamily, type BundledFamily } from "./fonts.js";

/** Numeric font weights supported by the v1 document model. */
export type FontWeight = 400 | 700;

/** Font styles supported by the v1 document model. */
export type FontStyle = "normal" | "italic";

/** A reference to one concrete face of a family (family + weight + style). */
export interface FontFaceRef {
  readonly family: string;
  readonly weight: FontWeight;
  readonly style: FontStyle;
}

/** A face that is registered in a {@link FontRegistry}, together with the binary it came from. */
export interface FontFaceInfo extends FontFaceRef {
  readonly file: string;
  readonly postscriptName: string;
  readonly unitsPerEm: number;
}

/** Loader for font binaries. Node callers pass `fs.readFile`; browsers pass {@link createFetchFontLoader}. */
export type FontBinaryLoader = (
  file: string,
) => Uint8Array | ArrayBuffer | Promise<Uint8Array | ArrayBuffer>;

/** Deterministic measurement of a single string, as produced by the layout engine. */
export interface TextMeasurement {
  /** Advance width in font units (rounded to 6 decimals to keep floats stable across platforms). */
  readonly advanceWidth: number;
  /** Advance width in typographic points at the requested size. */
  readonly advanceWidthPt: number;
  /** Number of glyphs emitted for the string (not the same as UTF-16 length). */
  readonly glyphCount: number;
}

/** What {@link FontRegistry.resolveFace} found: the concrete face plus whether it was exactly requested. */
export interface FaceResolution {
  readonly info: FontFaceInfo;
  /** True when the requested family/weight/style was registered verbatim. */
  readonly exact: boolean;
  /**
   * The bundled family used instead of the requested one, set only when the requested family was
   * not registered at all and name classification substituted another family. A missing
   * weight/style inside a registered family leaves this undefined.
   */
  readonly substitutedFamily?: BundledFamily;
}

/** A font binary carried by a `.opub` asset, together with the id it was stored under. */
export interface EmbeddedFontAsset {
  readonly assetId: string;
  readonly mimeType: string;
  readonly data: Uint8Array | ArrayBuffer;
}

/** Why an embedded font asset could not be registered. Never fatal: layout falls back instead. */
export interface EmbeddedFontWarning {
  readonly code: "font-invalid";
  readonly assetId: string;
  /** Human-readable reason; every warning carries one so a caller never has to switch on code alone. */
  readonly message: string;
}

interface RegisteredFace {
  readonly info: FontFaceInfo;
  readonly font: Font;
}

interface RegisterOptions {
  /** Replace an already-registered face with the same key (embedded fonts win over bundled ones). */
  readonly replace?: boolean;
  /**
   * Accepted difference between the file's OS/2 weight class and the declared weight. Bundled
   * faces require an exact match; embedded faces are mapped from the 1–1000 scale onto the two
   * supported weights, so a wider tolerance is needed.
   */
  readonly weightTolerance?: number;
}

const WEIGHT_TOLERANCE = 0;
/**
 * Embedded faces map 1–1000 onto 400/700 (`faceFromBinary`: ≥ 600 is bold, everything else regular),
 * so the widest distance that mapping can produce is 399 — a class-1 face stored as 400. Anything
 * smaller rejects real faces the mapping just derived: 200 refused classes 100 and 1000 (distance
 * 300), which made a legitimate thin or black family register as `font-invalid`.
 */
const EMBEDDED_WEIGHT_TOLERANCE = 399;

function faceKey(ref: FontFaceRef): string {
  return `${ref.family}\u0000${ref.weight}\u0000${ref.style}`;
}

function normalizeFamily(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * Orders strings by UTF-16 code unit, never by host locale.
 *
 * `localeCompare` is locale-sensitive: the same registry would list (and therefore default to) a
 * different face on an OS with a different collation. Layout output must depend only on its inputs,
 * so every ordering comparison in the engine uses this.
 */
function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Rounds to 6 decimals so that float noise can never change a line-break decision. */
function stableRound(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

/**
 * Registry of loaded font faces.
 *
 * One registry instance is shared by the layout engine, the SVG canvas renderer and the PDF
 * exporter, so all three measure text from the exact same binaries. Registration validates that
 * the binary really is the face it claims to be — a swapped Inter-Bold.ttf would otherwise produce
 * silently wrong line breaks.
 */
export class FontRegistry {
  private readonly faces = new Map<string, RegisteredFace>();

  /** Number of registered faces. */
  get size(): number {
    return this.faces.size;
  }

  /** Registers a face and validates the binary against the declared family/weight/style. */
  register(
    ref: FontFaceRef & { file: string },
    data: Uint8Array | ArrayBuffer,
    options: RegisterOptions = {},
  ): FontFaceInfo {
    const key = faceKey(ref);
    if (this.faces.has(key) && options.replace !== true) {
      throw new Error(`Font face already registered: ${describe(ref)}`);
    }
    const parsed = create(toUint8Array(data));
    const font = isSingleFace(parsed) ? parsed : null;
    if (!font) {
      throw new Error(`fontkit could not parse a single font face from ${ref.file}`);
    }
    assertBinaryMatches(ref, font, options.weightTolerance ?? WEIGHT_TOLERANCE);

    const info: FontFaceInfo = {
      family: ref.family,
      weight: ref.weight,
      style: ref.style,
      file: ref.file,
      postscriptName: font.postscriptName ?? "",
      unitsPerEm: font.unitsPerEm,
    };
    this.faces.set(key, { info, font });
    return info;
  }

  has(ref: FontFaceRef): boolean {
    return this.faces.has(faceKey(ref));
  }

  /** All registered faces, sorted by family, weight, style for deterministic iteration. */
  listFaces(): readonly FontFaceInfo[] {
    return [...this.faces.values()]
      .map((entry) => entry.info)
      .sort(
        (a, b) =>
          compareCodeUnits(a.family, b.family) ||
          a.weight - b.weight ||
          compareCodeUnits(a.style, b.style),
      );
  }

  /**
   * A shallow copy of this registry, for one caller to extend without mutating this one.
   *
   * Parsed `Font` objects are immutable, so the copy shares them (no re-parsing, no extra memory
   * for tables); only the face map is copied. Registering an embedded face on the copy never
   * reaches this registry, which is what lets `layoutDocument` honour LAYOUT_CONTRACT §7.5 while
   * still letting a document's own fonts beat the bundled ones for its own pass.
   */
  fork(): FontRegistry {
    const child = new FontRegistry();
    for (const [key, face] of this.faces) child.faces.set(key, face);
    return child;
  }

  /**
   * Resolves a requested face to a registered face. Falls back deterministically when the exact
   * combination is missing: same family + same style at the other weight, then same family + normal
   * style at the requested weight, then the family's regular face.
   *
   * An unregistered family is classified against {@link FONT_FALLBACK_TABLE} (serif-like →
   * Merriweather, mono-like → JetBrains Mono, everything else → Inter) and the same weight/style
   * fallback is applied inside that family; the result reports `substitutedFamily` and
   * `exact: false`. Only a registry that lacks the fallback family too throws.
   */
  resolveFace(ref: FontFaceRef): FaceResolution {
    const exact = this.faces.get(faceKey(ref));
    if (exact) return { info: exact.info, exact: true };

    const sameFamily = this.resolveWithinFamily(ref.family, ref.weight, ref.style);
    if (sameFamily) return { info: sameFamily, exact: false };

    const substitutedFamily = classifyFontFamily(ref.family);
    if (substitutedFamily !== ref.family) {
      const substituted = this.resolveWithinFamily(substitutedFamily, ref.weight, ref.style);
      if (substituted) return { info: substituted, exact: false, substitutedFamily };
    }

    throw new Error(
      `No font face for ${describe(ref)}. Available: ${this.listFaces()
        .map((face) => `${face.family} ${face.weight} ${face.style}`)
        .join(", ")}`,
    );
  }

  /** The deterministic weight/style fallback inside one family; `undefined` when it has no faces. */
  private resolveWithinFamily(
    family: string,
    weight: FontWeight,
    style: FontStyle,
  ): FontFaceInfo | undefined {
    const otherWeight: FontWeight = weight === 400 ? 700 : 400;
    const candidates: FontFaceRef[] = [
      { family, weight, style },
      { family, weight: otherWeight, style },
      { family, weight, style: "normal" },
      { family, weight: 400, style: "normal" },
    ];
    for (const candidate of candidates) {
      const hit = this.faces.get(faceKey(candidate));
      if (hit) return hit.info;
    }
    return undefined;
  }

  /** The fontkit `Font` for an exact face. Prefer this in the layout engine. */
  getFont(ref: FontFaceRef): Font {
    const hit = this.faces.get(faceKey(ref));
    if (!hit) {
      const { info } = this.resolveFace(ref);
      return this.faces.get(faceKey(info))!.font;
    }
    return hit.font;
  }

  /** Measures a string with the exact face. Throws if the face is not registered. */
  measure(ref: FontFaceRef, text: string, fontSizePt: number): TextMeasurement {
    return this.measureWithFont(this.getFont(ref), text, fontSizePt);
  }

  /** Measures a string with an already-resolved fontkit `Font` (used by the layout engine). */
  measureWithFont(font: Font, text: string, fontSizePt: number): TextMeasurement {
    if (fontSizePt <= 0) {
      throw new Error(`fontSizePt must be > 0 (got ${fontSizePt})`);
    }
    const run = font.layout(text);
    const advanceWidth = stableRound(run.advanceWidth);
    return {
      advanceWidth,
      advanceWidthPt: stableRound((advanceWidth / font.unitsPerEm) * fontSizePt),
      glyphCount: run.glyphs.length,
    };
  }

  /** Convenience wrapper returning only the advance width in points. */
  advanceWidthPt(ref: FontFaceRef, text: string, fontSizePt: number): number {
    return this.measure(ref, text, fontSizePt).advanceWidthPt;
  }
}

/**
 * Registers font bytes carried by `.opub` assets.
 *
 * The family/weight/style are read from the font's own tables — a document cannot lie about what
 * an embedded binary is — and validated the same way bundled faces are (family name must match,
 * italics flag and weight class must agree). An embedded face replaces a bundled face with the same
 * family/weight/style, so a document that ships its own Inter really gets its own Inter.
 *
 * Never throws for bad input: an unparsable or misdeclared asset is reported as a `font-invalid`
 * warning (in asset order) and the caller falls back to the bundled catalog. Assets of non-font
 * mime types are ignored.
 */
export function registerEmbeddedFonts(
  registry: FontRegistry,
  assets: readonly EmbeddedFontAsset[],
): EmbeddedFontWarning[] {
  const warnings: EmbeddedFontWarning[] = [];

  for (const asset of assets) {
    if (asset.mimeType !== "font/ttf" && asset.mimeType !== "font/otf") continue;

    try {
      const ref = faceFromBinary(asset.assetId, asset.data);
      registry.register(ref, asset.data, {
        replace: true,
        weightTolerance: EMBEDDED_WEIGHT_TOLERANCE,
      });
    } catch {
      warnings.push({
        code: "font-invalid",
        assetId: asset.assetId,
        message: `embedded font asset "${asset.assetId}" could not be parsed; bundled faces are used instead`,
      });
    }
  }

  return warnings;
}

/**
 * The `font-invalid` warning for a font asset the document declares but whose bytes the caller does
 * not hold.
 *
 * One builder for both readers — `layoutDocument` and the editor's `documentFontRegistry` — so a
 * document that is already missing bytes reports the same code, `assetId` and wording in the
 * editor as it does in a print/export layout.
 */
export function missingEmbeddedFontWarning(assetId: string): EmbeddedFontWarning {
  return {
    code: "font-invalid",
    assetId,
    message: `document declares asset "${assetId}" as a font but no bytes were supplied`,
  };
}

/**
 * Whether a binary is italic, from either signal it can carry: the `OS/2.fsSelection.italic` bit and
 * a non-zero `post.italicAngle`.
 *
 * Both `faceFromBinary` (which derives the face) and `assertBinaryMatches` (which validates it) must
 * ask this one question. They used to disagree — `??` in the validator only consulted the angle when
 * the flag was absent, while `||` in the deriver honoured it always — so an oblique face with a clear
 * flag was derived as italic and then rejected as upright by its own registration.
 */
function isItalicFont(font: Font): boolean {
  return (font["OS/2"]?.fsSelection?.italic ?? false) || font.italicAngle !== 0;
}

/** Derives the face a binary actually provides, or throws when it is not a usable font. */
function faceFromBinary(
  file: string,
  data: Uint8Array | ArrayBuffer,
): FontFaceRef & { file: string } {
  return { ...describeFontBinary(data), file };
}

/**
 * The family/weight/style a font binary actually provides — read from its own tables, never from a
 * file name or a user-typed label.
 *
 * Exported because the editor's import flow (issue #477) must show and register the same face the
 * document will later resolve: deriving it twice, in two modules, is how the canvas and the PDF
 * exporter drift apart. Throws for bytes that are not a single parseable face.
 */
export function describeFontBinary(data: Uint8Array | ArrayBuffer): FontFaceRef {
  const parsed = create(toUint8Array(data));
  const font = isSingleFace(parsed) ? parsed : null;
  if (!font) {
    throw new Error("fontkit could not parse a single font face from these bytes");
  }

  const family = font.familyName?.trim();
  if (family === undefined || family.length === 0) {
    throw new Error("the font declares no family name");
  }

  const weightClass = font["OS/2"]?.usWeightClass;
  const weight: FontWeight = typeof weightClass === "number" && weightClass >= 600 ? 700 : 400;
  const italic = isItalicFont(font);

  return { family, weight, style: italic ? "italic" : "normal" };
}

/** Loads every face through the supplied binary loader, in declaration order. */
export async function loadFontRegistry(
  faces: readonly (FontFaceRef & { file: string })[],
  load: FontBinaryLoader,
): Promise<FontRegistry> {
  const registry = new FontRegistry();
  for (const face of faces) {
    registry.register(face, await load(face.file));
  }
  return registry;
}

/** Browser loader: resolves face files (e.g. `/fonts/Inter-Bold.ttf`) over HTTP. */
export function createFetchFontLoader(baseUrl: string): FontBinaryLoader {
  const prefix = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  return async (file: string) => {
    const response = await fetch(`${prefix}${file}`);
    if (!response.ok) {
      throw new Error(`Failed to load font ${file}: HTTP ${response.status}`);
    }
    return new Uint8Array(await response.arrayBuffer());
  };
}

function toUint8Array(data: Uint8Array | ArrayBuffer): Uint8Array {
  return data instanceof Uint8Array ? data : new Uint8Array(data);
}

/** `fontkit.create` returns a collection for `.ttc`; the document model only accepts single faces. */
function isSingleFace(value: Font | FontCollection | null): value is Font {
  return value !== null && "postscriptName" in value;
}

function describe(ref: FontFaceRef): string {
  return `${ref.family} ${ref.weight} ${ref.style}`;
}

function assertBinaryMatches(
  ref: FontFaceRef & { file: string },
  font: Font,
  weightTolerance: number,
): void {
  if (normalizeFamily(font.familyName ?? "") !== normalizeFamily(ref.family)) {
    throw new Error(
      `${ref.file} declares family "${font.familyName ?? "unknown"}" but was registered as "${ref.family}"`,
    );
  }
  const weightClass = font["OS/2"]?.usWeightClass;
  if (typeof weightClass === "number" && Math.abs(weightClass - ref.weight) > weightTolerance) {
    throw new Error(`${ref.file} has weight class ${weightClass}, expected ${ref.weight}`);
  }
  const italicFlag = isItalicFont(font);
  const claimsItalic = ref.style === "italic";
  if (italicFlag !== claimsItalic) {
    throw new Error(
      `${ref.file} is ${italicFlag ? "italic" : "upright"} but was registered as ${ref.style}`,
    );
  }
}
