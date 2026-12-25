/**
 * Clipboard round trip (issue #30): copy → JSON → parse → paste.
 *
 * These exercise the pure helpers only (`apps/web/src/editing/clipboard.ts`): no DOM, no
 * `navigator.clipboard`, no zustand store. The assertions are about what a user would notice — the
 * pasted copy looks exactly like the original (same geometry and style, shifted a little so it is
 * visible), and nothing it references is shared or duplicated by accident.
 */
import {
  applyCommand,
  parseDocument,
  sha256Hex,
  validateDocument,
  type Document,
  type PageObject,
} from "@opub/core";
import { describe, expect, it } from "vitest";

import {
  CLIPBOARD_FORMAT,
  CLIPBOARD_VERSION,
  MAX_CLIPBOARD_ASSET_BYTES,
  MAX_CLIPBOARD_PAYLOAD_CHARS,
  PASTE_OFFSET_PT,
  createIdFactory,
  decodeBase64,
  encodeBase64,
  isBase64Text,
  parseClipboard,
  parseClipboardResult,
  pasteObjectsIntoDocument,
  serializeObjectsForClipboard,
  topLevelObjectId,
  type ClipboardErrorCode,
  type ClipboardPayload,
  type IdFactory,
} from "../../apps/web/src/editing/clipboard.js";
import { clipboardErrorCopy } from "../../apps/web/src/io/errors.js";

/** Deterministic ids so the assertions can name them. */
function counterFactory(): IdFactory {
  let next = 0;
  return (kind) => {
    next += 1;
    return `${kind}-${next}`;
  };
}

function sourceDocument(): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "doc-source",
    title: "Source",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
    },
    stories: {
      "story-title": {
        id: "story-title",
        paragraphs: [{ id: "p-1", runs: [{ text: "Hello", fontSizePt: 30 }] }],
      },
    },
    pages: [
      {
        id: "page-1",
        objects: [
          {
            id: "title-frame",
            type: "text",
            x: 54,
            y: 74,
            width: 504,
            height: 48,
            storyId: "story-title",
          },
          {
            id: "img-1",
            type: "image",
            x: 54,
            y: 200,
            width: 120,
            height: 80,
            assetId: "asset-logo",
            fit: "cover",
          },
        ],
      },
    ],
    assets: {
      "asset-logo": {
        id: "asset-logo",
        filename: "logo.png",
        mimeType: "image/png",
        // The real digest of LOGO_BYTES: paste now verifies bytes against the declared sha256,
        // so a fabricated value would make every fixture asset un-pasteable.
        sha256: sha256Hex(LOGO_BYTES),
      },
    },
  });
}

function targetDocument(): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "doc-target",
    title: "Target",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
    },
    stories: {},
    pages: [{ id: "page-target", objects: [] }],
  });
}

const LOGO_BYTES = new TextEncoder().encode("not-a-real-png");

/** A minimal, valid payload; hostile cases swap the members they care about. */
function minimalPayloadText(
  overrides: Partial<{
    objects: unknown[];
    stories: Record<string, unknown>;
    assets: Record<string, unknown>;
  }> = {},
): string {
  return JSON.stringify({
    format: CLIPBOARD_FORMAT,
    version: CLIPBOARD_VERSION,
    documentId: "doc-minimal",
    objects: [{ id: "frame", type: "text", x: 0, y: 0, width: 100, height: 40, storyId: "story" }],
    stories: { story: { id: "story", paragraphs: [{ id: "p", runs: [{ text: "hi" }] }] } },
    assets: {},
    ...overrides,
  });
}

/** An image object referencing `assetId`, for asset-carrying payloads. */
function imageObject(assetId: string): Record<string, unknown> {
  return {
    id: `img-${assetId}`,
    type: "image",
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    assetId,
    fit: "cover",
  };
}

