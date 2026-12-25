/**
 * Mail-merge record preview (#239).
 *
 * The preview is a second renderer of the same document: `RecordPreview` expands one CSV row and
 * lays it out with the editor's registry. Two things must hold for it to be worth looking at:
 *
 *   1. an image frame survives expansion and reaches the SVG model, because that is where
 *      `PageCanvas` gets the `assetId` whose URL it paints as `<image href>`;
 *   2. a layout failure shows an inline alert instead of taking the editor down with it.
 *
 * The first is proved on the real expanded record and its `layoutToSvgModel` output; the second at
 * the pure helper the component uses; a source contract keeps the component passing the asset URLs
 * it resolves into `PageCanvas`.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { parseDocument, type CsvTable, type Document } from "@opub/core";
import type { FontRegistry } from "@opub/templates";

import { layoutToSvgModel } from "../apps/web/src/canvas/model.js";
import { recordPreviewState } from "../apps/web/src/components/MailMergePanel.js";
import { createStarterDocument } from "../apps/web/src/state/starterDocument.js";
import { loadTestRegistry } from "../packages/layout/test/helpers.js";

const registry = await loadTestRegistry();
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const png = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  ),
);

const table: CsvTable = {
  headers: ["FirstName"],
  rows: [{ FirstName: "Ada" }],
};

/** A one-page document carrying a declared PNG asset and a visible image frame. */
function documentWithImage(): Document {
  const base = createStarterDocument({ pageCount: 1, title: "Merge Preview" });
  const page = base.pages[0]!;
  return parseDocument({
    ...base,
    assets: {
      "img-1": {
        id: "img-1",
        filename: "logo.png",
        mimeType: "image/png",
        widthPx: 1,
        heightPx: 1,
        sha256: createHash("sha256").update(png).digest("hex"),
      },
    },
    pages: [
      {
        ...page,
        objects: [
          ...page.objects,
          {
            id: "img-frame",
            type: "image",
            x: 100,
            y: 100,
            width: 120,
            height: 80,
            assetId: "img-1",
            fit: "contain",
          },
        ],
      },
    ],
  });
}

describe("recordPreviewState", () => {
  it("lays out the expanded record with its image asset and frame intact", () => {
    const state = recordPreviewState(documentWithImage(), table, 0, registry);

    expect(state.kind).toBe("ready");
    if (state.kind !== "ready") return;
    expect(state.record.document.assets["img-1"]?.mimeType).toBe("image/png");

    const model = layoutToSvgModel(state.record.document, state.layout);
    const image = model.pages[0]?.objects.find((object) => object.kind === "image");
    expect(image?.kind).toBe("image");
    expect(image?.kind === "image" ? image.assetId : null).toBe("img-1");
  });

  it("catches a layout failure and reports it instead of throwing", () => {
    const exploding = new Proxy(
      {},
      {
        get() {
          throw new Error("registry exploded");
        },
      },
    ) as FontRegistry;

    const state = recordPreviewState(documentWithImage(), table, 0, exploding);

    expect(state.kind).toBe("error");
    if (state.kind !== "error") return;
    expect(state.message).toContain("registry exploded");
  });
});

describe("MailMergePanel asset wiring", () => {
  it("resolves asset URLs and passes them to PageCanvas, with an inline alert on failure", () => {
    const source = readFileSync(
      path.join(root, "apps", "web", "src", "components", "MailMergePanel.tsx"),
      "utf8",
    );

    expect(source).toMatch(/useAssetUrls/);
    expect(source).toMatch(/assets=\{assets\}/);
    expect(source).toMatch(/role="alert"/);
    expect(source).toContain('data-testid="merge-preview-error"');
  });
});
