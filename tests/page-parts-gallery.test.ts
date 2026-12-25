/**
 * Unit tests for the Page Parts gallery wiring in the editor (#263).
 *
 * The parts themselves are data in `@opub/templates`; this suite pins the editor's half of the
 * contract:
 *
 * - the gallery lists the six issued parts (plus the two the catalogue ships with) in order;
 * - every part, inserted through the ONE editor store, produces a `validateDocument`-clean document;
 * - an insert is a single history entry whose undo restores the page exactly, byte for byte;
 * - the card preview is built from the objects the insert would produce, so a card cannot show a
 *   part the document would not get.
 */
import { beforeEach, describe, expect, it } from "vitest";

import { DocumentSchema, validateDocument, type Document, type PageObject } from "@opub/core";
import { PAGE_PART_IDS } from "@opub/templates";

import { useDocumentStore } from "../apps/web/src/state/documentStore.js";
import { createBlankDocument } from "../apps/web/src/state/newDocument.js";
import {
  PAGE_PART_GALLERY,
  PAGE_PART_GALLERY_IDS,
  pagePartEntry,
  pagePartInsert,
  pagePartPreview,
} from "../apps/web/src/templates/pageParts.js";

/** The six parts issue #263 names, in the order it names them. */
const ISSUE_PARTS = [
  "pull-quote",
  "sidebar-callout",
  "event-info-box",
  "tear-off-coupon",
  "header-banner",
  "monthly-calendar",
] as const;

function freshDocument(): Document {
  return createBlankDocument({ title: "Page parts" });
}

/** Every object a part inserted as one group: the group, then its children. */
function flatten(objects: readonly PageObject[], out: PageObject[] = []): PageObject[] {
  for (const object of objects) {
    out.push(object);
    if (object.type === "group") flatten(object.children, out);
  }
  return out;
}

/** Runs `pagePartInsert` against the live store and returns the id of the inserted group. */
function insertIntoStore(partId: string, idPrefix: string): string {
  const state = useDocumentStore.getState();
  const page = state.document.pages[state.activePageIndex];
  if (page === undefined) throw new Error("the blank document has no page");
  const entry = pagePartEntry(partId);
  if (entry === undefined) throw new Error(`no gallery entry for ${partId}`);
  const { command, groupId } = pagePartInsert({
    partId: entry.id,
    pageId: page.id,
    pageSetup: state.document.pageSetup,
    pageIndex: state.activePageIndex,
    idPrefix,
  });
  state.executeCommand(command);
  state.setSelection([groupId]);
  return groupId;
}

describe("page part gallery", () => {
  it("lists the six issued parts in issue order, then the catalogue extras", () => {
    expect(PAGE_PART_GALLERY_IDS.slice(0, 6)).toEqual([...ISSUE_PARTS]);
    expect(PAGE_PART_GALLERY.map((entry) => entry.id)).toEqual([...PAGE_PART_IDS]);
    // Every card has copy and a spec, so the dialog never renders an empty tile.
    for (const entry of PAGE_PART_GALLERY) {
      expect(entry.title.length).toBeGreaterThan(0);
      expect(entry.description.length).toBeGreaterThan(0);
      expect(entry.spec.id).toBe(entry.id);
    }
  });

  it("resolves entries by id and refuses unknown ids", () => {
    expect(pagePartEntry("pull-quote")?.title).toBe("Pull Quote");
    expect(pagePartEntry("not-a-part")).toBeUndefined();
  });
});