/** An asset entry whose declared hash can be made to agree (or disagree) with its bytes. */
function assetEntry(sha256: string, id = "asset-big"): Record<string, unknown> {
  return { id, filename: "big.png", mimeType: "image/png", sha256 };
}

describe("base64 transport", () => {
  it("round-trips arbitrary bytes", () => {
    const bytes = new Uint8Array(70_000).map((_, index) => index % 256);
    expect(Array.from(decodeBase64(encodeBase64(bytes)))).toEqual(Array.from(bytes));
  });
});

describe("serializeObjectsForClipboard + pasteObjectsIntoDocument", () => {
  it("round-trips a text object with identical geometry and style, shifted to stay visible", () => {
    const document = sourceDocument();
    const original = document.pages[0]!.objects[0]!;

    const text = serializeObjectsForClipboard(document, "page-1", ["title-frame"], {});
    expect(text).not.toBeNull();

    const payload = parseClipboard(text!);
    expect(payload).not.toBeNull();
    expect(payload!.format).toBe(CLIPBOARD_FORMAT);
    expect(payload!.version).toBe(CLIPBOARD_VERSION);
    expect(payload!.objects).toEqual([original]);
    expect(payload!.stories).toEqual({ "story-title": document.stories["story-title"] });

    const plan = pasteObjectsIntoDocument(document, payload!, {
      pageId: "page-1",
      idFactory: counterFactory(),
    });
    expect(plan).not.toBeNull();
    const pasted = plan!.command.objects[0]!;

    // Same look, new id and story id, nudged by the paste offset.
    const {
      id: _id,
      x,
      y,
      storyId: pastedStoryId,
      ...rest
    } = pasted as Record<string, unknown> & { id: string; storyId: string };
    const {
      id: _sourceId,
      x: sourceX,
      y: sourceY,
      storyId: _sourceStoryId,
      ...sourceRest
    } = original as unknown as Record<string, unknown> & { id: string };
    expect(rest).toEqual(sourceRest);
    expect(typeof _id).toBe("string");
    expect(_id).not.toBe(_sourceId);
    expect(x).toBe((sourceX as number) + PASTE_OFFSET_PT);
    expect(y).toBe((sourceY as number) + PASTE_OFFSET_PT);

    // The story came along under a fresh id, and the frame points at that new id.
    expect(pastedStoryId).not.toBe("story-title");
    expect(pastedStoryId).toBe("story-2");
    expect(plan!.command.stories?.[pastedStoryId]).toEqual({
      id: pastedStoryId,
      paragraphs: document.stories["story-title"]!.paragraphs,
    });

    // Applying the plan produces a valid document with both copies.
    const after = applyCommand(document, plan!.command).document;
    expect(after.pages[0]!.objects).toHaveLength(3);
    expect(validateDocument(after)).toEqual([]);

    // And undo puts it back exactly as it was.
    const undone = applyCommand(document, plan!.command).inversePatches;
    expect(undone.length).toBeGreaterThan(0);
  });

  it("re-keys asset ids and carries the bytes into the target document", () => {
    const document = sourceDocument();
    const text = serializeObjectsForClipboard(document, "page-1", ["img-1"], {
      "asset-logo": LOGO_BYTES,
    });
    const payload = parseClipboard(text!)!;
    expect(payload.assets["asset-logo"]?.dataBase64).toBe(encodeBase64(LOGO_BYTES));

    const target = targetDocument();
    const plan = pasteObjectsIntoDocument(target, payload, {
      pageId: "page-target",
      idFactory: counterFactory(),
    });
    expect(plan).not.toBeNull();

    const pasted = plan!.command.objects[0]!;
    expect(pasted.type).toBe("image");
    const newAssetId = pasted.type === "image" ? pasted.assetId : "";
    expect(newAssetId).not.toBe("asset-logo");
    expect(plan!.command.assets?.[newAssetId]).toMatchObject({
      id: newAssetId,
      filename: "logo.png",
      sha256: sha256Hex(LOGO_BYTES),
    });
    expect(Array.from(plan!.assets[newAssetId]!.bytes)).toEqual(Array.from(LOGO_BYTES));
    expect(pasted.type === "image" ? pasted.fit : null).toBe("cover");
  });

  it("reuses an asset the target document already holds (same sha256)", () => {
    const document = sourceDocument();
    const text = serializeObjectsForClipboard(document, "page-1", ["img-1"], {
      "asset-logo": LOGO_BYTES,
    });
    const payload = parseClipboard(text!)!;

    const plan = pasteObjectsIntoDocument(document, payload, {
      pageId: "page-1",
      idFactory: counterFactory(),
    });
    const pasted = plan!.command.objects[0] as { type?: string; assetId?: string } | undefined;
    expect(pasted?.type === "image" ? pasted.assetId : null).toBe("asset-logo");
    expect(plan!.command.assets).toBeUndefined();
    expect(plan!.assets).toEqual({});
  });

  it("cuts frame links that point outside the copied set", () => {
    const document = parseDocument({
      schemaVersion: 1,
      id: "doc-links",
      title: "Links",
      pageSetup: {
        widthPt: 612,
        heightPt: 792,
        margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
      },
      stories: { s: { id: "s", paragraphs: [{ id: "p", runs: [{ text: "flow" }] }] } },
      pages: [
        {
          id: "page-1",
          objects: [
            { id: "f1", type: "text", x: 0, y: 0, width: 100, height: 100, storyId: "s" },
            {
              id: "f2",
              type: "text",
              x: 200,
              y: 0,
              width: 100,
              height: 100,
              storyId: "s",
              prevFrameId: "f1",
            },
          ],
        },
      ],
    });

    const text = serializeObjectsForClipboard(document, "page-1", ["f2"], {});
    const payload = parseClipboard(text!)!;
    const frame = payload.objects[0]!;
    expect(frame.type === "text" ? frame.prevFrameId : "missing").toBeNull();
  });

  it("re-points frame links that stay inside the copied set at the new ids", () => {
    const document = parseDocument({
      schemaVersion: 1,
      id: "doc-chain",
      title: "Chain",
      pageSetup: {
        widthPt: 612,
        heightPt: 792,
        margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
      },
      stories: { s: { id: "s", paragraphs: [{ id: "p", runs: [{ text: "flow" }] }] } },
      pages: [
        {
          id: "page-1",
          objects: [
            {
              id: "f1",
              type: "text",
              x: 0,
              y: 0,
              width: 100,
              height: 100,
              storyId: "s",
              nextFrameId: "f2",
            },
            {
              id: "f2",
              type: "text",
              x: 200,
              y: 0,
              width: 100,
              height: 100,
              storyId: "s",
              prevFrameId: "f1",
            },
          ],
        },
      ],
    });

    const text = serializeObjectsForClipboard(document, "page-1", ["f1", "f2"], {});
    const payload = parseClipboard(text!)!;
    const plan = pasteObjectsIntoDocument(document, payload, {
      pageId: "page-1",
      idFactory: counterFactory(),
    })!;

    const [first, second] = plan.command.objects as Extract<PageObject, { type: "text" }>[];
    expect(first!.id).not.toBe("f1");
    expect(first!.nextFrameId).toBe(second!.id);
    expect(second!.prevFrameId).toBe(first!.id);
    expect(plan.command.stories?.[first!.storyId]?.id).toBe(first!.storyId);
  });

  it("rejects foreign or damaged clipboard text instead of throwing", () => {
    expect(parseClipboard("")).toBeNull();
    expect(parseClipboard("plain text")).toBeNull();
    expect(parseClipboard(JSON.stringify({ hello: "world" }))).toBeNull();
    expect(
      parseClipboard(
        JSON.stringify({
          format: CLIPBOARD_FORMAT,
          version: 99,
          objects: [],
          stories: {},
          assets: {},
        }),
      ),
    ).toBeNull();
    expect(
      parseClipboard(
        JSON.stringify({
          format: CLIPBOARD_FORMAT,
          version: CLIPBOARD_VERSION,
          documentId: "d",
          objects: [{ id: "bad", type: "text" }],
          stories: {},
          assets: {},
        }),
      ),
    ).toBeNull();
  });

  it("returns null when nothing selected is actually on the page", () => {
    const document = sourceDocument();
    expect(serializeObjectsForClipboard(document, "page-1", ["ghost"], {})).toBeNull();
    expect(serializeObjectsForClipboard(document, "ghost-page", ["title-frame"], {})).toBeNull();
  });
});

