/**
 * Native image and ZIP export saves (#463).
 *
 * `download.ts` decides *where* bytes that already exist land: the browser download, or — inside
 * the desktop shell — the native Save dialog this issue is about. These tests drive both branches
 * with a mocked `OpubDesktopBridge` (the injectable `window.opubDesktop` global that
 * `apps/desktop/frontend/bridge.js` defines) and a stubbed DOM, so the desktop-detected and
 * desktop-absent paths are proved without a Tauri window and without a browser:
 *
 *   - desktop: `saveImageAs`/`saveZipAs` is asked for a path, then `writeDocument` writes the
 *     bytes there; a cancelled dialog resolves `"cancelled"` and writes nothing;
 *   - web (no bridge, `isDesktop === false`, or a shell too old for the command): the existing
 *     `<a download>` path runs, which is what the Playwright lane exercises;
 *   - a multi-page image export prompts once per page, in order, each with that page's numbered
 *     name — and a cancel stops the loop without throwing.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { setDesktopBridgeForTests, type OpubDesktopBridge } from "../apps/web/src/io/desktop.js";
import {
  imageFormatForMimeType,
  saveImage,
  saveImageWithBridge,
  saveZip,
  saveZipWithBridge,
  type FileSaveOutcome,
} from "../apps/web/src/export/download.js";
import { buildRasterRequest, runRasterExport } from "../apps/web/src/export/raster.js";

const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47]);
const ZIP_BYTES = Uint8Array.from([0x50, 0x4b, 0x03, 0x04]);
const IMAGE_NAME = "quarterly-review-p1-150dpi.png";
const ZIP_NAME = "quarterly-review-merge.zip";

/**
 * A bridge with the shape `desktopBridge()` hands back, recording the suggested names it was
 * asked for and every write that crossed it.
 */
function mockedBridge(overrides: Partial<OpubDesktopBridge> = {}) {
  const written: { path: string; bytes: Uint8Array }[] = [];
  const suggestedImages: { name?: string; format?: string }[] = [];
  const suggestedZips: (string | undefined)[] = [];

  const bridge = {
    isDesktop: true,
    currentPath: null,
    open: async () => null,
    saveAs: async () => null,
    readDocument: async () => new Uint8Array(),
    saveImageAs: async (name?: string, format?: string) => {
      suggestedImages.push({ name, format });
      return "/docs/quarterly-review-p1-150dpi.png";
    },
    saveZipAs: async (name?: string) => {
      suggestedZips.push(name);
      return "/docs/quarterly-review-merge.zip";
    },
    writeDocument: async (path: string, bytes: Uint8Array) => {
      written.push({ path, bytes });
    },
    ...overrides,
  } as OpubDesktopBridge & {
    saveImageAs: (suggestedName?: string, format?: string) => Promise<string | null>;
    saveZipAs: (suggestedName?: string) => Promise<string | null>;
  };

  return { bridge, written, suggestedImages, suggestedZips };
}

/**
 * Replaces the DOM pieces `saveBlob` touches, so the browser fallback can be observed in Node.
 * Returns the downloads that were clicked.
 */
function stubBrowserDownload(): { href: string; download: string }[] {
  const clicks: { href: string; download: string }[] = [];
  vi.stubGlobal("document", {
    createElement: () => {
      const link: Record<string, unknown> = {
        href: "",
        download: "",
        rel: "",
        style: { display: "" },
        click: () => clicks.push({ href: String(link.href), download: String(link.download) }),
        remove: () => {},
      };
      return link;
    },
    body: { append: () => {} },
  });
  vi.stubGlobal("URL", {
    createObjectURL: () => "blob:opub-download",
    revokeObjectURL: () => {},
  });
  return clicks;
}

afterEach(() => {
  setDesktopBridgeForTests(null);
  vi.unstubAllGlobals();
});

describe("imageFormatForMimeType", () => {
  it("names the two formats the shell can filter for", () => {
    expect(imageFormatForMimeType("image/png")).toBe("png");
    expect(imageFormatForMimeType("image/jpeg")).toBe("jpg");
    // Case and padding are the caller's problem, not the dialog's.
    expect(imageFormatForMimeType(" IMAGE/PNG ")).toBe("png");
  });
});

