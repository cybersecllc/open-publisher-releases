/**
 * Issue #472: a saved `.opub` carries `preview.png` as a declared, digest-checked asset.
 *
 * `docs/DOCUMENT_SCHEMA.md` §1 documents the thumbnail, but nothing produced one and it used to ride
 * along as an undeclared root entry no digest covered. `apps/web/src/io/preview.ts` is the producer,
 * `session.ts` strips it on open and re-declares it on save, and `withPreviewAsset` /
 * `assetEntryPath` in `@opub/core` make it an ordinary `AssetEntry` with `role: "preview"`. This file
 * is the proof that both ends agree, on the real bytes the format would carry:
 *
 *   1. **success** — page 1 of a two-page document is exported through the real `exportToPdf`,
 *      rasterised by the *native* backend (`@opub/pdf/raster`, injected through the port) at the
 *      module's own 72 dpi, cached by `refreshPreviewPng`, and written by a real save. The archive
 *      that lands in the bridge is reopened with `deserializeOpub` and must carry a `preview` equal
 *      to the rendered PNG, at 612 × 792 for US Letter (points, 1 in = 72 pt), declared in
 *      `document.assets` with the digest of those bytes.
 *   2. **failure** — a rasteriser that throws leaves the cache empty, warns exactly once for the
 *      session (two failures, two documents, one line), and the save still produces a valid
 *      archive with no preview declaration. A thumbnail must never fail or slow a save.
 *   3. **determinism** — `.opub` bytes are a function of `(document, assets, clock)`, so two
 *      serializations with a fixed clock and fixed preview bytes are byte-identical.
 *   4. **one layout engine** — `io/preview.ts` must not name `layoutDocument` nor import any value
 *      from `@opub/layout`: the layout is handed in, and nothing in the thumbnail path re-measures
 *      or re-wraps text (the development repository's LESSONS page rule 28).
 */
import { readFile } from "node:fs/promises";

import {
  PREVIEW_ASSET_ID,
  deserializeOpub,
  hasPreviewAsset,
  serializeOpub,
  sha256Hex,
  withPreviewAsset,
} from "@opub/core";
import { layoutDocument, type LayoutResult } from "@opub/layout";
import { rasterisePdf } from "@opub/pdf/raster";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { OpubDesktopBridge } from "../../apps/web/src/io/desktop.js";
import { useAssetStore } from "../../apps/web/src/io/assetStore.js";
import {
  cachedPreviewPng,
  PREVIEW_DPI,
  refreshPreviewPng,
  renderPreviewPng,
  resetPreviewCacheForTests,
  type PreviewRasteriser,
} from "../../apps/web/src/io/preview.js";
import {
  OPUB_APP_VERSION,
  openOpubBytes,
  resetIoSessionForTests,
  saveDocumentAsToDesktop,
} from "../../apps/web/src/io/session.js";
import { useDocumentStore } from "../../apps/web/src/state/documentStore.js";
import { letterDoc, loadTestRegistry, readFontBinary } from "../../packages/pdf/test/helpers.js";

/** The bundled faces, loaded once: the same bytes the exporter reads from disk in its own tests. */
const registry = await loadTestRegistry();

/** A fixed clock, so nothing here depends on wall time. */
const FIXED_NOW = (): Date => new Date("2024-03-01T09:00:00.000Z");
const APP_VERSION = "0.0.0";
const SAVED_PATH = "/home/ada/docs/preview.opub";

/** US Letter at 72 dpi: `round(pt · dpi/72)` is an identity at the canonical 1 in = 72 pt. */
const LETTER_PX = { width: 612, height: 792 } as const;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

/** Reads `IHDR` width/height straight out of the encoded file, not from the rasteriser's report. */
function pngSize(bytes: Uint8Array): { width: number; height: number } {
  for (const [index, byte] of PNG_SIGNATURE.entries()) expect(bytes[index]).toBe(byte);
  const header = Buffer.from(bytes.subarray(12, 29));
  expect(header.subarray(0, 4).toString("latin1")).toBe("IHDR");
  return { width: header.readUInt32BE(4), height: header.readUInt32BE(8) };
}

