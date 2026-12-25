/**
 * Offline vector QR encoding (issue #206).
 *
 * The acceptance criterion is two properties, not a screenshot: the same content always produces
 * the same symbol, and the SVG the editor inserts is inside the subset `@opub/pdf` paints. The
 * reference matrix below is a byte-mode version-2 / level-M symbol for `https://example.org`, the
 * exact symbol an independent ISO/IEC 18004 encoder produces (checked against Python's `qrcode`),
 * so mask selection and Reed–Solomon output are pinned rather than merely self-consistent.
 */
import { describe, expect, it } from "vitest";

import { sanitizeSvg, svgIntrinsicSize } from "@opub/pdf";

import {
  DEFAULT_QR_BACKGROUND,
  DEFAULT_QR_FOREGROUND,
  QR_SVG_MIME,
  qrModuleMatrix,
  qrSvg,
  qrSvgBytes,
} from "../../apps/web/src/lib/qrSvg.js";

/** Byte-mode version 2, level M, content `https://example.org` (25 × 25, no quiet zone). */
const EXAMPLE_ORG_MATRIX = [
  "1111111000010100001111111",
  "1000001011000100101000001",
  "1011101010100000101011101",
  "1011101011001101101011101",
  "1011101001110000101011101",
  "1000001001110110001000001",
  "1111111010101010101111111",
  "0000000010010011100000000",
  "1000001010010000011001110",
  "0001000100010111110111110",
  "1010111000010111100101011",
  "1111110011111100101101001",
  "0001111010101101101100001",
  "1110110101000001100100010",
  "1011111010011001001111011",
  "1000000001010000011101101",
  "1001101010010000111110100",
  "0000000010101110100010000",
  "1111111000010000101010001",
  "1000001001101101100010010",
  "1011101000101011111110101",
  "1011101000100010111000011",
  "1011101001111001000001101",
  "1000001000010011110110001",
  "1111111011000110101001001",
];

function rowsToMatrix(rows: readonly string[]): boolean[][] {
  return rows.map((row) => row.split("").map((cell) => cell === "1"));
}

describe("qrModuleMatrix", () => {
  it("encodes a sample URL as the documented byte-mode symbol", () => {
    expect(qrModuleMatrix("https://example.org", "M")).toEqual(rowsToMatrix(EXAMPLE_ORG_MATRIX));
  });

  it("is deterministic and changes with the content", () => {
    expect(qrModuleMatrix("https://example.org", "M")).toEqual(
      qrModuleMatrix("https://example.org", "M"),
    );
    expect(qrModuleMatrix("https://example.org", "M")).not.toEqual(
      qrModuleMatrix("https://example.org/other", "M"),
    );
  });

  it("grows the symbol with the error-correction level", () => {
    // More ECC codewords leave less room for data, so H needs a version larger than L.
    const low = qrModuleMatrix("https://example.org", "L").length;
    const high = qrModuleMatrix("https://example.org", "H").length;
    expect(low).toBe(25);
    expect(high).toBe(29);
    expect(high).toBeGreaterThan(low);
  });

  it("refuses content that cannot fit any version", () => {
    expect(() => qrModuleMatrix("x".repeat(5000), "H")).toThrow(RangeError);
  });
});

describe("qrSvg", () => {
  it("is byte-identical for the same content and options", () => {
    const options = { foreground: "#111827", background: "#ffffff" };
    expect(qrSvg("https://example.org", options)).toBe(qrSvg("https://example.org", options));
  });

  it("does not echo the content into markup", () => {
    const hostile = 'https://example.org/?q=<script>&x="onload';
    const svg = qrSvg(hostile, { background: "#ffffff" });
    expect(svg).not.toContain("script");
    expect(svg).not.toContain(hostile);
    expect(() => sanitizeSvg(svg)).not.toThrow();
  });

  it("omits the backing rect for a transparent background", () => {
    const transparent = qrSvg("https://example.org", { background: "transparent" });
    const white = qrSvg("https://example.org", { background: "#ffffff" });
    expect(transparent).not.toMatch(/<rect[^>]*fill="#ffffff"/);
    expect(white).toMatch(/<rect[^>]*fill="#ffffff"/);
    expect(transparent).toContain(`fill="${DEFAULT_QR_FOREGROUND}"`);
  });

  it("passes the PDF SVG sanitizer as a paint-ready vector scene", () => {
    const svg = qrSvg("https://example.org", {
      foreground: DEFAULT_QR_FOREGROUND,
      background: DEFAULT_QR_BACKGROUND,
    });
    const { scene, warnings } = sanitizeSvg(svg);
    expect(scene).not.toBeNull();
    // Every element is supported geometry: nothing is skipped for a raster, text or style.
    expect(warnings).toEqual([]);
    expect(svgIntrinsicSize(scene as NonNullable<typeof scene>).width).toBe(33);
    expect(svgIntrinsicSize(scene as NonNullable<typeof scene>).height).toBe(33);
  });

  it("rejects colours outside the allowlist instead of smuggling markup", () => {
    expect(() => qrSvg("https://example.org", { foreground: "url(javascript:alert(1))" })).toThrow(
      RangeError,
    );
    expect(() => qrSvg("https://example.org", { background: "#fff;background:url(x)" })).toThrow(
      RangeError,
    );
  });

  it("exposes UTF-8 bytes with the documented MIME type", () => {
    const bytes = qrSvgBytes("https://example.org");
    expect(new TextDecoder().decode(bytes)).toBe(qrSvg("https://example.org"));
    expect(QR_SVG_MIME).toBe("image/svg+xml");
  });
});
