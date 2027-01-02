/**
 * The selected frame's text reaches assistive technology (#722, audit item A13).
 *
 * `docs/ACCESSIBILITY.md` §4 recorded the canvas `<text>` runs as presentational: a screen-reader
 * user could step the object selection but never hear the words of the frame they had selected.
 * The fix is a bounded `sr-only` mirror of the selected text frame's **story** — from the
 * document model, never from the painted runs and never from a re-measure — named by the pane's
 * `aria-describedby`.
 *
 * The repo's vitest environment is `node` with no jsdom, but `react-dom/server` is available, so
 * `PageView` is rendered to static markup for each selection state and the aria wiring is checked
 * on the real output: the mirror exists with the story's words for a single text frame, it is
 * absent for an empty and a multi selection, and the pane's `aria-describedby` names ids that the
 * same markup actually defines. The pure cap rule and the "document model only" constraint are
 * asserted on the module as well.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it } from "vitest";

import { parseDocument, type Document } from "@opub/core";
import { layoutDocument, type LayoutResult } from "@opub/layout";
import type { FontRegistry } from "@opub/templates";

import {
  CANVAS_TEXT_CAP,
  CANVAS_TEXT_ELLIPSIS,
  canvasTextForSelection,
  capCanvasText,
} from "../../apps/web/src/a11y/canvasText.js";
import { PageView } from "../../apps/web/src/components/PageView.js";
import { storyText } from "../../apps/web/src/editing/textEdit.js";
import { useDocumentStore } from "../../apps/web/src/state/documentStore.js";
import { loadTestRegistry } from "../../packages/layout/test/helpers.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function sourceOf(...segments: string[]): string {
  return readFileSync(path.join(root, ...segments), "utf8");
}

const PAGE_SETUP = {
  widthPt: 612,
  heightPt: 792,
  facingPages: false,
  margins: { top: 0, bottom: 0, inside: 0, outside: 0 },
  bleedPt: 0,
  columns: { count: 1, gutterPt: 12 },
} as const;

/**
 * One page with two text frames and one shape. `tf-a` is the single-selection subject; `tf-b`
 * exists so a multi-selection is genuinely multi and still contains a text frame.
 */
function fixture(): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "a13-doc",
    title: "Canvas text",
    displayUnit: "pt",
    pageSetup: PAGE_SETUP,
    styles: { paragraph: {}, character: {} },
    stories: {
      "story-a": {
        id: "story-a",
        paragraphs: [
          { id: "a-p1", runs: [{ text: "Hello canvas" }] },
          { id: "a-p2", runs: [{ text: "Second" }, { text: " line." }] },
        ],
      },
      "story-b": {
        id: "story-b",
        paragraphs: [{ id: "b-p1", runs: [{ text: "Another frame" }] }],
      },
    },
    masterPages: {},
    pages: [
      {
        id: "pg-1",
        objects: [
          {
            id: "tf-a",
            type: "text",
            x: 40,
            y: 40,
            width: 300,
            height: 200,
            storyId: "story-a",
          },
          {
            id: "tf-b",
            type: "text",
            x: 40,
            y: 260,
            width: 300,
            height: 200,
            storyId: "story-b",
          },
          { id: "shape-1", type: "shape", shapeKind: "rect", x: 40, y: 500, width: 60, height: 40 },
        ],
      },
    ],
    assets: {},
  });
}

/** The same page with `story-a` long enough to hit the announcement cap. */
function longFixture(): Document {
  const doc = fixture();
  const story = doc.stories["story-a"];
  if (story === undefined) throw new Error("fixture has story-a");
  const long = "x".repeat(CANVAS_TEXT_CAP + 40);
  return {
    ...doc,
    stories: {
      ...doc.stories,
      "story-a": {
        id: "story-a",
        paragraphs: [{ id: "a-p1", runs: [{ text: long }] }],
      },
    },
  };
}

