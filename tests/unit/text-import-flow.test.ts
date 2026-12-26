/**
 * An imported story is ONE undo step and flows through linked frames (#489).
 *
 * `packages/core/src/importText.test.ts` owns the parser: paragraphs, runs, lists, the archive
 * ceilings. What it cannot show is the half the acceptance criteria are about in the editor:
 *
 *   - the paragraphs a person imports are placed by the *engine* across every frame of a chain,
 *     including a frame on the next page, in reading order and without overflow;
 *   - the whole import is a single history entry (`historySize === 1`), so one `Ctrl/Cmd+Z`
 *     restores the previous story — not one undo per imported paragraph;
 *   - a corrupt or oversized `.docx` reaches the person as the panel's plain-English copy naming
 *     the file they chose, not as a parser message about ZIP containers.
 *
 * This runs in node against the same modules the panel renders (`buildUpdateTextCommand`,
 * `opubErrorCopy`) and the real layout engine with the bundled fonts, so a regression in any of
 * the three fails here rather than in a Chromium spec.
 */
import {
  DocumentStore,
  OpubError,
  importDocxToParagraphs,
  importMarkdownToParagraphs,
  parseDocument,
  type Document,
} from "@opub/core";
import { layoutDocument, verticalMetrics, type FrameLayout } from "@opub/layout";
import { describe, expect, it } from "vitest";

import { buildUpdateTextCommand } from "../../apps/web/src/editing/textEdit.js";
import { opubErrorCopy } from "../../apps/web/src/io/errors.js";
import { articleDocx } from "../../packages/core/test/fixtures/importText.js";
import { INTER_REGULAR, loadTestRegistry } from "../../packages/layout/test/helpers.js";

const registry = await loadTestRegistry();

const FONT_SIZE = 12;
/** The engine's default line height for an unstyled run; imported runs carry no line height. */
const LINE_HEIGHT = 1.2;

/** One line box, in points, for the imported (unstyled) text. */
const pitch = Math.max(
  LINE_HEIGHT * FONT_SIZE,
  (() => {
    const vertical = verticalMetrics(registry.getFont(INTER_REGULAR), FONT_SIZE);
    return vertical.ascentPt - vertical.descentPt;
  })(),
);

/**
 * Two linked frames, `f1 → f2`, on consecutive pages, both painting story `s`.
 *
 * `f1` is one and a half line boxes tall, so exactly one imported paragraph is placed there and
 * the rest has to continue in `f2` on the next page. `f2` is tall enough for the whole story.
 */
function linkedFramesDocument(): Document {
  const frame = (
    id: string,
    height: number,
    links: { readonly prevFrameId?: string; readonly nextFrameId?: string },
  ): Record<string, unknown> => ({
    id,
    type: "text" as const,
    x: 50,
    y: 50,
    width: 400,
    height,
    storyId: "s",
    ...links,
  });

  return parseDocument({
    schemaVersion: 1,
    id: "import-flow-doc",
    title: "Import flow",
    displayUnit: "pt",
    pageSetup: {
      widthPt: 1000,
      heightPt: 1000,
      facingPages: false,
      margins: { top: 0, bottom: 0, inside: 0, outside: 0 },
      bleedPt: 0,
      columns: { count: 1, gutterPt: 12 },
    },
    styles: { paragraph: {}, character: {} },
    stories: { s: { id: "s", paragraphs: [{ id: "before", runs: [{ text: "Placeholder." }] }] } },
    masterPages: {},
    pages: [
      { id: "pg0", objects: [frame("f1", pitch * 1.5, { nextFrameId: "f2" })] },
      { id: "pg1", objects: [frame("f2", pitch * 40, { prevFrameId: "f1" })] },
    ],
    assets: {},
  });
}

/** Twelve one-line paragraphs: enough to cross the frame break and keep the page break in play. */
const IMPORTED_MARKDOWN = Array.from(
  { length: 12 },
  (_unused, index) => `Paragraph number ${index + 1}.`,
).join("\n\n");

const byId = (document: Document): Map<string, FrameLayout> =>
  new Map(layoutDocument(document, registry).frames.map((frame) => [frame.frameId, frame]));

