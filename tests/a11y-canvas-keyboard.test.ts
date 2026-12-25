/**
 * Accessibility contract for the canvas object run (#40, audit item A8).
 *
 * `docs/ACCESSIBILITY.md` §2 recorded that the page canvas could only be selected from with a
 * pointer: the pane had no role and no object list, so a keyboard-only user reached a selection
 * through the Layers panel and nowhere else. The fix is a `listbox` pane plus a `Tab` /
 * `Shift+Tab` run over the page's visible objects, and this file pins the two halves that carry a
 * rule: the pure decision `cycleSelection` (paint order, hidden objects skipped, `null` at either
 * end so the pane is not a keyboard trap) and the store integration the key press drives (the
 * selection it sets, the `MoveObjects` / `DeleteObjects` commands the canvas runs, one undo each).
 *
 * The repo's vitest environment is `node` and jsdom is not a dependency, so no DOM key event is
 * driven here: the real key path is the `PageView` source contract asserted at the end plus the
 * Playwright lane. What this file cannot prove — that React's event reaches `onCanvasKeyDown` with
 * the right modifiers — is named rather than implied.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { parseDocument, type Document, type Page } from "@opub/core";

import {
  canvasObjectElementId,
  cycleSelection,
  keyboardSelectableIds,
} from "../apps/web/src/selection/canvasKeyboard.js";
import { useDocumentStore } from "../apps/web/src/state/documentStore.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function sourceOf(...segments: string[]): string {
  return readFileSync(path.join(root, ...segments), "utf8");
}

/** One rect on the page, in the shape the parser accepts (defaults fill the rest). */
function rect(id: string, visible = true): Record<string, unknown> {
  return {
    id,
    type: "shape",
    shapeKind: "rect",
    x: 40,
    y: 40,
    width: 60,
    height: 40,
    visible,
  };
}

/** Blank-page fixture whose one page carries `bottom`, a hidden `ghost`, and `top` in paint order. */
function pageWithObjects(): Page {
  const doc: Document = parseDocument({
    schemaVersion: 1,
    id: "kb-doc",
    title: "Keyboard run",
    displayUnit: "pt",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      facingPages: false,
      margins: { top: 0, bottom: 0, inside: 0, outside: 0 },
      bleedPt: 0,
      columns: { count: 1, gutterPt: 12 },
    },
    styles: { paragraph: {}, character: {} },
    stories: {},
    masterPages: {},
    pages: [{ id: "pg-1", objects: [rect("bottom"), rect("ghost", false), rect("top")] }],
    assets: {},
  });
  const page = doc.pages[0];
  if (page === undefined) throw new Error("fixture has a page");
  return page;
}

const PAGE = pageWithObjects();

