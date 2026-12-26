/**
 * Typed font-asset commands (issue #477, M8.1 custom local font import).
 *
 * `AddFontAsset` / `RemoveFontAsset` are the *only* way a font binary's declaration reaches
 * `document.assets`. The properties asserted here are the architecture's, not the module's:
 *
 *   - every mutation goes through `applyCommand` and yields Immer patches whose inverse restores
 *     the exact starting JSON (execute-then-undo is the identity);
 *   - the resulting document satisfies `validateDocument`;
 *   - only `font/ttf` and `font/otf` can be declared or dropped through these commands, so the
 *     font path can never smuggle an image (or an arbitrary mime type) into `document.assets`;
 *   - a taken id is refused rather than silently overwritten, and two imports stay two undo steps.
 *
 * Nothing here parses or measures a font: `packages/core` has no font authority, and the byte-level
 * validation lives in `apps/web/src/io/fontAsset.ts` (`readFontAsset`) plus the templates
 * `FontRegistry`.
 */
import { applyPatches } from "immer";
import { describe, expect, it } from "vitest";
import {
  applyCommand,
  CommandError,
  DocumentStore,
  parseDocument,
  validateDocument,
  type AssetEntry,
  type Command,
  type CommandErrorCode,
  type Document,
} from "@opub/core";

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

function baseDoc(overrides: Record<string, unknown> = {}): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "doc-1",
    title: "Fonts",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
    },
    stories: {},
    pages: [{ id: "page-1", objects: [] }],
    ...overrides,
  });
}

/** Deterministic lowercase hex sha256 for an asset entry (the schema checks the shape). */
function digest(seed: string): string {
  return seed.repeat(64).slice(0, 64).toLowerCase();
}

function fontAsset(id = "asset_a1b2c3d4e5f6a7b8", mimeType: "font/ttf" | "font/otf" = "font/ttf") {
  return {
    id,
    filename: mimeType === "font/ttf" ? "Inter-Regular.ttf" : "SourceSerif.otf",
    mimeType,
    sha256: digest("a1"),
  } satisfies AssetEntry;
}

function imageAsset(id = "asset_0011223344556677"): AssetEntry {
  return {
    id,
    filename: "logo.png",
    mimeType: "image/png",
    sha256: digest("c3"),
    widthPx: 10,
    heightPx: 10,
  };
}

function expectCommandError(code: CommandErrorCode, attempt: () => unknown): void {
  let thrown: unknown;
  try {
    attempt();
  } catch (error) {
    thrown = error;
  }
  expect(thrown, `expected a CommandError with code "${code}"`).toBeInstanceOf(CommandError);
  expect((thrown as CommandError).code).toBe(code);
}

/** Asserts the document is invariant-valid and that undo restores the exact starting JSON. */
function expectUndoIdentity(start: Document, command: Command): Document {
  const result = applyCommand(start, command);
  expect(validateDocument(result.document), JSON.stringify(command)).toEqual([]);
  expect(applyPatches(result.document, result.inversePatches)).toEqual(start);
  return result.document;
}

// ---------------------------------------------------------------------------------------------
// AddFontAsset
// ---------------------------------------------------------------------------------------------

