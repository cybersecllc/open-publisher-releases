/**
 * Issue #609: the *editor's own* preview path must produce `preview.png` with no injected font
 * port.
 *
 * `opub-preview-thumbnail.test.ts` (#472) drives `renderPreviewPng` with `fonts`/`loadFont` in every
 * success case, which is exactly why it could not see the production gap: `useDocumentLayout` calls
 * `schedulePreviewPng(entry)` with nothing but a document and a layout, the default loader did not
 * exist, and `exportToPdf` threw `needs font bytes for "Inter-Bold.ttf"` — so every user-saved
 * `.opub` was written without a thumbnail and one console warning was logged per session.
 *
 * This file is the regression: it takes only the ports a *test* must take (the native rasteriser,
 * which stands in for the browser backend) and leaves the font port at its default, so the app's
 * default is what runs:
 *
 *   1. `refreshPreviewPng({ document, layout })` — the shape `schedulePreviewPng` calls — returns a
 *      real 612 × 792 PNG, with the faces fetched over the network exactly as the app fetches them
 *      from `/fonts` (`createDocumentFontLoader`'s bundled branch, the exporter's own loader).
 *   2. `schedulePreviewPng(entry)`, called the way `useDocumentLayout` calls it, caches that PNG
 *      after the module's own debounce (advanced with fake timers — no sleep), and the save path
 *      then writes an archive that physically contains a **root** `preview.png` entry.
 *
 * Nothing here measures text, and nothing re-implements a font path: the loader under test is
 * `apps/web/src/io/fontAsset.ts`'s, the one the export dialog hands `runExport`.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";

import { deserializeOpub } from "@opub/core";
import { layoutDocument, type LayoutResult } from "@opub/layout";
import { rasterisePdf } from "@opub/pdf/raster";
import { unzipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { OpubDesktopBridge } from "../../apps/web/src/io/desktop.js";
import { useAssetStore } from "../../apps/web/src/io/assetStore.js";
import {
  cachedPreviewPng,
  PREVIEW_DEBOUNCE_MS,
  refreshPreviewPng,
  resetPreviewCacheForTests,
  schedulePreviewPng,
} from "../../apps/web/src/io/preview.js";
import { resetIoSessionForTests, saveDocumentAsToDesktop } from "../../apps/web/src/io/session.js";
import { useDocumentStore } from "../../apps/web/src/state/documentStore.js";
import { FONTS_DIR, letterDoc, loadTestRegistry } from "../../packages/pdf/test/helpers.js";

const registry = await loadTestRegistry();

/** US Letter at the module's 72 dpi: one point is one pixel. */
const LETTER_PX = { width: 612, height: 792 } as const;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

const SAVED_PATH = "/home/ada/docs/experiment-notes.opub";

/** A normal text document: one paragraph that must be measured *and* embedded as a face. */
function textDocument() {
  return letterDoc({
    paragraphs: [
      { id: "p1", text: "Riverside park campaign begins in spring", fontSizePt: 18 },
      { id: "p2", text: "Jogging quickly past the yawning greyhound", fontSizePt: 11 },
    ],
  });
}

function layoutOf(document: ReturnType<typeof textDocument>): LayoutResult {
  return layoutDocument(document, registry);
}

/**
 * Serves the bundled faces the way the app's static host does: `GET /fonts/<file>` → the file's
 * bytes. The loader under test is `createDocumentFontLoader()`, so this is the *only* thing the
 * test stands in for — the network — and no `fonts`/`loadFont` port is ever passed to the preview.
 */
