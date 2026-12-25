/**
 * SVG assets inside an `.opub-template` (issue #502).
 *
 * A template file is untrusted input: it comes from another machine, and the container validates
 * ZIP limits, schema, invariants and every asset's sha256 but has no opinion on what an
 * `image/svg+xml` asset *contains*. Two gates are pinned here, in the order a person meets them:
 *
 *   - `importTemplateFile` refuses the file with `unsafe-template-asset`, exactly as
 *     `readImageAsset` refuses an uploaded unsafe SVG — the bytes never reach storage;
 *   - `previewAssetUrls` (what `TemplatePicker`'s card renders through) mints no `blob:` URL for an
 *     unsafe SVG, so a template that reached storage by another route (an older build, a record
 *     written before this gate) paints nothing instead of handing the bytes to the engine.
 *
 * The four refusal shapes the security review named are covered — `<script>`, `<foreignObject>`, an
 * `on*` handler and `<style>` — plus a mixed asset set proving a raster in the same file still
 * previews.
 */
import {
  OpubError,
  deserializeOpubTemplate,
  parseDocument,
  serializeOpubTemplate,
  sha256Hex,
  templateDocument,
  templatePayloadFromDocument,
  type Document,
} from "@opub/core";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createStarterDocument } from "../../apps/web/src/state/starterDocument.js";
import { createCustomTemplateRecord } from "../../apps/web/src/templates/customTemplates.js";
import { importTemplateFile } from "../../apps/web/src/templates/portableTemplates.js";
import { previewAssetUrls } from "../../apps/web/src/templates/previewAssets.js";

const FIXED_TIME = new Date("2026-12-25T12:00:00.000Z");

const SVG_ASSET = "asset_logo";
const PNG_ASSET = "asset_photo";

/** A 1×1 RGBA PNG — the container only cares that the bytes are an image. */
const PNG_BYTES = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
    "base64",
  ),
);

function svgOf(body: string, attributes = ""): Uint8Array {
  return new TextEncoder().encode(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"${attributes}>${body}</svg>`,
  );
}

/** The four hostile shapes the security review called out, one payload each. */
const UNSAFE_SVGS: ReadonlyArray<{ readonly name: string; readonly bytes: Uint8Array }> = [
  { name: "<script>", bytes: svgOf("<script>alert(1)</script>") },
  { name: "<foreignObject>", bytes: svgOf("<foreignObject><div/></foreignObject>") },
  { name: "onload", bytes: svgOf("<rect onload='alert(1)'/>") },
  { name: "<style>", bytes: svgOf("<style>*{fill:url(http://evil.test/x)}</style>") },
];

/** A starter document declaring `assets` plus one image frame pointing at `SVG_ASSET`. */
function documentWith(assets: Readonly<Record<string, Uint8Array>>): Document {
  const base = createStarterDocument({ title: "Unsafe template" });
  const page = base.pages[0]!;
  const entries: Record<string, unknown> = {};
  for (const [assetId, bytes] of Object.entries(assets)) {
    const svg = assetId === SVG_ASSET;
    entries[assetId] = {
      id: assetId,
      filename: svg ? "logo.svg" : "photo.png",
      mimeType: svg ? "image/svg+xml" : "image/png",
      sha256: sha256Hex(bytes),
      ...(svg ? { widthPx: 10, heightPx: 10 } : { widthPx: 1, heightPx: 1 }),
    };
  }
  return parseDocument({
    ...base,
    assets: entries,
    pages: [
      {
        ...page,
        objects: [
          ...page.objects,
          {
            id: "logo-frame",
            type: "image",
            x: 100,
            y: 100,
            width: 120,
            height: 80,
            assetId: SVG_ASSET,
            fit: "stretch",
          },
        ],
      },
    ],
  });
}

/** A real `.opub-template` file carrying `assets`, written by the production serializer. */
function templateFile(assets: Readonly<Record<string, Uint8Array>>): Uint8Array {
  return serializeOpubTemplate({
    payload: templatePayloadFromDocument(documentWith(assets)),
    name: "Unsafe template",
    description: "carries an image",
    assets,
    appVersion: "0.0.0-test",
    now: () => FIXED_TIME,
  });
}