describe("saveImageWithBridge — the native half", () => {
  it("asks for a path pre-filled with the page's name and writes the bytes there", async () => {
    const mock = mockedBridge();

    const outcome = await saveImageWithBridge(mock.bridge, PNG_BYTES, "image/png", IMAGE_NAME);

    expect(outcome).toBe<FileSaveOutcome>("saved");
    expect(mock.suggestedImages).toEqual([{ name: IMAGE_NAME, format: "png" }]);
    expect(mock.written).toEqual([
      { path: "/docs/quarterly-review-p1-150dpi.png", bytes: PNG_BYTES },
    ]);
  });

  it("writes nothing and reports 'cancelled' when the dialog is dismissed", async () => {
    const mock = mockedBridge({ saveImageAs: async () => null });

    const outcome = await saveImageWithBridge(mock.bridge, PNG_BYTES, "image/png", IMAGE_NAME);

    // A cancelled dialog is not a failure: it resolves, it does not throw, and no write happens.
    expect(outcome).toBe<FileSaveOutcome>("cancelled");
    expect(mock.written).toEqual([]);
  });

  it("rejects when the shell cannot write the file, leaving the error for the dialog", async () => {
    const mock = mockedBridge({
      writeDocument: async () => {
        throw new Error("could not write /docs/flyer.png: permission denied");
      },
    });

    await expect(
      saveImageWithBridge(mock.bridge, PNG_BYTES, "image/png", IMAGE_NAME),
    ).rejects.toThrow(/permission denied/);
  });
});

describe("saveImage — choosing the native path", () => {
  it("uses the native dialog when the page is the desktop app", async () => {
    const mock = mockedBridge();
    setDesktopBridgeForTests(mock.bridge);
    // No DOM stub here on purpose: falling through to `saveBlob` would throw in Node, so a clean
    // outcome with a recorded write proves the desktop path was taken.
    const clicks = stubBrowserDownload();

    await expect(saveImage(PNG_BYTES, "image/png", IMAGE_NAME)).resolves.toBe<FileSaveOutcome>(
      "saved",
    );
    expect(mock.written.map((entry) => entry.path)).toEqual([
      "/docs/quarterly-review-p1-150dpi.png",
    ]);
    expect(clicks).toEqual([]);
  });

  it("keeps the browser download on the web build (no desktop global)", async () => {
    const clicks = stubBrowserDownload();

    await expect(saveImage(PNG_BYTES, "image/png", IMAGE_NAME)).resolves.toBe<FileSaveOutcome>(
      "saved",
    );
    expect(clicks).toEqual([{ href: "blob:opub-download", download: IMAGE_NAME }]);
  });

  it("keeps the browser download for a bridge that is not the Tauri window", async () => {
    const mock = mockedBridge({ isDesktop: false });
    setDesktopBridgeForTests(mock.bridge);
    const clicks = stubBrowserDownload();

    await expect(saveImage(PNG_BYTES, "image/png", IMAGE_NAME)).resolves.toBe<FileSaveOutcome>(
      "saved",
    );
    // A browser preview that merely loaded `bridge.js` must not be mistaken for the shell.
    expect(mock.suggestedImages).toEqual([]);
    expect(clicks).toEqual([{ href: "blob:opub-download", download: IMAGE_NAME }]);
  });

  it("falls back to the download when the shell predates the image dialog", async () => {
    const mock = mockedBridge({ saveImageAs: undefined });
    setDesktopBridgeForTests(mock.bridge);
    const clicks = stubBrowserDownload();

    await expect(saveImage(PNG_BYTES, "image/png", IMAGE_NAME)).resolves.toBe<FileSaveOutcome>(
      "saved",
    );
    expect(mock.written).toEqual([]);
    expect(clicks).toHaveLength(1);
  });
});