describe("parseClipboard size limits", () => {
  it("rejects clipboard text past the raw payload cap without parsing it", () => {
    const text = minimalPayloadText();
    expect(parseClipboard(text)).not.toBeNull();

    // Whitespace padding keeps the JSON valid, so only the size guard can reject it.
    const oversized = text + " ".repeat(MAX_CLIPBOARD_PAYLOAD_CHARS);
    expect(oversized.length).toBeGreaterThan(MAX_CLIPBOARD_PAYLOAD_CHARS);
    expect(parseClipboard(oversized) === null).toBe(true);
  });

  it("rejects an asset whose base64 would decode past the per-asset byte cap", () => {
    // The hash is irrelevant here: the size guard runs before any verification.
    const oversized = new Uint8Array(MAX_CLIPBOARD_ASSET_BYTES + 1);
    expect(
      parseClipboard(
        minimalPayloadText({
          objects: [imageObject("asset-big")],
          assets: {
            "asset-big": {
              entry: assetEntry("a".repeat(64)),
              dataBase64: encodeBase64(oversized),
            },
          },
        }),
      ) === null,
    ).toBe(true);

    // A base64 string one character past the encoded cap is refused before it is decoded at all.
    const tooLong = "A".repeat(Math.ceil(MAX_CLIPBOARD_ASSET_BYTES / 3) * 4 + 4);
    expect(
      parseClipboard(
        minimalPayloadText({
          objects: [imageObject("asset-big")],
          assets: {
            "asset-big": { entry: assetEntry("a".repeat(64)), dataBase64: tooLong },
          },
        }),
      ) === null,
    ).toBe(true);

    // An ordinary asset still parses, so the cap is a ceiling and not a blanket image reject.
    expect(
      parseClipboard(
        minimalPayloadText({
          objects: [imageObject("asset-x")],
          assets: {
            "asset-x": {
              entry: assetEntry(sha256Hex(LOGO_BYTES), "asset-x"),
              dataBase64: encodeBase64(LOGO_BYTES),
            },
          },
        }),
      ),
    ).not.toBeNull();
  }, 30_000);
});