function sameBytes(a: Uint8Array | undefined, b: Uint8Array): boolean {
  return a !== undefined && Buffer.from(a).equals(Buffer.from(b));
}

/** A two-page document, so "page 1 only" is a real selection rather than the whole document. */
function twoPageDocument() {
  return letterDoc({
    paragraphs: [
      { id: "p1", text: "Riverside park campaign begins in spring" },
      { id: "p2", text: "Jogging quickly past the yawning greyhound" },
    ],
    pageCount: 2,
  });
}

/** The layout the editor's canvas would already hold: the real engine, computed once per fixture. */
function layoutOf(document: ReturnType<typeof twoPageDocument>): LayoutResult {
  return layoutDocument(document, registry);
}

/**
 * A save through the desktop branch, which is the only save path that hands its bytes to a caller
 * we can inspect. `saveAs` answers a path, so the write happens in place and completes here.
 */
function capturingBridge(): {
  bridge: OpubDesktopBridge;
  written: () => Uint8Array;
} {
  const writeDocument = vi.fn(async (_path: string, _bytes: Uint8Array) => undefined);
  return {
    bridge: {
      isDesktop: true,
      currentPath: null,
      open: vi.fn(async () => null),
      saveAs: vi.fn(async () => SAVED_PATH),
      readDocument: vi.fn(async () => new Uint8Array()),
      writeDocument,
    },
    written: () => {
      const call = writeDocument.mock.calls.at(-1);
      if (call === undefined) throw new Error("the save wrote nothing");
      return call[1];
    },
  };
}

/** Puts `document` in the single editor store and returns the instance the caches are keyed on. */
function makeCurrent(document: ReturnType<typeof twoPageDocument>) {
  useDocumentStore.getState().setDocument(document);
  return useDocumentStore.getState().document;
}

beforeEach(() => {
  resetPreviewCacheForTests();
  resetIoSessionForTests();
  useAssetStore.getState().setAssets({});
});