describe("saveZip — the native archive dialog", () => {
  it("writes the archive to the path the dialog returned", async () => {
    const mock = mockedBridge();
    setDesktopBridgeForTests(mock.bridge);

    const outcome = await saveZipWithBridge(mock.bridge, ZIP_BYTES, ZIP_NAME);

    expect(outcome).toBe<FileSaveOutcome>("saved");
    expect(mock.suggestedZips).toEqual([ZIP_NAME]);
    expect(mock.written).toEqual([{ path: "/docs/quarterly-review-merge.zip", bytes: ZIP_BYTES }]);
  });

  it("reports a cancelled ZIP dialog without writing", async () => {
    const mock = mockedBridge({ saveZipAs: async () => null });
    setDesktopBridgeForTests(mock.bridge);
    const clicks = stubBrowserDownload();

    await expect(saveZip(ZIP_BYTES, ZIP_NAME)).resolves.toBe<FileSaveOutcome>("cancelled");
    expect(mock.written).toEqual([]);
    // A cancel is an answer, not a reason to silently download instead.
    expect(clicks).toEqual([]);
  });

  it("uses the browser download on the web build", async () => {
    const clicks = stubBrowserDownload();

    await expect(saveZip(ZIP_BYTES, ZIP_NAME)).resolves.toBe<FileSaveOutcome>("saved");
    expect(clicks).toEqual([{ href: "blob:opub-download", download: ZIP_NAME }]);
  });

  it("falls back to the download when the shell predates the archive dialog", async () => {
    const mock = mockedBridge({ saveZipAs: undefined });
    setDesktopBridgeForTests(mock.bridge);
    const clicks = stubBrowserDownload();

    await expect(saveZip(ZIP_BYTES, ZIP_NAME)).resolves.toBe<FileSaveOutcome>("saved");
    expect(mock.written).toEqual([]);
    expect(clicks).toEqual([{ href: "blob:opub-download", download: ZIP_NAME }]);
  });
});

describe("a multi-page image export on desktop", () => {
  function request(pageIndices: readonly number[]) {
    return buildRasterRequest({
      format: "png",
      dpi: 150,
      pageIndices,
      title: "Quarterly Review",
      widthPt: 612,
      heightPt: 792,
    });
  }

  /** The pages the fake engine returns, one per requested page, in order. */
  function pages(count: number) {
    return Array.from({ length: count }, (_, index) => ({
      pageIndex: index,
      bytes: new Uint8Array([index]),
      widthPx: 10,
      heightPx: 20,
    }));
  }

  it("prompts once per page, in order, with numbered default names", async () => {
    const mock = mockedBridge();
    setDesktopBridgeForTests(mock.bridge);
    const stages: string[] = [];

    const result = await runRasterExport({
      request: request([0, 1, 2]),
      producePdf: async () => Uint8Array.from([1]),
      rasterise: async () => pages(3),
      onProgress: (progress) => stages.push(progress.stage),
    });

    // One dialog per page, each pre-filled with that page's own name — never one batch prompt and
    // never three identical suggestions.
    expect(mock.suggestedImages).toEqual([
      { name: "quarterly-review-p1-150dpi.png", format: "png" },
      { name: "quarterly-review-p2-150dpi.png", format: "png" },
      { name: "quarterly-review-p3-150dpi.png", format: "png" },
    ]);
    expect(mock.written).toHaveLength(3);
    expect(stages).toEqual(["rendering", "rasterising", "saving", "done"]);
    expect(result).toMatchObject({ saved: 3, cancelled: false });
  });

  it("stops at the cancelled page without throwing and keeps what was written", async () => {
    let asked = 0;
    const mock = mockedBridge({
      // Cancel on the second page: the third must not be prompted for at all.
      saveImageAs: async () => {
        asked += 1;
        return asked === 2 ? null : `/docs/page-${asked}.png`;
      },
    });
    setDesktopBridgeForTests(mock.bridge);
    const stages: string[] = [];

    const result = await runRasterExport({
      request: request([0, 1, 2]),
      producePdf: async () => Uint8Array.from([1]),
      rasterise: async () => pages(3),
      onProgress: (progress) => stages.push(progress.stage),
    });

    expect(asked).toBe(2);
    expect(mock.written).toHaveLength(1);
    expect(result).toMatchObject({ saved: 1, cancelled: true });
    // No "done" line: the run did not save every page, and saying so would be a lie.
    expect(stages).toEqual(["rendering", "rasterising", "saving", "saving"]);
  });
});
