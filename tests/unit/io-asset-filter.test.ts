/**
 * Saving only the assets the document can carry (PR #60 review, blocker 2).
 *
 * The asset side-car is looser than the document: undoing an image paste or a `ReplaceImageAsset`
 * reverts `document.assets` but never the bytes in `useAssetStore`, and a rejected replace leaves
 * bytes behind too. `serializeOpub` refuses any byte stream no declaration can name
 * (`undeclared-asset-bytes`), so `saveDocument` used to fail forever after such an undo. These tests
 * drive the real stores and the real serializer — no browser, no download (there is no DOM here, so
 * `downloadBytes` is the documented no-op and the save's success is visible in the IO store).
 */
import {
  deserializeOpub,
  parseDocument,
  serializeOpub,
  sha256Hex,
  type Document,
} from "@opub/core";
import { beforeEach, describe, expect, it } from "vitest";

import {
  assetsForDocument,
  referencedAssetIds,
  useAssetStore,
} from "../../apps/web/src/io/assetStore.js";
import { resetIoSessionForTests, saveDocument, useIoStore } from "../../apps/web/src/io/session.js";
import { useDocumentStore } from "../../apps/web/src/state/documentStore.js";
import { createStarterDocument } from "../../apps/web/src/state/starterDocument.js";

const PHOTO = "asset_photo";
const STALE = "asset_stale";
const FONT = "asset_font";

/** A 1×1 RGBA PNG — the exporter and the container only care that the bytes are an image. */
const PNG_BYTES = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
    "base64",
  ),
);

/** Starter document plus one image frame that references `PHOTO`. */
function documentWithImage(): Document {
  const base = createStarterDocument();
  const page = base.pages[0]!;
  return parseDocument({
    ...base,
    assets: {
      [PHOTO]: {
        id: PHOTO,
        filename: "photo.png",
        mimeType: "image/png",
        widthPx: 1,
        heightPx: 1,
        sha256: sha256Hex(PNG_BYTES),
      },
    },
    pages: [
      {
        ...page,
        objects: [
          ...page.objects,
          {
            id: "photo-frame",
            type: "image",
            x: 100,
            y: 100,
            width: 120,
            height: 80,
            assetId: PHOTO,
            fit: "stretch",
          },
        ],
      },
    ],
  });
}

/** A document that declares a font asset nothing points at (an embedded face). */
function documentWithFont(): Document {
  const base = createStarterDocument();
  return parseDocument({
    ...base,
    assets: {
      [FONT]: {
        id: FONT,
        filename: "Brand.ttf",
        mimeType: "font/ttf",
        sha256: sha256Hex(new Uint8Array([1, 2, 3])),
      },
    },
  });
}

/** The side-car as it looks after an undone image edit: live bytes plus an orphan. */
function staleSideCar(): Record<string, Uint8Array> {
  return {
    [PHOTO]: PNG_BYTES,
    [STALE]: new Uint8Array([9, 9, 9]),
  };
}

beforeEach(() => {
  resetIoSessionForTests();
  useAssetStore.getState().clear();
  useDocumentStore.getState().setDocument(createStarterDocument());
});

describe("assetsForDocument", () => {
  it("keeps the bytes of assets the document declares and drops orphans", () => {
    const document = documentWithImage();
    const filtered = assetsForDocument(document, staleSideCar());

    expect(Object.keys(filtered)).toEqual([PHOTO]);
    expect(filtered[PHOTO]).toBe(PNG_BYTES);
  });

  it("keeps a declared asset nothing references, so the container is never missing bytes", () => {
    const document = documentWithFont();
    const filtered = assetsForDocument(document, {
      [FONT]: new Uint8Array([1, 2, 3]),
      [STALE]: new Uint8Array([9]),
    });

    expect(Object.keys(filtered)).toEqual([FONT]);
    expect(() =>
      serializeOpub({ document, assets: filtered, now: () => new Date(0) }),
    ).not.toThrow();
  });

  it("drops bytes for an asset that is referenced but not declared (the container cannot name it)", () => {
    const document = createStarterDocument();
    const filtered = assetsForDocument(document, { [PHOTO]: PNG_BYTES });
    expect(filtered).toEqual({});
  });

  it("collects image asset ids from pages and groups, master pages included", () => {
    const document = parseDocument({
      ...createStarterDocument(),
      masterPages: {
        master_1: {
          id: "master_1",
          name: "Master",
          objects: [
            {
              id: "master-photo",
              type: "image",
              x: 0,
              y: 0,
              width: 10,
              height: 10,
              assetId: "asset_master",
            },
          ],
        },
      },
      pages: [
        {
          id: "page-1",
          objects: [
            {
              id: "group-1",
              type: "group",
              x: 0,
              y: 0,
              width: 100,
              height: 100,
              children: [
                {
                  id: "nested-photo",
                  type: "image",
                  x: 0,
                  y: 0,
                  width: 10,
                  height: 10,
                  assetId: "asset_nested",
                },
              ],
            },
          ],
          guides: [],
        },
      ],
    });

    expect([...referencedAssetIds(document)].sort()).toEqual(["asset_master", "asset_nested"]);
  });
});

describe("saveDocument", () => {
  it("saves after an undone image edit instead of failing with undeclared-asset-bytes", () => {
    const document = documentWithImage();
    useDocumentStore.getState().setDocument(document);
    useAssetStore.getState().setAssets(staleSideCar());

    // Sanity: the unfiltered side-car is exactly the failure the review found.
    expect(() =>
      serializeOpub({ document, assets: staleSideCar(), now: () => new Date(0) }),
    ).toThrow(/undeclared-asset-bytes|does not declare/);

    // No DOM here, so `downloadBytes` reports "no download"; the serialization is what matters.
    saveDocument();

    const io = useIoStore.getState();
    expect(io.dialog).toBeNull();
    expect(io.lastSavedAtIso).not.toBeNull();
  });

  it("produces an archive that re-opens with only the document's own assets", () => {
    const document = documentWithImage();
    const bytes = serializeOpub({
      document,
      assets: assetsForDocument(document, staleSideCar()),
      now: () => new Date(0),
    });

    const opened = deserializeOpub(bytes);
    expect(Object.keys(opened.assets)).toEqual([PHOTO]);
    expect(opened.document.assets[PHOTO]?.sha256).toBe(sha256Hex(PNG_BYTES));
    expect(opened.document.pages[0]?.objects.some((object) => object.type === "image")).toBe(true);
  });
});
