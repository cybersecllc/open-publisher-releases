/**
 * Unit tests for the Pages rail's miniature helpers.
 *
 * A thumbnail must keep the page's aspect ratio in a fixed 64 px column, and its `@font-face`
 * block must cover exactly the faces that page paints with — no measuring, no layout, just the
 * numbers the SVG renderer needs.
 */
import { describe, expect, it } from "vitest";

import type { SvgFontFaceModel, SvgPageModel } from "../../apps/web/src/canvas/model.js";
import {
  PAGE_THUMBNAIL_WIDTH_PX,
  thumbnailFontCss,
  thumbnailPixelSize,
} from "../../apps/web/src/components/PageThumbnail.js";

const LETTER = { widthPt: 612, heightPt: 792 };

describe("thumbnailPixelSize", () => {
  it("keeps the page aspect ratio at the rail's fixed width", () => {
    const { width, height } = thumbnailPixelSize(LETTER.widthPt, LETTER.heightPt);
    expect(width).toBe(PAGE_THUMBNAIL_WIDTH_PX);
    expect(height).toBe(83); // 64 × 792 / 612 = 82.82…
    expect(height / width).toBeCloseTo(LETTER.heightPt / LETTER.widthPt, 1);
  });

  it("scales wide and square pages without losing a pixel", () => {
    expect(thumbnailPixelSize(792, 612)).toEqual({ width: 64, height: 49 });
    expect(thumbnailPixelSize(500, 500)).toEqual({ width: 64, height: 64 });
  });

  it("honours a caller's width and never returns a zero-sized box", () => {
    expect(thumbnailPixelSize(300, 600, 40)).toEqual({ width: 40, height: 80 });
    expect(thumbnailPixelSize(0, 792).height).toBe(64);
  });
});

describe("thumbnailFontCss", () => {
  const fonts: readonly SvgFontFaceModel[] = [
    { family: "Inter", weight: 400, style: "normal", file: "Inter-Regular.ttf" },
    { family: "Inter", weight: 700, style: "normal", file: "Inter-Bold.ttf" },
  ];

  const page: SvgPageModel = {
    index: 0,
    widthPt: LETTER.widthPt,
    heightPt: LETTER.heightPt,
    bleedPt: 0,
    trimBox: { x: 0, y: 0, width: LETTER.widthPt, height: LETTER.heightPt },
    bleedBox: { x: 0, y: 0, width: LETTER.widthPt, height: LETTER.heightPt },
    viewBox: { x: 0, y: 0, width: LETTER.widthPt, height: LETTER.heightPt },
    guides: [],
    gradients: [],
    shadows: [],
    objects: [
      {
        kind: "text",
        id: "body-frame",
        box: { x: 54, y: 54, width: 504, height: 684 },
        rotationDeg: 0,
        fill: null,
        gradient: null,
        stroke: null,
        strokeWidthPt: 0,
        opacity: 1,
        lines: [
          {
            x: 54,
            baselineY: 100,
            widthPt: 120,
            runs: [
              {
                text: "Hello",
                x: 54,
                baselineY: 100,
                widthPt: 120,
                fontSizePt: 12,
                fontFamily: "Inter",
                fontWeight: 400,
                fontStyle: "normal",
                faceFile: "Inter-Regular.ttf",
                letterSpacingPt: 0,
                fill: "#111111",
              },
            ],
            decorations: [],
          },
        ],
      },
    ],
  };

  it("declares only the faces the page's runs use", () => {
    const css = thumbnailFontCss(page, fonts);
    expect(css).toContain('font-family:"Inter"');
    expect(css).toContain('src:url("/fonts/Inter-Regular.ttf")');
    expect(css).not.toContain("Inter-Bold.ttf");
  });

  it("lets the caller resolve face URLs and emits nothing for objectless pages", () => {
    expect(thumbnailFontCss(page, fonts, (file) => `/assets/${file}`)).toContain(
      'src:url("/assets/Inter-Regular.ttf")',
    );
    expect(thumbnailFontCss({ ...page, objects: [] }, fonts)).toBe("");
  });
});
