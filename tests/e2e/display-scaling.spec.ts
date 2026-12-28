import { expect, test, type Page } from "@playwright/test";
import { PDFArray, PDFDocument, PDFRawStream, PDFRef, decodePDFRawStream } from "pdf-lib";

import {
  collectConsoleErrors,
  inspectDownload,
  objectFrame,
  openEditor,
  openExportDialog,
  pageCanvas,
} from "./helpers";
import { objectGrabPoint, selectObject, selectionBox, type ObjectBox } from "./editor-harness";

/**
 * Layout integrity at 125 / 150 / 200% display scaling (#654).
 *
 * Points are canonical (1 in = 72 pt) and the UI converts client CSS pixels into page points at
 * the page boundary, so a display scale factor must never change:
 *   - what a drag/resize gesture writes into the document (a handler mixing device pixels into a
 *     point delta would be off by the ratio and fail at 1.25/1.5/2.0 while passing at 1.0);
 *   - where guides and the selection/frame borders land in document coordinates;
 *   - the page box or any object's position in the exported PDF.
 *
 * The spec runs under the default `chromium` project at 1.0 and under the three `scaling-*`
 * projects in `playwright.config.ts`. All assertions compare document/point values or computed
 * screen geometry mapped back through the page box, never screenshots.
 */

const PAGE_WIDTH_PT = 612;
const PAGE_HEIGHT_PT = 792;

interface PageGeometry {
  readonly originX: number;
  readonly originY: number;
  /** CSS pixels per document point (the pasteboard zoom, not the device pixel ratio). */
  readonly scale: number;
}

async function pageGeometry(page: Page): Promise<PageGeometry> {
  const box = await page.getByTestId("page").first().boundingBox();
  if (box === null) throw new Error("page has no bounding box");
  const scale = box.width / PAGE_WIDTH_PT;
  expect(Math.abs(box.height / PAGE_HEIGHT_PT - scale)).toBeLessThan(0.01);
  return { originX: box.x, originY: box.y, scale };
}

function expectNear(actual: number, expected: number, label: string, tolerance = 0.5): void {
  expect(
    Math.abs(actual - expected),
    `${label}: expected ${expected} +- ${tolerance}, got ${actual}`,
  ).toBeLessThanOrEqual(tolerance);
}

function expectBoxNear(actual: ObjectBox, expected: ObjectBox, label: string): void {
  expectNear(actual.x, expected.x, `${label}.x`);
  expectNear(actual.y, expected.y, `${label}.y`);
  expectNear(actual.width, expected.width, `${label}.width`);
  expectNear(actual.height, expected.height, `${label}.height`);
}