/** The text each placed line carries; one paragraph per line here, so this is the story in order. */
const lineText = (frame: FrameLayout): string[] =>
  frame.lines.map((line) => line.runs.map((run) => run.text).join(" "));

/** An import through the exact command the panel dispatches. */
function importedStore(): DocumentStore {
  const store = new DocumentStore({ initialDocument: linkedFramesDocument() });
  store.execute(
    buildUpdateTextCommand(
      "s",
      importMarkdownToParagraphs(IMPORTED_MARKDOWN, { paragraphIdPrefix: "imp" }),
    ),
  );
  return store;
}

describe("an imported story flows through linked frames", () => {
  it("places the imported paragraphs in reading order across the chain, without overflow", () => {
    const store = importedStore();
    const frames = byId(store.getDocument());
    const head = frames.get("f1");
    const tail = frames.get("f2");
    expect(head).toBeDefined();
    expect(tail).toBeDefined();

    // One line box fits in the head frame, so only the first imported paragraph lands there.
    expect(lineText(head!)).toEqual(["Paragraph number 1."]);
    expect(head!.hasOverflow).toBe(false);

    // The remaining eleven continue in the next frame, on the next page, in order.
    expect(tail!.pageIndex).toBe(1);
    expect(lineText(tail!)).toEqual(
      Array.from({ length: 11 }, (_unused, index) => `Paragraph number ${index + 2}.`),
    );
    expect(tail!.lines.map((line) => line.paragraphIndex)).toEqual(
      Array.from({ length: 11 }, (_unused, index) => index + 1),
    );
    expect(tail!.hasOverflow).toBe(false);
  });

  it("is one history entry, so a single undo restores the previous story", () => {
    const before = linkedFramesDocument();
    const store = new DocumentStore({ initialDocument: before });
    expect(store.historySize).toBe(0);

    // Twelve paragraphs imported in one dispatch: still one entry, not twelve.
    store.execute(
      buildUpdateTextCommand(
        "s",
        importMarkdownToParagraphs(IMPORTED_MARKDOWN, { paragraphIdPrefix: "imp" }),
      ),
    );
    expect(store.historySize).toBe(1);
    expect(store.getDocument().stories["s"]!.paragraphs).toHaveLength(12);

    expect(store.undo()).not.toBeNull();
    expect(store.getDocument()).toEqual(before);
    expect(store.canUndo).toBe(false);
  });
});

describe("a .docx the importer refuses reaches the person in plain English", () => {
  /** The message `TextImportControl` renders for an `OpubError`, from the same copy table. */
  function panelMessage(bytes: Uint8Array, fileName: string): string {
    try {
      importDocxToParagraphs(bytes);
    } catch (err) {
      if (!(err instanceof OpubError)) throw err;
      const copy = opubErrorCopy(err.code);
      return `${copy.title}. ${copy.explain(fileName)}`;
    }
    throw new Error("expected the importer to refuse the file");
  }

  it("names the file and the four things it imports when the archive is corrupt", () => {
    const message = panelMessage(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]), "Winter.docx");

    expect(message).toContain("Winter.docx");
    expect(message).toContain("isn’t a Word document Open Publisher can read");
    expect(message).toMatch(/bold, italic, underline and lists/);
    // The copy talks about the document, never about the container it arrived in.
    expect(message).not.toMatch(/ZIP|inflate|central directory/);
  });

  it("says the archive unpacks to more than it will import when it is oversized", () => {
    // One central-directory entry's declared uncompressed size, far over the ceiling, with the
    // data untouched: the reader must refuse on the declaration alone, before inflating.
    const bomb = articleDocx().slice();
    const view = new DataView(bomb.buffer, bomb.byteOffset, bomb.byteLength);
    for (let offset = 0; offset + 4 <= bomb.length; offset += 1) {
      if (view.getUint32(offset, true) !== 0x02014b50) continue;
      view.setUint32(offset + 24, 300 * 1024 * 1024, true);
      break;
    }

    const message = panelMessage(bomb, "Winter.docx");

    expect(message).toContain("Winter.docx");
    expect(message).toContain("too large to import");
    expect(message).toContain("nothing was imported");
  });
});