describe("selected-frame canvas text (#722 A13)", () => {
  let registry: FontRegistry;
  let doc: Document;
  let layout: LayoutResult;

  beforeAll(async () => {
    registry = await loadTestRegistry();
    doc = fixture();
    layout = layoutDocument(doc, registry);
  });

  /**
   * Renders page 1 through the component the app mounts, with `selected` as the pane's selection.
   *
   * Node has no DOM, and zustand's server snapshot is the state captured at store creation
   * (`getInitialState`), never the live one — so the selection is written to that snapshot for the
   * render. The browser path (`setSelection`) is still the one that matters; this only lets a
   * server render observe the state a browser would have.
   */
  function renderPage(selected: readonly string[]): string {
    useDocumentStore.getInitialState().selectedObjectIds = [...selected];
    const page = doc.pages[0];
    if (page === undefined) throw new Error("fixture has a page");
    return renderToStaticMarkup(
      createElement(PageView, {
        document: doc,
        page,
        index: 0,
        active: true,
        widthPt: PAGE_SETUP.widthPt,
        heightPt: PAGE_SETUP.heightPt,
        topPt: 0,
        leftPt: 0,
        margins: { top: 0, bottom: 0, left: 0, right: 0 },
        label: "Page 1",
        layout,
        registry,
        showGrid: false,
        gridPt: 12,
      }),
    );
  }

  /** The content of the mirror element, or `null` when it is not rendered. */
  function mirrorText(markup: string): string | null {
    const match = /<div id="canvas-text-pg-1"[^>]*>([\s\S]*?)<\/div>/u.exec(markup);
    return match?.[1] ?? null;
  }

  /** The `aria-describedby` token list on the page pane. */
  function describedBy(markup: string): string[] {
    const match = /data-testid="page"[^>]*aria-describedby="([^"]*)"/u.exec(markup);
    return match?.[1]?.split(/\s+/u).filter((id) => id !== "") ?? [];
  }

  it("mirrors the selected frame's story text and wires aria-describedby to it", () => {
    const markup = renderPage(["tf-a"]);

    const mirror = mirrorText(markup);
    expect(mirror).not.toBeNull();
    // The story content itself — paragraphs kept apart, runs concatenated with their space —
    // not the word-split SVG runs and not a re-wrapped line.
    expect(mirror).toBe(storyText(doc.stories["story-a"]?.paragraphs ?? []));
    expect(mirror).toBe("Hello canvas\nSecond line.");
    expect(markup).toContain('data-object-id="tf-a"');
    expect(markup).toContain('data-story-id="story-a"');
    expect(markup).toContain('data-truncated="false"');

    // The pane names the mirror, and every named id really exists in this markup.
    const ids = describedBy(markup);
    expect(ids).toContain("canvas-text-pg-1");
    for (const id of ids) expect(markup).toContain(`id="${id}"`);
  });

  it("is absent for an empty selection and for a multi selection", () => {
    let markup = renderPage([]);
    expect(mirrorText(markup)).toBeNull();
    expect(describedBy(markup)).not.toContain("canvas-text-pg-1");
    expect(describedBy(markup).every((id) => markup.includes(`id="${id}"`))).toBe(true);

    // Two text frames: no single subject to announce, so the mirror stays unmounted.
    markup = renderPage(["tf-a", "tf-b"]);
    expect(mirrorText(markup)).toBeNull();
    expect(describedBy(markup)).not.toContain("canvas-text-pg-1");
  });

  it("is absent for a non-text selection, which still describes only its kind", () => {
    const markup = renderPage(["shape-1"]);
    expect(mirrorText(markup)).toBeNull();
    expect(describedBy(markup)).not.toContain("canvas-text-pg-1");
  });

  it("caps a long story at the documented N characters plus an ellipsis", () => {
    const long = longFixture();
    const mirror = canvasTextForSelection(long.pages[0]?.objects ?? [], long.stories, ["tf-a"]);
    expect(mirror).not.toBeNull();
    expect(mirror?.truncated).toBe(true);
    expect(mirror?.fullLength).toBe(CANVAS_TEXT_CAP + 40);
    expect(Array.from(mirror?.text ?? "")).toHaveLength(CANVAS_TEXT_CAP + 1);
    expect(mirror?.text.endsWith(CANVAS_TEXT_ELLIPSIS)).toBe(true);

    // The pure cap is code-point aware: an astral character is never split in half.
    expect(capCanvasText("a".repeat(CANVAS_TEXT_CAP))).toEqual({
      text: "a".repeat(CANVAS_TEXT_CAP),
      fullLength: CANVAS_TEXT_CAP,
      truncated: false,
    });
    const emoji = capCanvasText("😀".repeat(CANVAS_TEXT_CAP + 1));
    expect(emoji.truncated).toBe(true);
    expect(Array.from(emoji.text)).toHaveLength(CANVAS_TEXT_CAP + 1);
    expect(emoji.text.startsWith("😀")).toBe(true);
    expect(emoji.text).not.toContain("\uFFFD");
  });

  it("derives the text from the document model, never from layout, paint or a re-measure", () => {
    const module = sourceOf("apps", "web", "src", "a11y", "canvasText.ts");
    expect(module).toContain('from "../editing/textEdit.js"');
    expect(module).toContain("storyText(");
    // No layout import, no measurement, no SVG: the three ways a second text path could sneak in.
    expect(module).not.toMatch(/from "@opub\/layout"/u);
    expect(module).not.toContain("measureText(");
    // No painted run type either: `LayoutRun` is the SVG/`LayoutResult` word, not story content.
    expect(module).not.toContain("LayoutRun");
    // The mirror is memoised on the selection's story id, not on the layout result.
    const view = sourceOf("apps", "web", "src", "components", "PageView.tsx");
    expect(view).toContain("canvasTextMirror");
    expect(view).toContain("selectedStoryId");
    expect(view).toContain('data-testid="canvas-text"');
    expect(view).toMatch(
      /\[\s*selectedStoryId,\s*selectedStoryObjectId,\s*document\.stories\s*\]/u,
    );
  });
});
