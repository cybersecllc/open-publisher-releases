/**
 * Context-menu enablement matrix (#201).
 *
 * The right-click menu is only useful if it offers exactly what the selection can do: the whole
 * decision lives in `contextMenuAvailability`, so it is asserted here as a pure function — empty
 * selection, one object, one image, two objects, a group, a locked object and a child of a locked
 * group. `tests/e2e/canvas-context-menu.spec.ts` covers the rendered menu on top of this.
 *
 * Every fixture is parsed from `PageObjectSchema`, so these are real document objects.
 */
import { PageObjectSchema, type PageObject } from "@opub/core";
import { describe, expect, it } from "vitest";

import {
  contextMenuAvailability,
  lockedThroughAncestors,
} from "../apps/web/src/selection/contextMenu.js";

function object(input: Record<string, unknown>): PageObject {
  return PageObjectSchema.parse({ x: 0, y: 0, ...input });
}

const text = (id: string, extra: Record<string, unknown> = {}): PageObject =>
  object({ id, type: "text", storyId: "story-1", width: 200, height: 100, ...extra });

const image = (id: string, extra: Record<string, unknown> = {}): PageObject =>
  object({ id, type: "image", assetId: "asset-logo", width: 100, height: 50, ...extra });

const shape = (id: string, extra: Record<string, unknown> = {}): PageObject =>
  object({ id, type: "shape", shapeKind: "rect", width: 60, height: 40, ...extra });

const group = (id: string, children: PageObject[], extra: Record<string, unknown> = {}) =>
  object({ id, type: "group", width: 100, height: 100, children, ...extra });

/** Every editing item, i.e. the ones a locked object must not offer. */
const EDIT_ITEMS = [
  "cut",
  "duplicate",
  "arrange",
  "flip",
  "group",
  "ungroup",
  "replaceImage",
  "delete",
] as const;

describe("contextMenuAvailability", () => {
  it("offers only Paste with nothing selected", () => {
    const availability = contextMenuAvailability([], []);
    expect(availability).toEqual({
      copy: false,
      cut: false,
      paste: true,
      duplicate: false,
      arrange: false,
      flip: false,
      group: false,
      ungroup: false,
      lock: false,
      unlock: false,
      replaceImage: false,
      delete: false,
    });
  });

  it("enables the single-object edits for one text frame", () => {
    const frame = text("tf-1");
    const availability = contextMenuAvailability([frame], [frame]);
    expect(availability.copy).toBe(true);
    expect(availability.cut).toBe(true);
    expect(availability.duplicate).toBe(true);
    expect(availability.arrange).toBe(true);
    expect(availability.delete).toBe(true);
    expect(availability.lock).toBe(true);
    expect(availability.unlock).toBe(false);
    // Grouping needs a second object and there is no group to ungroup.
    expect(availability.group).toBe(false);
    expect(availability.ungroup).toBe(false);
    // Replace image is for image frames only.
    expect(availability.replaceImage).toBe(false);
  });

  it("offers Replace image for a single image frame only", () => {
    const logo = image("img-1");
    expect(contextMenuAvailability([logo], [logo]).replaceImage).toBe(true);

    const pair = [image("img-1"), image("img-2")];
    expect(contextMenuAvailability(pair, pair).replaceImage).toBe(false);

    const mixed = [image("img-1", { id: "img-1" }), shape("sh-1")];
    expect(contextMenuAvailability(mixed, mixed).replaceImage).toBe(false);
  });

  it("enables Group with two objects and Ungroup for a selected group", () => {
    const pair = [text("tf-1"), shape("sh-1")];
    expect(contextMenuAvailability(pair, pair).group).toBe(true);
    expect(contextMenuAvailability(pair, pair).ungroup).toBe(false);

    const one = [text("tf-1")];
    expect(contextMenuAvailability(one, one).group).toBe(false);

    const selectedGroup = group("grp-1", [text("tf-child-1"), shape("sh-child-1")]);
    expect(contextMenuAvailability([selectedGroup], [selectedGroup]).ungroup).toBe(true);
  });

  it("keeps Copy but drops the edits on a locked object, and flips Lock to Unlock", () => {
    const locked = text("tf-1", { locked: true });
    const availability = contextMenuAvailability([locked], [locked]);
    expect(availability.copy).toBe(true);
    expect(availability.paste).toBe(true);
    for (const item of EDIT_ITEMS) expect(availability[item]).toBe(false);
    expect(availability.lock).toBe(true);
    expect(availability.unlock).toBe(true);
  });

  it("locks the edits when any object in the selection is locked", () => {
    const free = text("tf-1");
    const locked = shape("sh-1", { locked: true });
    const selection = [free, locked];
    const availability = contextMenuAvailability(selection, selection);
    expect(availability.duplicate).toBe(false);
    expect(availability.delete).toBe(false);
    // Mixed: something is still unlocked, so the item reads Lock.
    expect(availability.lock).toBe(true);
    expect(availability.unlock).toBe(false);
  });

  it("treats a child of a locked group as locked, however deep the group sits", () => {
    const child = text("tf-child");
    const inner = group("grp-inner", [child]);
    const outer = group("grp-outer", [inner], { locked: true });

    expect(lockedThroughAncestors([outer], "tf-child")).toBe(true);
    // The group itself is still a top-level object with a legal selection.
    const availability = contextMenuAvailability([inner], [outer]);
    expect(availability.cut).toBe(false);
    expect(availability.delete).toBe(false);
    expect(availability.ungroup).toBe(false);
  });

  it("does not treat an id outside a locked group as locked", () => {
    const outside = text("tf-free");
    const lockedGroup = group("grp-1", [text("tf-inside")], { locked: true });
    expect(lockedThroughAncestors([lockedGroup, outside], "tf-free")).toBe(false);
  });
});