describe("AddFontAsset", () => {
  it("declares the font and its metadata without touching anything else", () => {
    const start = baseDoc({ assets: { [imageAsset().id]: imageAsset() } });
    const document = expectUndoIdentity(start, { type: "AddFontAsset", asset: fontAsset() });

    expect(document.assets[fontAsset().id]).toEqual(fontAsset());
    // The image that was already declared is untouched, and no page object was created for a font.
    expect(document.assets[imageAsset().id]).toEqual(imageAsset());
    expect(Object.keys(document.assets).sort()).toEqual([fontAsset().id, imageAsset().id].sort());
    expect(document.pages[0]!.objects).toEqual([]);
    expect(document.stories).toEqual({});
  });

  it("accepts an OpenType/CFF face as well as TrueType", () => {
    const asset = fontAsset("asset_ffeeddccbbaa0099", "font/otf");
    const document = expectUndoIdentity(baseDoc(), { type: "AddFontAsset", asset });
    expect(document.assets[asset.id]?.mimeType).toBe("font/otf");
  });

  it("refuses an image asset so the font path cannot smuggle a non-font in", () => {
    const start = baseDoc();
    expectCommandError("invalid-asset", () =>
      applyCommand(start, {
        type: "AddFontAsset",
        asset: imageAsset() as unknown as AssetEntry,
      }),
    );
    // The refusal happens before the mutation: nothing was written.
    expect(start.assets).toEqual({});
  });

  it("refuses an entry that does not satisfy AssetEntrySchema", () => {
    const start = baseDoc();
    expectCommandError("invalid-asset", () =>
      applyCommand(start, {
        type: "AddFontAsset",
        asset: { ...fontAsset(), sha256: "not-a-digest" } as unknown as AssetEntry,
      }),
    );
    expect(start.assets).toEqual({});
  });

  it("refuses an id that is already declared instead of overwriting its digest", () => {
    const asset = fontAsset();
    const start = baseDoc({ assets: { [asset.id]: asset } });
    expectCommandError("asset-exists", () =>
      applyCommand(start, {
        type: "AddFontAsset",
        // Same id, different bytes: the previous declaration must survive intact.
        asset: { ...asset, filename: "Other.ttf", sha256: digest("b2") },
      }),
    );
    expect(start.assets[asset.id]).toEqual(asset);
  });

  it("is not coalesced: two imports are two undo steps", () => {
    const start = baseDoc();
    const first = fontAsset("asset_1111111111111111");
    const second = fontAsset("asset_2222222222222222", "font/otf");
    const store = new DocumentStore({ initialDocument: start, coalesceWindowMs: 60_000 });

    store.execute({ type: "AddFontAsset", asset: first });
    store.execute({ type: "AddFontAsset", asset: second });
    expect(store.historySize).toBe(2);
    expect(Object.keys(store.getDocument().assets).sort()).toEqual([first.id, second.id].sort());

    store.undo();
    expect(Object.keys(store.getDocument().assets)).toEqual([first.id]);
    store.undo();
    expect(store.getDocument()).toEqual(start);
    expect(store.canUndo).toBe(false);
  });

  it("redoes after undo, restoring the same declaration", () => {
    const start = baseDoc();
    const store = new DocumentStore({ initialDocument: start });
    const asset = fontAsset();

    store.execute({ type: "AddFontAsset", asset });
    const after = store.getDocument();
    store.undo();
    expect(store.getDocument()).toEqual(start);
    store.redo();
    expect(store.getDocument()).toEqual(after);
    expect(store.getDocument().assets[asset.id]).toEqual(asset);
  });
});

// ---------------------------------------------------------------------------------------------
// RemoveFontAsset
// ---------------------------------------------------------------------------------------------

describe("RemoveFontAsset", () => {
  it("drops the declaration and undo restores it exactly", () => {
    const asset = fontAsset();
    const start = baseDoc({ assets: { [asset.id]: asset } });
    const document = expectUndoIdentity(start, { type: "RemoveFontAsset", assetId: asset.id });

    expect(document.assets).toEqual({});
    // Nothing else in the document was rewritten by removing an asset.
    expect(document.pages).toEqual(start.pages);
    expect(document.stories).toEqual(start.stories);
  });

  it("leaves image assets declared", () => {
    const asset = fontAsset();
    const start = baseDoc({ assets: { [asset.id]: asset, [imageAsset().id]: imageAsset() } });
    const document = expectUndoIdentity(start, { type: "RemoveFontAsset", assetId: asset.id });

    expect(document.assets).toEqual({ [imageAsset().id]: imageAsset() });
  });

  it("refuses an id that is not declared", () => {
    const start = baseDoc();
    expectCommandError("missing-asset", () =>
      applyCommand(start, { type: "RemoveFontAsset", assetId: "asset_" + "deadbeefdeadbeef" }),
    );
    expect(start.assets).toEqual({});
  });

  it("refuses to remove an image asset through the font command", () => {
    const image = imageAsset();
    const start = baseDoc({ assets: { [image.id]: image } });
    expectCommandError("invalid-asset", () =>
      applyCommand(start, { type: "RemoveFontAsset", assetId: image.id }),
    );
    expect(start.assets[image.id]).toEqual(image);
  });

  it("round-trips add → remove back to the starting document", () => {
    const start = baseDoc();
    const asset = fontAsset();
    const store = new DocumentStore({ initialDocument: start });

    store.execute({ type: "AddFontAsset", asset });
    store.execute({ type: "RemoveFontAsset", assetId: asset.id });
    expect(store.getDocument().assets).toEqual({});
    expect(store.historySize).toBe(2);

    store.undo();
    expect(store.getDocument().assets[asset.id]).toEqual(asset);
    store.undo();
    expect(store.getDocument()).toEqual(start);
  });
});