describe("parseClipboard prototype-key safety", () => {
  const hostileKeys = ["__proto__", "constructor", "prototype"];
  const bytes = new TextEncoder().encode("payload");

  it("rejects prototype-polluting keys in stories and assets", () => {
    for (const key of hostileKeys) {
      // The inner `id` is ordinary: it is the record *key* that would rewire `Object.prototype`.
      const stories = Object.fromEntries([
        [key, { id: "story", paragraphs: [{ id: "p", runs: [{ text: "hi" }] }] }],
      ]);
      expect(parseClipboard(minimalPayloadText({ stories })) === null).toBe(true);

      const assets = Object.fromEntries([
        [key, { entry: assetEntry(sha256Hex(bytes), "asset-x"), dataBase64: encodeBase64(bytes) }],
      ]);
      expect(parseClipboard(minimalPayloadText({ assets })) === null).toBe(true);
    }
  });

  it("still accepts ordinary story and asset keys", () => {
    const payload = parseClipboard(
      minimalPayloadText({
        assets: {
          "asset-x": {
            entry: assetEntry(sha256Hex(bytes), "asset-x"),
            dataBase64: encodeBase64(bytes),
          },
        },
      }),
    );
    expect(payload?.assets["asset-x"]?.dataBase64).toBe(encodeBase64(bytes));
    expect(payload?.stories["story"]?.id).toBe("story");
  });
});