async function centreOf(page: Page, testId: string): Promise<{ x: number; y: number }> {
  const box = await page.getByTestId(testId).boundingBox();
  if (box === null) throw new Error(`${testId} has no bounding box`);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/** The rendered object frame's box converted back into page points through the page box. */
async function renderedFrameBox(page: Page, objectId: string): Promise<ObjectBox> {
  const geometry = await pageGeometry(page);
  const box = await objectFrame(page, objectId).first().boundingBox();
  if (box === null) throw new Error(`object "${objectId}" has no rendered bounding box`);
  return {
    x: (box.x - geometry.originX) / geometry.scale,
    y: (box.y - geometry.originY) / geometry.scale,
    width: box.width / geometry.scale,
    height: box.height / geometry.scale,
  };
}

/**
 * The selection frame's rendered box converted back into page points through its own SVG screen
 * CTM, not `getBoundingClientRect` (which includes half the stroke width and would shift the
 * border by ~0.75 pt at zoom < 1).
 */
async function renderedSelectionBox(page: Page): Promise<ObjectBox> {
  const geometry = await pageGeometry(page);
  const box = await page.getByTestId("selection-box").evaluate((element) => {
    const rect = element as SVGRectElement;
    const matrix = rect.getScreenCTM();
    if (matrix === null) throw new Error("selection-box has no screen CTM");
    const x = Number(rect.getAttribute("x"));
    const y = Number(rect.getAttribute("y"));
    const width = Number(rect.getAttribute("width"));
    const height = Number(rect.getAttribute("height"));
    const topLeft = new DOMPoint(x, y).matrixTransform(matrix);
    const bottomRight = new DOMPoint(x + width, y + height).matrixTransform(matrix);
    return {
      x: topLeft.x,
      y: topLeft.y,
      width: bottomRight.x - topLeft.x,
      height: bottomRight.y - topLeft.y,
    };
  });
  return {
    x: (box.x - geometry.originX) / geometry.scale,
    y: (box.y - geometry.originY) / geometry.scale,
    width: box.width / geometry.scale,
    height: box.height / geometry.scale,
  };
}

/** Decoded content stream of one PDF page, as the operators the exporter wrote. */
function contentStream(pdf: PDFDocument, pageIndex = 0): string {
  const contents = pdf.getPage(pageIndex).node.Contents();
  if (contents === undefined) return "";
  const streams: PDFRawStream[] = [];
  const collect = (value: unknown): void => {
    const resolved = value instanceof PDFRef ? pdf.context.lookup(value) : value;
    if (resolved instanceof PDFRawStream) streams.push(resolved);
  };
  if (contents instanceof PDFArray) contents.asArray().forEach(collect);
  else collect(contents);
  const decoder = new TextDecoder("latin1");
  return streams.map((stream) => decoder.decode(decodePDFRawStream(stream).decode())).join("\n");
}

interface PdfRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

type Matrix = [number, number, number, number, number, number];

/** Concatenates a `cm` operand onto the current transformation matrix (PDF row-vector order). */
function concatMatrix(ctm: Matrix, [a, b, c, d, e, f]: Matrix): Matrix {
  const [A, B, C, D, E, F] = ctm;
  return [
    A * a + C * b,
    B * a + D * b,
    A * c + C * d,
    B * c + D * d,
    A * e + C * f + E,
    B * e + D * f + F,
  ];
}

function applyMatrix([a, b, c, d, e, f]: Matrix, x: number, y: number): { x: number; y: number } {
  return { x: a * x + c * y + e, y: b * x + d * y + f };
}

/**
 * Every axis-aligned painted rectangle in the decoded content stream, in PDF user space.
 *
 * pdf-lib paints `drawRectangle` as a translated path (`1 0 0 1 tx ty cm 0 0 m 0 h l w h l w 0 l
 * h f`) rather than a `re` operator, so both spellings (and any `cm` chain around them) are
 * resolved through their transformation matrices; non-rectangular paths (lines, ellipses, SVG
 * shapes) are ignored.
 */
function pdfRects(pdf: PDFDocument, pageIndex = 0): PdfRect[] {
  const tokens = contentStream(pdf, pageIndex).matchAll(
    /\/[^\s/<>[\]()]+|[-+]?(?:\d*\.\d+|\d+\.?)(?:e[-+]?\d+)?|[A-Za-z*'"]+/gi,
  );
  const rects: PdfRect[] = [];
  const stack: Matrix[] = [];
  let ctm: Matrix = [1, 0, 0, 1, 0, 0];
  let operands: number[] = [];
  let points: { x: number; y: number }[] = [];

  const flushPath = (): void => {
    if (points.length === 4) {
      const xs = points.map((point) => point.x);
      const ys = points.map((point) => point.y);
      const minX = Math.min(...xs);
      const maxX = Math.max(...xs);
      const minY = Math.min(...ys);
      const maxY = Math.max(...ys);
      const isRectangle = points.every(
        (point) =>
          (Math.abs(point.x - minX) < 1e-6 || Math.abs(point.x - maxX) < 1e-6) &&
          (Math.abs(point.y - minY) < 1e-6 || Math.abs(point.y - maxY) < 1e-6),
      );
      if (isRectangle && maxX - minX > 1e-6 && maxY - minY > 1e-6) {
        rects.push({ x: minX, y: minY, width: maxX - minX, height: maxY - minY });
      }
    }
    points = [];
  };

  for (const match of tokens) {
    const token = match[0];
    if (/^[-+]?(?:\d*\.\d+|\d+\.?)(?:e[-+]?\d+)?$/i.test(token)) {
      operands.push(Number(token));
      continue;
    }
    if (token.startsWith("/")) continue;
    switch (token) {
      case "q":
        stack.push(ctm);
        break;
      case "Q":
        ctm = stack.pop() ?? [1, 0, 0, 1, 0, 0];
        break;
      case "cm":
        if (operands.length >= 6) {
          const operands6 = operands.slice(-6) as Matrix;
          ctm = concatMatrix(ctm, operands6);
        }
        break;
      case "m":
      case "l":
        if (operands.length >= 2) {
          points.push(
            applyMatrix(ctm, operands[operands.length - 2]!, operands[operands.length - 1]!),
          );
        }
        break;
      case "re":
        if (operands.length >= 4) {
          const [x, y, w, h] = operands.slice(-4) as [number, number, number, number];
          points.push(
            applyMatrix(ctm, x, y),
            applyMatrix(ctm, x, y + h),
            applyMatrix(ctm, x + w, y + h),
            applyMatrix(ctm, x + w, y),
          );
        }
        break;
      case "h":
      case "f":
      case "f*":
      case "F":
      case "S":
      case "s":
      case "B":
      case "B*":
      case "b":
      case "b*":
      case "n":
        flushPath();
        break;
      default:
        break;
    }
    operands = [];
  }
  return rects;
}

test("display scaling preserves point geometry across gestures and PDF export", async ({
  page,
}, testInfo) => {
  const errors = collectConsoleErrors(page);
  const configuredRatio = testInfo.project.use.deviceScaleFactor ?? 1;

  await openEditor(page);
  const ratio = await page.evaluate(() => window.devicePixelRatio);
  expect(ratio, "project deviceScaleFactor must reach the browser").toBeCloseTo(configuredRatio, 3);
  const geometry = await pageGeometry(page);

  // 1. Select the starter accent rule (64 x 6 pt at 54, 54).
  await selectObject(page, "accent-rule");
  const initial = await selectionBox(page);
  expectBoxNear(initial, { x: 54, y: 54, width: 64, height: 6 }, "starter rule");

  // 2. Drag by exactly 36 x 72 points. Ctrl suppresses snapping so the raw delta is committed;
  // a handler using device pixels instead of points would change geometry by ratio * delta.
  // The destination (90, 126) sits in the free gap between the title frame (ends y=122) and the
  // body frame (starts y=164), so the resized rule is never occluded by another object.
  const DRAG_PT = { x: 36, y: 72 };
  const grab = await objectGrabPoint(page, "accent-rule");
  await page.keyboard.down("Control");
  await page.mouse.move(grab.x, grab.y);
  await page.mouse.down();
  await page.mouse.move(grab.x + DRAG_PT.x * geometry.scale, grab.y + DRAG_PT.y * geometry.scale, {
    steps: 8,
  });
  await page.mouse.up();
  await page.keyboard.up("Control");

  const moved = await selectionBox(page);
  expectBoxNear(
    moved,
    {
      x: initial.x + DRAG_PT.x,
      y: initial.y + DRAG_PT.y,
      width: initial.width,
      height: initial.height,
    },
    "after 36 x 72 pt move",
  );

  // 3. Resize from the south-east handle by exactly N = 24 points on both axes. The stored
  // geometry must grow by N points, not N / deviceScaleFactor and not N * deviceScaleFactor.
  const RESIZE_PT = 24;
  const handle = await centreOf(page, "selection-handle-se");
  await page.keyboard.down("Control");
  await page.mouse.move(handle.x, handle.y);
  await page.mouse.down();
  await page.mouse.move(
    handle.x + RESIZE_PT * geometry.scale,
    handle.y + RESIZE_PT * geometry.scale,
    { steps: 8 },
  );
  await page.mouse.up();
  await page.keyboard.up("Control");

  const resized = await selectionBox(page);
  expectBoxNear(
    resized,
    {
      x: moved.x,
      y: moved.y,
      width: moved.width + RESIZE_PT,
      height: moved.height + RESIZE_PT,
    },
    "after 24 pt se resize",
  );
  // The painted object border and the selection frame agree with the stored document box.
  const renderedObject = await renderedFrameBox(page, "accent-rule");
  expectBoxNear(renderedObject, resized, "painted rule border in document coords");
  const renderedSelection = await renderedSelectionBox(page);
  expectBoxNear(renderedSelection, resized, "painted selection border in document coords");

  // 4. Rotate the accent rule 90 degrees and back to axis-aligned. The title frame spans the page
  // width, so its rotate handle sits exactly on the starter document's page-centre guide
  // (x = 306 pt, `guide-centre`), and a press there starts a guide drag (guides sit above pages)
  // instead of a rotation. The accent rule is still in the left gutter (centre x = 134 pt), clear
  // of that guide; restoring it to 0 deg before the centring and PDF-export steps keeps it
  // axis-aligned for the PDF rectangle assertion.
  const ruleCentre = {
    x: geometry.originX + (resized.x + resized.width / 2) * geometry.scale,
    y: geometry.originY + (resized.y + resized.height / 2) * geometry.scale,
  };
  const ruleRotateHandle = await centreOf(page, "selection-rotate");
  const ruleRadius = ruleCentre.y - ruleRotateHandle.y;
  await page.keyboard.down("Shift");
  await page.mouse.move(ruleRotateHandle.x, ruleRotateHandle.y);
  await page.mouse.down();
  await page.mouse.move(ruleCentre.x + ruleRadius, ruleCentre.y, { steps: 10 });
  await page.mouse.up();
  await page.keyboard.up("Shift");

  const rotatedGroup = page.locator('[data-testid="selection-overlay"] > g').first();
  await expect(rotatedGroup).toHaveAttribute("transform", /^rotate\(/);
  const transform = (await rotatedGroup.getAttribute("transform")) ?? "";
  const rotationDeg = Number(transform.slice("rotate(".length).split(" ")[0]);
  expect(rotationDeg).toBeGreaterThan(80);
  expect(rotationDeg).toBeLessThan(100);

  // The rotated frame's handle now sits to the right of the centre; drag it back to the top.
  // Shift snaps to 15-degree steps, so the round trip lands on exactly 90 then exactly 0 deg
  // rather than 359.99997 (which would leave a sub-degree transform on the exported rule).
  const restoredHandle = await centreOf(page, "selection-rotate");
  await page.keyboard.down("Shift");
  await page.mouse.move(restoredHandle.x, restoredHandle.y);
  await page.mouse.down();
  await page.mouse.move(ruleCentre.x, ruleCentre.y - ruleRadius, { steps: 10 });
  await page.mouse.up();
  await page.keyboard.up("Shift");
  await expect(rotatedGroup).not.toHaveAttribute("transform", /rotate\(/);
  const restoredBox = await selectionBox(page);
  expectBoxNear(restoredBox, resized, "after rotating rule back to axis-aligned");

  // 5. Drag the rule's centre onto the page centre (306, 396 pt). Smart guides must report the
  // same document coordinates at every ratio, and their rendered screen geometry must map back
  // to those coordinates through the page box.
  const centrePt = { x: resized.x + resized.width / 2, y: resized.y + resized.height / 2 };
  const targetCentrePt = { x: PAGE_WIDTH_PT / 2, y: PAGE_HEIGHT_PT / 2 };
  const deltaPt = { x: targetCentrePt.x - centrePt.x, y: targetCentrePt.y - centrePt.y };
  const grabAgain = await objectGrabPoint(page, "accent-rule");
  await page.mouse.move(grabAgain.x, grabAgain.y);
  await page.mouse.down();
  await page.mouse.move(
    grabAgain.x + deltaPt.x * geometry.scale,
    grabAgain.y + deltaPt.y * geometry.scale,
    { steps: 12 },
  );

  await expect(page.getByTestId("smart-guides")).toBeVisible();
  const verticalGuide = page.locator('[data-testid="smart-guide"][data-axis="x"]').first();
  const horizontalGuide = page.locator('[data-testid="smart-guide"][data-axis="y"]').first();
  await expect(verticalGuide).toHaveAttribute("data-position-pt", "306");
  await expect(horizontalGuide).toHaveAttribute("data-position-pt", "396");

  const guideScreen = await verticalGuide.evaluate((element) => {
    const line = element as SVGLineElement;
    const matrix = line.getScreenCTM();
    if (matrix === null) throw new Error("guide has no screen CTM");
    const point = new DOMPoint(Number(line.getAttribute("x1")), 0).matrixTransform(matrix);
    return { x: point.x };
  });
  expectNear(
    guideScreen.x,
    geometry.originX + targetCentrePt.x * geometry.scale,
    "vertical guide screen x maps to document x=306",
    0.75,
  );

  await page.mouse.up();
  await expect(page.getByTestId("smart-guides")).toHaveCount(0);

  const centred = await selectionBox(page);
  expectBoxNear(
    centred,
    {
      x: targetCentrePt.x - resized.width / 2,
      y: targetCentrePt.y - resized.height / 2,
      width: resized.width,
      height: resized.height,
    },
    "after snapping rule to page centre",
  );
  const centredRendered = await renderedFrameBox(page, "accent-rule");
  expectBoxNear(centredRendered, centred, "centred rule border in document coords");

  // 6. Inline text edit: double-click the body story, type a character, commit with Escape.
  const textObject = pageCanvas(page).locator('g[data-object-id="body-frame"]');
  await expect(textObject).toHaveCount(1);
  const textBox = await textObject.boundingBox();
  if (textBox === null) throw new Error("body-frame has no bounding box");
  await page.mouse.dblclick(
    textBox.x + textBox.width / 2,
    textBox.y + Math.min(textBox.height / 2, 8),
  );
  const input = page.getByTestId("text-edit-input");
  await expect(input).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("text-caret")).toBeVisible();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("Q");
  await expect(input).toHaveValue(/Q$/);
  await page.keyboard.press("Escape");
  await expect(input).toHaveCount(0);
  await expect
    .poll(async () => (await textObject.textContent()) ?? "", { timeout: 30_000 })
    .toContain("Q");

  // 7. Export: the PDF page box and the accent rule's rectangle must be the same document
  // coordinates at every display ratio (the exporter never reads the screen scale factor).
  await openExportDialog(page);
  const downloadPromise = page.waitForEvent("download");
  await page.getByTestId("export-submit").click();
  const result = await inspectDownload(await downloadPromise);
  expect(result.suggested).toMatch(/\.pdf$/);
  expect(result.pageCount).toBe(1);
  expect(result.sizes[0]).toEqual({ width: PAGE_WIDTH_PT, height: PAGE_HEIGHT_PT });

  const pdf = await PDFDocument.load(result.bytes);
  const expectedPdfRect: PdfRect = {
    x: centred.x,
    y: PAGE_HEIGHT_PT - (centred.y + centred.height),
    width: centred.width,
    height: centred.height,
  };
  // The starter rule is now 88 x 30 pt centred on (306, 396) -> (262, 381); y flips about the
  // page height in PDF space.
  expectBoxNear(
    {
      x: expectedPdfRect.x,
      y: expectedPdfRect.y,
      width: expectedPdfRect.width,
      height: expectedPdfRect.height,
    },
    { x: 262, y: 381, width: 88, height: 30 },
    "expected accent-rule point box before PDF flip",
  );
  const rects = pdfRects(pdf);
  const matching = rects.filter(
    (rect) =>
      Math.abs(rect.x - expectedPdfRect.x) <= 0.01 &&
      Math.abs(rect.y - expectedPdfRect.y) <= 0.01 &&
      Math.abs(rect.width - expectedPdfRect.width) <= 0.01 &&
      Math.abs(rect.height - expectedPdfRect.height) <= 0.01,
  );
  expect(
    matching.length,
    `expected a PDF rectangle at ${JSON.stringify(expectedPdfRect)}; got ${JSON.stringify(rects)}`,
  ).toBeGreaterThanOrEqual(1);

  expect(errors).toEqual([]);
});