describe("inserting every page part through the editor store", () => {
  beforeEach(() => {
    useDocumentStore.getState().setDocument(freshDocument());
  });

  for (const partId of PAGE_PART_IDS) {
    it(`produces a schema-valid, validateDocument-clean document for ${partId}`, () => {
      const groupId = insertIntoStore(partId, `pagepart_${partId}`);

      const doc = useDocumentStore.getState().document;
      // The store's document is what the file format sees, so validate it, not the built part.
      expect(validateDocument(doc)).toEqual([]);
      const parsed = DocumentSchema.safeParse(doc);
      expect(parsed.success).toBe(true);

      const page = doc.pages[0];
      if (page === undefined) throw new Error("insert lost the page");
      expect(page.objects.map((object) => object.id)).toContain(groupId);

      const group = page.objects.find((object) => object.id === groupId);
      expect(group?.type).toBe("group");
      if (group?.type !== "group") throw new Error("the inserted object is not a group");

      // One editable group, never a loose pile of frames.
      expect(group.children.length).toBeGreaterThan(1);
      for (const child of flatten(group.children)) {
        // No child escapes the group's box, so the part moves as one object.
        expect(child.x).toBeGreaterThanOrEqual(-1e-9);
        expect(child.y).toBeGreaterThanOrEqual(-1e-9);
        expect(child.x + child.width).toBeLessThanOrEqual(group.width + 1e-9);
        expect(child.y + child.height).toBeLessThanOrEqual(group.height + 1e-9);
        // The schema forbids zero-area non-line objects; the builder must clamp.
        if (child.type !== "shape" || child.shapeKind !== "line") {
          expect(child.width).toBeGreaterThanOrEqual(1);
          expect(child.height).toBeGreaterThanOrEqual(1);
        }
      }

      // Every text frame names a story that exists — `AddObjects` carries both.
      for (const child of group.children) {
        if (child.type === "text") expect(doc.stories[child.storyId]).toBeDefined();
      }
    });

    it(`inserts ${partId} as ONE undoable command that restores the page exactly`, () => {
      const before = useDocumentStore.getState().document;
      const beforePage = before.pages[0];

      insertIntoStore(partId, `pagepart_${partId}_undo`);
      const afterInsert = useDocumentStore.getState();
      expect(afterInsert.canUndo).toBe(true);
      expect(afterInsert.selectedObjectIds).toEqual([`pagepart_${partId}_undo`]);
      expect(afterInsert.document).not.toEqual(before);

      afterInsert.undo();
      const afterUndo = useDocumentStore.getState();
      // Identity, not "close enough": the same page objects and the same document.
      expect(afterUndo.document).toEqual(before);
      expect(afterUndo.document.pages[0]).toEqual(beforePage);
      expect(afterUndo.canUndo).toBe(false);
      expect(afterUndo.selectedObjectIds).toEqual([]);

      // ...and one redo puts the same part back.
      afterUndo.redo();
      const redone = useDocumentStore.getState().document.pages[0];
      expect(redone?.objects.map((object) => object.id)).toEqual([`pagepart_${partId}_undo`]);
    });
  }

  it("stacks repeated inserts of the same part as separate groups", () => {
    const first = insertIntoStore("pull-quote", "pagepart_first");
    const second = insertIntoStore("pull-quote", "pagepart_second");
    const page = useDocumentStore.getState().document.pages[0];
    expect(page?.objects.map((object) => object.id)).toEqual([first, second]);
    expect(validateDocument(useDocumentStore.getState().document)).toEqual([]);
  });
});

describe("gallery card previews", () => {
  it("draws every part from its own built objects inside the design box", () => {
    for (const entry of PAGE_PART_GALLERY) {
      const preview = pagePartPreview(entry.id);
      expect(preview.widthPt).toBe(entry.spec.widthPt);
      expect(preview.heightPt).toBe(entry.spec.heightPt);

      // A card with no shapes, no labels and no tables would be a blank tile.
      expect(preview.shapes.length + preview.labels.length + preview.tables.length).toBeGreaterThan(
        0,
      );

      for (const shape of preview.shapes) {
        expect(shape.x).toBeGreaterThanOrEqual(-1e-9);
        expect(shape.y).toBeGreaterThanOrEqual(-1e-9);
        expect(shape.x + shape.width).toBeLessThanOrEqual(preview.widthPt + 1e-9);
        expect(shape.y + shape.height).toBeLessThanOrEqual(preview.heightPt + 1e-9);
        // Colours come resolved — a card never paints a `$token`.
        expect(shape.fill ?? "").not.toContain("$");
        expect(shape.stroke ?? "").not.toContain("$");
      }
      for (const label of preview.labels) {
        expect(label.text.length).toBeGreaterThan(0);
        expect(label.color).not.toContain("$");
        expect(label.fontSizePt).toBeGreaterThan(0);
      }
    }
  });

  it("previews the calendar as a 7-column grid with the Sun–Sat header", () => {
    const preview = pagePartPreview("monthly-calendar");
    expect(preview.tables).toHaveLength(1);
    const cells = preview.tables[0]?.cells ?? [];
    // Seven header cells plus six week rows of seven.
    expect(cells).toHaveLength(49);
    expect(cells.slice(0, 7).map((cell) => cell.text)).toEqual([
      "Sun",
      "Mon",
      "Tue",
      "Wed",
      "Thu",
      "Fri",
      "Sat",
    ]);
    // Every header cell carries the accent fill, so the grid reads as a header row.
    for (const header of cells.slice(0, 7)) expect(header.fill).not.toBeNull();
  });

  it("moves the accent with the caller's colour", () => {
    const preview = pagePartPreview("pull-quote", "#b91c1c");
    const fills = preview.shapes.map((shape) => shape.fill);
    expect(fills).toContain("#b91c1c");
    expect(fills).not.toContain("#1d4ed8");
  });
});