/** `document.assets` as the picker hands it to {@link previewAssetUrls}. */
function mimeById(document: Document): Record<string, string | undefined> {
  const mime: Record<string, string | undefined> = {};
  for (const [assetId, entry] of Object.entries(document.assets)) mime[assetId] = entry.mimeType;
  return mime;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("`.opub-template` import refuses an unsafe SVG asset", () => {
  it.each(UNSAFE_SVGS)(
    "rejects a template whose SVG contains $name",
    ({ bytes }: { bytes: Uint8Array }) => {
      const file = templateFile({ [SVG_ASSET]: bytes });

      // The container alone accepts it: this is the hole, not a claim about the sanitizer.
      expect(() => deserializeOpubTemplate(file)).not.toThrow();

      let thrown: unknown;
      try {
        importTemplateFile(file, { id: "tpl_unsafe", now: () => FIXED_TIME });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(OpubError);
      expect((thrown as OpubError).code).toBe("unsafe-template-asset");
      // The dialog's details block names the asset that was refused, not just the file.
      expect((thrown as OpubError).message).toContain("logo.svg");
    },
  );

  it("still imports a template whose SVG is inert", () => {
    const record = importTemplateFile(
      templateFile({ [SVG_ASSET]: svgOf("<rect width='5' height='5'/>") }),
      { id: "tpl_safe", now: () => FIXED_TIME },
    );
    expect(record.assets[SVG_ASSET]).toBeDefined();
  });
});

describe("template preview mints no `blob:` URL for an unsafe SVG", () => {
  it.each(UNSAFE_SVGS)("skips the asset whose SVG contains $name", ({ bytes }) => {
    // Rebuild a record the way the picker holds one, bypassing the new import gate: this is the
    // "it is already in storage" case the preview-level check exists for.
    const document = documentWith({ [SVG_ASSET]: bytes });
    const { payload, manifest } = deserializeOpubTemplate(templateFile({ [SVG_ASSET]: bytes }));
    const record = createCustomTemplateRecord(
      templateDocument(payload, manifest, { id: "tpl_stored" }),
      { [SVG_ASSET]: bytes },
      { id: "tpl_stored", name: "Stored", now: () => FIXED_TIME },
    );
    // The stored record is accepted as-is (an older build wrote it); only the preview refuses it.
    expect(record.document.assets[SVG_ASSET]?.mimeType).toBe("image/svg+xml");
    expect(document.assets[SVG_ASSET]?.mimeType).toBe("image/svg+xml");

    const mint = vi.spyOn(URL, "createObjectURL");
    const urls = previewAssetUrls(mimeById(record.document), record.assets);

    expect(urls).toEqual({});
    expect(Object.values(urls).some((url) => url.startsWith("blob:"))).toBe(false);
    expect(mint).not.toHaveBeenCalled();
  });

  it("previews a safe SVG and keeps a raster next to a refused one", () => {
    const safeSvg = svgOf("<rect width='5' height='5'/>");
    const unsafeSvg = svgOf("<script>alert(1)</script>");
    const assets = { [SVG_ASSET]: unsafeSvg, [PNG_ASSET]: PNG_BYTES };
    const { payload, manifest } = deserializeOpubTemplate(templateFile(assets));
    const record = createCustomTemplateRecord(
      templateDocument(payload, manifest, { id: "tpl_mixed" }),
      assets,
      { id: "tpl_mixed", name: "Mixed", now: () => FIXED_TIME },
    );

    const urls = previewAssetUrls(mimeById(record.document), { [PNG_ASSET]: PNG_BYTES });
    expect(Object.keys(urls)).toEqual([PNG_ASSET]);
    expect(urls[PNG_ASSET]?.startsWith("blob:")).toBe(true);
    for (const url of Object.values(urls)) URL.revokeObjectURL(url);

    // And the same document with the unsafe SVG added still previews only the raster.
    const mixed = previewAssetUrls(mimeById(record.document), {
      [SVG_ASSET]: unsafeSvg,
      [PNG_ASSET]: PNG_BYTES,
    });
    expect(Object.keys(mixed)).toEqual([PNG_ASSET]);
    for (const url of Object.values(mixed)) URL.revokeObjectURL(url);

    // Control: an inert SVG is not skipped.
    const safe = previewAssetUrls(mimeById(record.document), { [SVG_ASSET]: safeSvg });
    expect(Object.keys(safe)).toEqual([SVG_ASSET]);
    for (const url of Object.values(safe)) URL.revokeObjectURL(url);
  });
});