describe("preview.png on a successful render", () => {
  it("is rendered from the caller's layout at 72 dpi and written by a save", async () => {
    expect(PREVIEW_DPI).toBe(72);

    const current = makeCurrent(twoPageDocument());
    const layout = layoutOf(current);
    expect(layout.frames.some((frame) => frame.pageIndex === 1)).toBe(true);

    // The port is the real native rasteriser, injected exactly as a worker or test would; the app's
    // default is the browser backend, which is the same option contract over a different canvas.
    const png = await renderPreviewPng({
      document: current,
      layout,
      loadFont: readFontBinary,
      images: {},
      rasterise: rasterisePdf,
    });
    expect(pngSize(png)).toEqual(LETTER_PX);

    // The editor's own path: cache the render, then save.
    const cached = await refreshPreviewPng(
      { document: current, layout },
      { loadFont: readFontBinary, images: {}, rasterise: rasterisePdf },
    );
    expect(cached).toBeDefined();
    expect(cachedPreviewPng(current)).toBe(cached);

    const { bridge, written } = capturingBridge();
    await expect(saveDocumentAsToDesktop(bridge)).resolves.toBe(true);

    const opened = deserializeOpub(written());
    expect(opened.preview).toBeDefined();
    expect(sameBytes(opened.preview, cached as Uint8Array)).toBe(true);
    expect(pngSize(opened.preview as Uint8Array)).toEqual(LETTER_PX);
    // The thumbnail is declared, not a side-channel entry: document.json names it with role
    // "preview" and the digest of exactly those bytes, which is what the reader just verified.
    const entry = opened.document.assets[PREVIEW_ASSET_ID];
    expect(entry?.role).toBe("preview");
    expect(entry?.mimeType).toBe("image/png");
    expect(entry?.sha256).toBe(sha256Hex(cached as Uint8Array));
    expect(entry?.widthPx).toBe(LETTER_PX.width);
    expect(entry?.heightPx).toBe(LETTER_PX.height);
    // The archive is otherwise intact: both pages survive, only the thumbnail is page 1.
    expect(opened.document.pages).toHaveLength(2);
    expect(opened.document.title).toBe(current.title);
    // The save path stamps the app version from `version.ts`, exactly as a preview-less save does.
    expect(opened.manifest.appVersion).toBe(OPUB_APP_VERSION);
  });

  it("survives open → save: stripped on open, re-declared with a fresh digest on save", async () => {
    const source = makeCurrent(twoPageDocument());
    const png = await renderPreviewPng({
      document: source,
      layout: layoutOf(source),
      loadFont: readFontBinary,
      images: {},
      rasterise: rasterisePdf,
    });
    const archive = serializeOpub({
      document: withPreviewAsset(source, png),
      assets: { [PREVIEW_ASSET_ID]: png },
      appVersion: OPUB_APP_VERSION,
      now: FIXED_NOW,
    });

    await expect(openOpubBytes(archive, "preview.opub")).resolves.toBe(true);

    // The editor's document carries no thumbnail: it is derived data the canvas will re-render.
    const openedDocument = useDocumentStore.getState().document;
    expect(hasPreviewAsset(openedDocument)).toBe(false);
    expect(useAssetStore.getState().assets[PREVIEW_ASSET_ID]).toBeUndefined();
    // ...but the bytes it was opened with are the cache, so an untouched re-save keeps them.
    expect(sameBytes(cachedPreviewPng(openedDocument), png)).toBe(true);

    const { bridge, written } = capturingBridge();
    await expect(saveDocumentAsToDesktop(bridge)).resolves.toBe(true);
    const resaved = deserializeOpub(written());
    expect(sameBytes(resaved.preview, png)).toBe(true);
    expect(resaved.document.assets[PREVIEW_ASSET_ID]?.sha256).toBe(sha256Hex(png));
  });

  it("stores the render at the root preview.png entry the format names, not under assets/", async () => {
    const current = makeCurrent(twoPageDocument());
    const layout = layoutOf(current);
    const png = await renderPreviewPng({
      document: current,
      layout,
      loadFont: readFontBinary,
      images: {},
      rasterise: rasterisePdf,
    });

    const direct = serializeOpub({
      document: withPreviewAsset(current, png),
      assets: { [PREVIEW_ASSET_ID]: png },
      appVersion: APP_VERSION,
      now: FIXED_NOW,
    });
    // A copy of the same bytes declares the same digest, so the archive is identical: nothing in
    // the path depends on the array identity a caller happened to hand in.
    const fromCopy = serializeOpub({
      document: withPreviewAsset(current, Uint8Array.from(png)),
      assets: { [PREVIEW_ASSET_ID]: Uint8Array.from(png) },
      appVersion: APP_VERSION,
      now: FIXED_NOW,
    });
    expect(Buffer.from(direct).equals(Buffer.from(fromCopy))).toBe(true);

    // The entry is verified where the format says it lives: `assets/preview.png` would be an
    // undeclared extra file the reader refuses to treat as the thumbnail.
    const opened = deserializeOpub(direct);
    expect(Object.keys(opened.assets)).toEqual([PREVIEW_ASSET_ID]);
    expect(sha256Hex(opened.assets[PREVIEW_ASSET_ID] as Uint8Array)).toBe(sha256Hex(png));
  });
});