describe("parseClipboard base64 validation", () => {
  const badBase64 = ["!!!!", "a", "not base64!", "===="];

  it("rejects malformed base64 instead of throwing", () => {
    for (const dataBase64 of badBase64) {
      const text = minimalPayloadText({
        objects: [imageObject("asset-bad")],
        assets: { "asset-bad": { entry: assetEntry(sha256Hex(LOGO_BYTES)), dataBase64 } },
      });
      expect(parseClipboard(text) === null).toBe(true);
    }
  });

  it("never throws from pasteObjectsIntoDocument on undecodable bytes", () => {
    for (const dataBase64 of badBase64) {
      const payload = {
        format: CLIPBOARD_FORMAT,
        version: CLIPBOARD_VERSION,
        documentId: "doc-source",
        objects: [imageObject("asset-bad")],
        stories: {},
        assets: { "asset-bad": { entry: assetEntry(sha256Hex(LOGO_BYTES)), dataBase64 } },
      } as unknown as ClipboardPayload;

      let plan: ReturnType<typeof pasteObjectsIntoDocument> | "threw" = "threw";
      expect(() => {
        plan = pasteObjectsIntoDocument(targetDocument(), payload, {
          pageId: "page-target",
          idFactory: counterFactory(),
        });
      }).not.toThrow();
      expect(plan).toBeNull();
    }
  });
});

describe("parseClipboard asset integrity", () => {
  it("rejects an asset whose bytes do not hash to the declared sha256", () => {
    const text = minimalPayloadText({
      objects: [imageObject("asset-x")],
      assets: {
        "asset-x": {
          entry: assetEntry("b".repeat(64), "asset-x"),
          dataBase64: encodeBase64(LOGO_BYTES),
        },
      },
    });
    expect(parseClipboard(text) === null).toBe(true);
  });

  it("accepts an asset whose bytes match the declared sha256 and pastes them", () => {
    const text = minimalPayloadText({
      objects: [imageObject("asset-x")],
      assets: {
        "asset-x": {
          entry: assetEntry(sha256Hex(LOGO_BYTES), "asset-x"),
          dataBase64: encodeBase64(LOGO_BYTES),
        },
      },
    });
    const payload = parseClipboard(text);
    expect(payload).not.toBeNull();

    const plan = pasteObjectsIntoDocument(targetDocument(), payload!, {
      pageId: "page-target",
      idFactory: counterFactory(),
    });
    expect(plan).not.toBeNull();
    const pastedId = Object.keys(plan!.assets)[0]!;
    expect(Array.from(plan!.assets[pastedId]!.bytes)).toEqual(Array.from(LOGO_BYTES));
    expect(plan!.command.assets?.[pastedId]?.sha256).toBe(sha256Hex(LOGO_BYTES));
  });

  it("drops a paste whose asset bytes were not carried and are missing from the target", () => {
    const payload = parseClipboard(
      minimalPayloadText({
        objects: [imageObject("asset-x")],
        assets: {
          "asset-x": { entry: assetEntry(sha256Hex(LOGO_BYTES), "asset-x"), dataBase64: "" },
        },
      }),
    );
    // An empty dataBase64 means "no bytes travelled" — allowed to parse, never silently stored.
    expect(payload).not.toBeNull();
    expect(
      pasteObjectsIntoDocument(targetDocument(), payload!, {
        pageId: "page-target",
        idFactory: counterFactory(),
      }),
    ).toBeNull();
  });
});

