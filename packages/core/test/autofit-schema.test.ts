/**
 * `autoFit` on a text frame (#264): the schema-side contract.
 *
 * `autoFit` is optional and has no materialised default, which is what keeps every pre-#264 `.opub`
 * serializing byte-identically. Reading it through `autoFitOf` is the one way the rest of the app is
 * allowed to ask: an absent field means `"none"`, and `DocumentSchema.parse` must not invent a value
 * for it (a parsed legacy file still round-trips, key for key, through the `.opub` serializer).
 *
 * The enum is the safety rail: a typo or a future mode this slice has not implemented
 * (`autoFit: "grow"`) is rejected at parse time, never silently carried into layout.
 */
import { describe, expect, it } from "vitest";
import {
  autoFitOf,
  deserializeOpub,
  DocumentSchema,
  parseDocument,
  serializeOpub,
  type TextFrameObject,
} from "@opub/core";

/** A minimal valid document whose page holds one text frame, optionally carrying `autoFit`. */
function documentWithFrame(autoFit?: unknown): Record<string, unknown> {
  return {
    schemaVersion: 1,
    id: "doc-autofit",
    title: "Auto-fit schema",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      margins: { top: 54, bottom: 54, inside: 54, outside: 54 },
    },
    stories: {
      body: {
        id: "body",
        paragraphs: [
          {
            id: "body-p1",
            runs: [{ text: "A frame that may or may not shrink itself." }],
          },
        ],
      },
    },
    pages: [
      {
        id: "page-1",
        objects: [
          {
            id: "body-frame",
            type: "text",
            x: 54,
            y: 54,
            width: 300,
            height: 100,
            storyId: "body",
            ...(autoFit === undefined ? {} : { autoFit }),
          },
        ],
      },
    ],
  };
}

/** The single text frame on page 1 of a parsed document. */
function bodyFrame(document: ReturnType<typeof parseDocument>): TextFrameObject {
  const frame = document.pages[0]!.objects.find((object) => object.id === "body-frame");
  if (frame === undefined || frame.type !== "text")
    throw new Error("body-frame is not a text frame");
  return frame;
}

describe("autoFit schema (#264)", () => {
  it("parses a frame without autoFit and reports it as none, with no materialised default", () => {
    const document = DocumentSchema.parse(documentWithFrame());
    const frame = bodyFrame(document);

    // The field stays absent: a parsed legacy document must serialize exactly as it arrived.
    expect(frame.autoFit).toBeUndefined();
    expect(autoFitOf(frame)).toBe("none");
    expect("autoFit" in frame).toBe(false);
  });

  it("round-trips both an absent autoFit and shrink-to-fit through .opub unchanged", () => {
    for (const document of [
      DocumentSchema.parse(documentWithFrame()),
      DocumentSchema.parse(documentWithFrame("shrink-to-fit")),
    ]) {
      const frame = bodyFrame(document);
      const bytes = serializeOpub({ document, assets: {} });
      const back = deserializeOpub(bytes).document;

      // Deep-equal, not just "parses": the archive carries the same keys and values.
      expect(back).toEqual(document);
      expect(parseDocument(JSON.parse(JSON.stringify(document)))).toEqual(document);

      if (frame.autoFit === undefined) {
        expect("autoFit" in bodyFrame(back)).toBe(false);
        expect(autoFitOf(bodyFrame(back))).toBe("none");
      } else {
        expect(bodyFrame(back).autoFit).toBe("shrink-to-fit");
        expect(autoFitOf(bodyFrame(back))).toBe("shrink-to-fit");
      }
    }
  });

  it("rejects a value outside the enum", () => {
    const parsed = DocumentSchema.safeParse(documentWithFrame("grow"));
    expect(parsed.success).toBe(false);
    const issue = parsed.error?.issues[0];
    expect(issue?.path.join(".")).toBe("pages.0.objects.0");
    // The union reports the frame path; the enum itself is pinned by its own parse below.
    expect(issue?.message).toBe("Invalid input");

    // The untrusted-input entry point rejects it instead of accepting it.
    expect(() => parseDocument(documentWithFrame("grow"))).toThrow(/Invalid \.opub document/);
  });
});