describe("canvas object run (#40 A8)", () => {
  it("steps through the visible objects in paint order and stops at each end", () => {
    // The run is the page's own object order, back to front: the order a click travels.
    expect(keyboardSelectableIds(PAGE)).toEqual(["bottom", "top"]);

    // An empty selection enters from the side the press came from.
    expect(cycleSelection(PAGE, [], "next")).toBe("bottom");
    expect(cycleSelection(PAGE, [], "previous")).toBe("top");

    expect(cycleSelection(PAGE, ["bottom"], "next")).toBe("top");
    expect(cycleSelection(PAGE, ["top"], "previous")).toBe("bottom");

    // `null` is the answer that lets the browser move focus out of the pane; a wrap would trap Tab.
    expect(cycleSelection(PAGE, ["top"], "next")).toBeNull();
    expect(cycleSelection(PAGE, ["bottom"], "previous")).toBeNull();
  });

  it("never selects a hidden object, and steps a multi-selection over as one", () => {
    // `ghost` sits between the two visible objects in document order and is not painted.
    expect(cycleSelection(PAGE, ["bottom"], "next")).not.toBe("ghost");
    expect(keyboardSelectableIds(PAGE)).not.toContain("ghost");

    // The anchor is the last selected object in paint order, i.e. the one the previous press landed on.
    expect(cycleSelection(PAGE, ["bottom", "top"], "next")).toBeNull();
    expect(cycleSelection(PAGE, ["bottom", "top"], "previous")).toBe("bottom");
  });

  it("names the same element id the pane's aria-activedescendant points at", () => {
    expect(canvasObjectElementId("bottom")).toBe("canvas-object-bottom");
    // Derived, not typed twice: the helper is the single naming rule.
    expect(canvasObjectElementId(PAGE.objects[0]?.id ?? "")).toContain("canvas-object-");
  });

  it("runs the keyboard press's commands through the one store, undoably", () => {
    const store = useDocumentStore.getState();
    store.setDocument(pageDocument());
    const pageId = "pg-1";

    // `Tab` itself only sets a selection — the same `setSelection` the pointer path calls.
    store.setSelection([cycleSelection(PAGE, [], "next") ?? ""]);
    expect(useDocumentStore.getState().selectedObjectIds).toEqual(["bottom"]);

    // Arrow-key nudge is one `MoveObjects` command; assert the document really moved and undid.
    const before = JSON.stringify(useDocumentStore.getState().document);
    useDocumentStore.getState().executeCommand({
      type: "MoveObjects",
      pageId,
      objects: [{ id: "bottom", x: 52, y: 40 }],
    });
    const moved = useDocumentStore.getState().document;
    const movedObject = moved.pages[0]?.objects.find((object) => object.id === "bottom");
    expect(movedObject?.x).toBe(52);
    useDocumentStore.getState().undo();
    expect(JSON.stringify(useDocumentStore.getState().document)).toBe(before);

    // Delete is one `DeleteObjects` command; the object is gone and one undo brings it back.
    useDocumentStore.getState().executeCommand({
      type: "DeleteObjects",
      pageId,
      objectIds: ["bottom"],
    });
    expect(
      useDocumentStore
        .getState()
        .document.pages[0]?.objects.some((object) => object.id === "bottom"),
    ).toBe(false);
    useDocumentStore.getState().undo();
    expect(
      useDocumentStore
        .getState()
        .document.pages[0]?.objects.some((object) => object.id === "bottom"),
    ).toBe(true);
  });
});

/** The same fixture as a full document, for the store integration test above. */
function pageDocument(): Document {
  return parseDocument({
    schemaVersion: 1,
    id: "kb-doc",
    title: "Keyboard run",
    displayUnit: "pt",
    pageSetup: {
      widthPt: 612,
      heightPt: 792,
      facingPages: false,
      margins: { top: 0, bottom: 0, inside: 0, outside: 0 },
      bleedPt: 0,
      columns: { count: 1, gutterPt: 12 },
    },
    styles: { paragraph: {}, character: {} },
    stories: {},
    masterPages: {},
    pages: [{ id: "pg-1", objects: [rect("bottom"), rect("ghost", false), rect("top")] }],
    assets: {},
  });
}

describe("canvas object run source contract (#40 A8)", () => {
  it("gives the page pane listbox semantics and a described Tab run", () => {
    const view = sourceOf("apps", "web", "src", "components", "PageView.tsx");
    // The pane switches between the two roles (a text session steps back to `group`), so assert
    // both tokens plus the wiring that only makes sense on a listbox.
    expect(view).toContain('"listbox"');
    expect(view).toContain('"group"');
    expect(view).toContain("aria-activedescendant");
    expect(view).toContain("aria-multiselectable");
    expect(view).toContain("aria-describedby");
    expect(view).toContain("cycleSelection");
  });

  it("marks the objects themselves and never constructs a second document store", () => {
    const canvas = sourceOf("apps", "web", "src", "canvas", "PageCanvas.tsx");
    expect(canvas).toContain("objectSelection");
    expect(canvas).toContain("canvasObjectElementId");
    const view = sourceOf("apps", "web", "src", "components", "PageView.tsx");
    expect(canvas).not.toContain("new DocumentStore(");
    expect(view).not.toContain("new DocumentStore(");
  });
});