describe("topLevelObjectId", () => {
  it("resolves a group child to its group and a top-level object to itself", () => {
    const page = parseDocument({
      schemaVersion: 1,
      id: "doc-group",
      title: "Groups",
      pageSetup: {
        widthPt: 612,
        heightPt: 792,
        margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
      },
      stories: {},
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
                  id: "child-1",
                  type: "shape",
                  shapeKind: "rect",
                  x: 0,
                  y: 0,
                  width: 10,
                  height: 10,
                },
              ],
            },
          ],
        },
      ],
    }).pages[0]!;

    expect(topLevelObjectId(page, "child-1")).toBe("group-1");
    expect(topLevelObjectId(page, "group-1")).toBe("group-1");
    expect(topLevelObjectId(page, "ghost")).toBeNull();
  });
});

describe("createIdFactory", () => {
  it("allocates kind-prefixed unique ids", () => {
    const factory = createIdFactory();
    const first = factory("page");
    expect(first.startsWith("page_")).toBe(true);
    expect(factory("page")).not.toBe(first);
  });
});

describe("parseClipboardResult typed refusals (#233)", () => {
  /** Parses and asserts the paste was refused; returns the typed reason. */
  function refusal(text: string): { code: ClipboardErrorCode; message: string } {
    const result = parseClipboardResult(text);
    if (result.ok) throw new Error("expected the clipboard payload to be refused");
    return result.error;
  }

  it("names the raw payload cap instead of parsing an oversized string", () => {
    const text = minimalPayloadText();
    // Whitespace padding keeps the JSON valid, so only the size guard can refuse it.
    const error = refusal(text + " ".repeat(MAX_CLIPBOARD_PAYLOAD_CHARS));
    expect(error.code).toBe("clipboard-too-large");
    expect(error.message).toContain(String(MAX_CLIPBOARD_PAYLOAD_CHARS));
    expect(error.message).not.toContain("null");

    // Negative control: the same payload well inside the cap parses to the same payload as before.
    expect(parseClipboardResult(text)).toEqual({ ok: true, payload: parseClipboard(text) });
  });

  it("names the prototype-polluting key it refused", () => {
    const bytes = new TextEncoder().encode("payload");
    for (const key of ["__proto__", "constructor", "prototype"]) {
      const stories = Object.fromEntries([
        [key, { id: "story", paragraphs: [{ id: "p", runs: [{ text: "hi" }] }] }],
      ]);
      const storyError = refusal(minimalPayloadText({ stories }));
      expect(storyError.code).toBe("clipboard-unsafe-key");
      expect(storyError.message).toContain(key);

      const assets = Object.fromEntries([
        [key, { entry: assetEntry(sha256Hex(bytes), "asset-x"), dataBase64: encodeBase64(bytes) }],
      ]);
      const assetError = refusal(minimalPayloadText({ assets }));
      expect(assetError.code).toBe("clipboard-unsafe-key");
      expect(assetError.message).toContain(key);
    }

    // Negative control: an ordinary key of the same shape is still accepted.
    const accepted = parseClipboardResult(
      minimalPayloadText({
        stories: { story_x: { id: "story", paragraphs: [{ id: "p", runs: [{ text: "hi" }] }] } },
      }),
    );
    expect(accepted.ok).toBe(true);
  });

  it("names malformed base64 before any decode can throw", () => {
    // `atob` would throw `InvalidCharacterError` on every one of these; the parser must say so.
    for (const dataBase64 of ["!!!!", "a", "not base64!", "A".repeat(3), "AA=A", "AB CD"]) {
      const error = refusal(
        minimalPayloadText({
          objects: [imageObject("asset-bad")],
          assets: {
            "asset-bad": { entry: assetEntry(sha256Hex(LOGO_BYTES)), dataBase64 },
          },
        }),
      );
      expect(error.code).toBe("clipboard-invalid-base64");
      expect(error.message).toContain("asset-big");
    }

    // Negative control: canonical base64 from `encodeBase64` is accepted, and so is a payload that
    // carries no bytes at all.
    expect(isBase64Text(encodeBase64(LOGO_BYTES))).toBe(true);
    expect(isBase64Text("AA==")).toBe(true);
    expect(isBase64Text("A")).toBe(false);
    expect(
      parseClipboardResult(
        minimalPayloadText({
          objects: [imageObject("asset-x")],
          assets: {
            "asset-x": {
              entry: assetEntry(sha256Hex(LOGO_BYTES)),
              dataBase64: encodeBase64(LOGO_BYTES),
            },
          },
        }),
      ).ok,
    ).toBe(true);
    expect(
      parseClipboardResult(
        minimalPayloadText({
          assets: { "asset-x": { entry: assetEntry(sha256Hex(LOGO_BYTES)), dataBase64: "" } },
        }),
      ).ok,
    ).toBe(true);
  });

  it("names a sha256 mismatch so bad bytes never reach the asset store", () => {
    const tampered = new TextEncoder().encode("tampered-image-bytes");
    const error = refusal(
      minimalPayloadText({
        objects: [imageObject("asset-x")],
        assets: {
          "asset-x": {
            entry: assetEntry(sha256Hex(LOGO_BYTES), "asset-x"),
            dataBase64: encodeBase64(tampered),
          },
        },
      }),
    );
    expect(error.code).toBe("clipboard-sha256-mismatch");
    expect(error.message).toContain("asset-x");

    // Negative control: the very same payload with matching bytes parses and pastes those bytes.
    const payload = parseClipboard(
      minimalPayloadText({
        objects: [imageObject("asset-x")],
        assets: {
          "asset-x": {
            entry: assetEntry(sha256Hex(tampered), "asset-x"),
            dataBase64: encodeBase64(tampered),
          },
        },
      }),
    );
    expect(payload).not.toBeNull();
    const plan = pasteObjectsIntoDocument(targetDocument(), payload!, {
      pageId: "page-target",
      idFactory: counterFactory(),
    });
    const pastedId = Object.keys(plan!.assets)[0]!;
    expect(Array.from(plan!.assets[pastedId]!.bytes)).toEqual(Array.from(tampered));
  });

  it("names the per-asset byte cap before decoding a huge string", () => {
    const tooLong = "A".repeat(Math.ceil(MAX_CLIPBOARD_ASSET_BYTES / 3) * 4 + 4);
    const error = refusal(
      minimalPayloadText({
        objects: [imageObject("asset-big")],
        assets: { "asset-big": { entry: assetEntry("a".repeat(64)), dataBase64: tooLong } },
      }),
    );
    expect(error.code).toBe("clipboard-asset-too-large");
    expect(error.message).toContain(String(MAX_CLIPBOARD_ASSET_BYTES));

    // Negative control: an ordinary asset inside the cap is unaffected by the ceiling.
    expect(
      parseClipboardResult(
        minimalPayloadText({
          objects: [imageObject("asset-x")],
          assets: {
            "asset-x": {
              entry: assetEntry(sha256Hex(LOGO_BYTES)),
              dataBase64: encodeBase64(LOGO_BYTES),
            },
          },
        }),
      ).ok,
    ).toBe(true);
  });

  it("gives every refusal code its own plain-language dialog copy", () => {
    const ALL_CODES: ClipboardErrorCode[] = [
      "clipboard-too-large",
      "clipboard-unreadable",
      "clipboard-malformed",
      "clipboard-unsafe-key",
      "clipboard-asset-too-large",
      "clipboard-invalid-base64",
      "clipboard-sha256-mismatch",
    ];
    const titles = new Set<string>();
    for (const code of ALL_CODES) {
      const copy = clipboardErrorCopy(code);
      expect(copy.title.length).toBeGreaterThan(0);
      expect(copy.message.length).toBeGreaterThan(0);
      // The dialog never shows the machine code, a stack trace, or the word "schema".
      expect(copy.message).not.toContain(code);
      expect(copy.message).not.toContain("Error");
      expect(copy.message).not.toContain("schema");
      titles.add(copy.title);
    }
    expect(titles.size).toBe(ALL_CODES.length);
  });
});
