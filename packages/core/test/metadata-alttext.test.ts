/**
 * Document metadata and image alt text (#494).
 *
 * Zod is the source of truth: the metadata block is optional on `Document` and every field inside
 * it has a default, so `metadata: {}` parses to a complete block while documents without metadata
 * stay untouched. Image `altText` is trimmed and length-capped, with no relational rule, so the
 * schema accepts it on any image frame in any document.
 */
import { describe, expect, it } from "vitest";
import { parseDocument, type Document } from "@opub/core";

function baseDoc(overrides: Record<string, unknown> = {}): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "doc-metadata",
    title: "Metadata",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      margins: { top: 0, bottom: 0, inside: 0, outside: 0 },
    },
    stories: {},
    pages: [{ id: "page-1", objects: [] }],
    ...overrides,
  });
}

describe("Document metadata schema (#494)", () => {
  it("is optional, so a document without it parses unchanged", () => {
    expect(baseDoc().metadata).toBeUndefined();
  });

  it("defaults every field when the block is present but empty", () => {
    expect(baseDoc({ metadata: {} }).metadata).toEqual({
      title: "",
      author: "",
      subject: "",
      keywords: [],
      language: "en-US",
    });
  });

  it("keeps authored values and trims surrounding whitespace", () => {
    const metadata = baseDoc({
      metadata: {
        title: "  Annual report  ",
        author: "  Ada Lovelace ",
        subject: "  Finances ",
        keywords: ["  budget ", "q4"],
        language: " en-GB ",
      },
    }).metadata;

    expect(metadata).toEqual({
      title: "Annual report",
      author: "Ada Lovelace",
      subject: "Finances",
      keywords: ["budget", "q4"],
      language: "en-GB",
    });
  });

  it("rejects a language tag that is not BCP-47-ish", () => {
    expect(() => baseDoc({ metadata: { language: "not a language tag" } })).toThrow();
  });

  it("round-trips through a serialize/parse cycle", () => {
    const source = baseDoc({
      metadata: {
        title: "Round trip",
        author: "Author",
        subject: "Subject",
        keywords: ["one", "two"],
        language: "fr-CA",
      },
    });
    const roundTripped = parseDocument(JSON.parse(JSON.stringify(source)));
    expect(roundTripped.metadata).toEqual(source.metadata);
  });
});

describe("ImageFrameObject.altText schema (#494)", () => {
  function imageDoc(extra: Record<string, unknown>): Document {
    return baseDoc({
      assets: {
        img1: {
          id: "img1",
          filename: "img1.png",
          mimeType: "image/png",
          widthPx: 2,
          heightPx: 2,
          sha256: "a".repeat(64),
        },
      },
      pages: [
        {
          id: "page-1",
          objects: [
            {
              id: "photo",
              type: "image",
              x: 10,
              y: 10,
              width: 50,
              height: 50,
              assetId: "img1",
              ...extra,
            },
          ],
        },
      ],
    });
  }

  it("is optional and absent on a frame that does not author it", () => {
    const object = imageDoc({}).pages[0]?.objects[0];
    expect(object?.type).toBe("image");
    expect(object?.type === "image" ? object.altText : undefined).toBeUndefined();
  });

  it("is trimmed when authored", () => {
    const object = imageDoc({ altText: "  A red square  " }).pages[0]?.objects[0];
    expect(object?.type === "image" ? object.altText : undefined).toBe("A red square");
  });

  it("rejects alt text longer than the cap", () => {
    expect(() => imageDoc({ altText: "x".repeat(2001) })).toThrow();
  });
});