describe("a failing rasteriser", () => {
  it("leaves the archive valid, without a preview, and warns once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const refusing: PreviewRasteriser = async () => {
        throw new Error("@napi-rs/canvas is not importable in this environment");
      };

      const first = makeCurrent(twoPageDocument());
      expect(
        await refreshPreviewPng(
          { document: first, layout: layoutOf(first) },
          { rasterise: refusing },
        ),
      ).toBeUndefined();
      expect(cachedPreviewPng(first)).toBeUndefined();

      // A second document (a New / template load) with the same broken backend: still one line.
      const second = makeCurrent(twoPageDocument());
      expect(
        await refreshPreviewPng(
          { document: second, layout: layoutOf(second) },
          { rasterise: refusing },
        ),
      ).toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain("preview.png");

      const { bridge, written } = capturingBridge();
      await expect(saveDocumentAsToDesktop(bridge)).resolves.toBe(true);

      const opened = deserializeOpub(written());
      expect(opened.preview).toBeUndefined();
      expect(opened.document.pages).toHaveLength(2);
    } finally {
      warn.mockRestore();
    }
  });

  it("does not stop the save that follows it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const current = makeCurrent(twoPageDocument());
      // Kick off a render that will fail, then save before it settles: the save reads the cache and
      // must not await anything the preview is doing.
      const pending = refreshPreviewPng(
        { document: current, layout: layoutOf(current) },
        {
          rasterise: async () => {
            throw new Error("no canvas");
          },
        },
      );
      const { bridge } = capturingBridge();
      await expect(saveDocumentAsToDesktop(bridge)).resolves.toBe(true);
      await expect(pending).resolves.toBeUndefined();
    } finally {
      warn.mockRestore();
    }
  });
});

describe("archive determinism with a preview", () => {
  it("is byte-identical for a fixed clock and fixed preview bytes", () => {
    // Any bytes are legal for the entry (the format does not validate the PNG); these stand in for
    // a rendered thumbnail, so the assertion covers the ZIP entry and its ordering, not the encoder.
    // The digest is recomputed from these bytes by `withPreviewAsset` — never copied from a fixture.
    const preview = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);

    const build = () =>
      serializeOpub({
        document: withPreviewAsset(twoPageDocument(), Uint8Array.from(preview)),
        assets: { [PREVIEW_ASSET_ID]: Uint8Array.from(preview) },
        appVersion: APP_VERSION,
        now: FIXED_NOW,
      });
    const one = build();
    const two = build();

    expect(one.length).toBe(two.length);
    expect(Array.from(one)).toEqual(Array.from(two));

    const opened = deserializeOpub(one);
    expect(sameBytes(opened.preview, preview)).toBe(true);
    expect(opened.document.assets[PREVIEW_ASSET_ID]?.sha256).toBe(sha256Hex(preview));
  });

  it("only carries the entry when the document declares a preview asset", () => {
    const preview = Uint8Array.from([1, 2, 3]);
    const withPreview = serializeOpub({
      document: withPreviewAsset(twoPageDocument(), preview),
      assets: { [PREVIEW_ASSET_ID]: preview },
      appVersion: APP_VERSION,
      now: FIXED_NOW,
    });
    const without = serializeOpub({
      document: twoPageDocument(),
      assets: {},
      appVersion: APP_VERSION,
      now: FIXED_NOW,
    });

    expect(withPreview.length).toBeGreaterThan(without.length);
    expect(deserializeOpub(without).preview).toBeUndefined();
    expect(deserializeOpub(withPreview).preview).toBeDefined();
  });
});

/** The module under guard, read once: the source, not its compiled or re-exported form. */
const PREVIEW_SOURCE = await readFile(
  new URL("../../apps/web/src/io/preview.ts", import.meta.url),
  "utf8",
);

describe("one layout engine (GUARD)", () => {
  it("never names layoutDocument, so it cannot re-measure or re-wrap text", () => {
    expect(PREVIEW_SOURCE).not.toMatch(/\blayoutDocument\b/);
  });

  it("imports nothing at runtime from @opub/layout", () => {
    const importLines = PREVIEW_SOURCE.split("\n")
      .filter((line) => line.includes("@opub/layout"))
      .filter((line) => /from\s+["']@opub\/layout["']/.test(line));
    expect(importLines.length).toBeGreaterThan(0);
    for (const line of importLines) {
      expect(line.trimStart().startsWith("import type ")).toBe(true);
    }
  });
});