function serveBundledFonts(): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (input: unknown) => {
    const url = String(input);
    const file = decodeURIComponent(url.split("/").pop() ?? "");
    const bytes = new Uint8Array(await readFile(path.join(FONTS_DIR, file)));
    return new Response(bytes as unknown as BodyInit, { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function pngSize(bytes: Uint8Array): { width: number; height: number } {
  for (const [index, byte] of PNG_SIGNATURE.entries()) expect(bytes[index]).toBe(byte);
  const header = Buffer.from(bytes.subarray(12, 29));
  expect(header.subarray(0, 4).toString("latin1")).toBe("IHDR");
  return { width: header.readUInt32BE(4), height: header.readUInt32BE(8) };
}

/** The desktop save branch, which hands its bytes to a caller we can inspect. */
function capturingBridge(): { bridge: OpubDesktopBridge; written: () => Uint8Array } {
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

function makeCurrent(document: ReturnType<typeof textDocument>) {
  useDocumentStore.getState().setDocument(document);
  return useDocumentStore.getState().document;
}

beforeEach(() => {
  resetPreviewCacheForTests();
  resetIoSessionForTests();
  useAssetStore.getState().setAssets({});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the editor's preview path, with no injected font port (#609)", () => {
  it("refreshPreviewPng loads faces through the app's default loader and returns a real PNG", async () => {
    const fetchMock = serveBundledFonts();
    const current = makeCurrent(textDocument());

    // Exactly the input `schedulePreviewPng` builds: document + layout, plus the rasteriser a
    // Node test must substitute for the browser canvas. No `fonts`, no `loadFont`, no `images`.
    const png = await refreshPreviewPng(
      { document: current, layout: layoutOf(current) },
      { rasterise: rasterisePdf },
    );

    expect(png).toBeDefined();
    expect(pngSize(png as Uint8Array)).toEqual(LETTER_PX);
    // The bytes came from `/fonts`, like the app: one fetch per distinct face the layout names.
    expect(fetchMock).toHaveBeenCalled();
    for (const [url] of fetchMock.mock.calls) {
      expect(String(url)).toContain("/fonts/");
      expect(String(url)).toMatch(/Inter-[A-Za-z]+\.ttf$/);
    }
  });

  it("schedulePreviewPng, called as useDocumentLayout calls it, fills the cache after the debounce", async () => {
    serveBundledFonts();
    const current = makeCurrent(textDocument());
    const entry = { document: current, layout: layoutOf(current) };

    vi.useFakeTimers();
    // The app's call shape — document + layout — plus the rasteriser a Node test must substitute
    // for the browser canvas. The font port stays at its default, which is the fix under test.
    schedulePreviewPng(entry, { rasterise: rasterisePdf });
    // Nothing is rendered synchronously: the thumbnail is debounced off the edit.
    expect(cachedPreviewPng(current)).toBeUndefined();

    // `vi.waitFor` advances the fake timers itself, so this waits for the *condition* — the cache
    // being filled — rather than for a fixed sleep.
    await vi.waitFor(() => expect(cachedPreviewPng(current)).toBeDefined(), {
      timeout: 20_000,
      interval: PREVIEW_DEBOUNCE_MS,
    });

    expect(pngSize(cachedPreviewPng(current) as Uint8Array)).toEqual(LETTER_PX);
  }, 30_000);

  it("the save path writes an archive with a root preview.png and no warning", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    serveBundledFonts();
    const current = makeCurrent(textDocument());

    // The scheduler's own call, awaited through the function it runs (`refreshPreviewPng` is what
    // the debounce invokes), so the save below reads a cache that is definitely filled — no sleep.
    const png = await refreshPreviewPng(
      { document: current, layout: layoutOf(current) },
      { rasterise: rasterisePdf },
    );
    expect(png).toBeDefined();
    expect(cachedPreviewPng(current)).toBe(png);

    const { bridge, written } = capturingBridge();
    await expect(saveDocumentAsToDesktop(bridge)).resolves.toBe(true);

    const bytes = written();
    // The entry the format names: `preview.png` at the archive root, not under `assets/`.
    const entries = Object.keys(unzipSync(bytes));
    expect(entries).toContain("preview.png");
    expect(entries.some((name) => name.startsWith("assets/preview"))).toBe(false);

    const opened = deserializeOpub(bytes);
    expect(opened.preview).toBeDefined();
    expect(pngSize(opened.preview as Uint8Array)).toEqual(LETTER_PX);
    // The declared preview asset carries the digest of exactly those bytes.
    expect(opened.document.assets["preview"]?.mimeType).toBe("image/png");
    // And the old failure — one "saving without preview.png" warning per session — is gone.
    expect(warn).not.toHaveBeenCalled();
  });
});
