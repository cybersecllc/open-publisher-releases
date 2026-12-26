/**
 * The commands behind the object actions in the toolbar, inspector and Layers panel (#27).
 *
 * Components own the interaction, never the document: every helper here returns an `@opub/core`
 * command with the real command name (`CreateObject`, `DeleteObjects`, `SetObjectsZOrder`,
 * `SetObjectLocked`, `GroupObjects`, `UngroupObjects`) so the UI and the unit tests agree on the
 * exact payload that reaches the command engine. Returning `null` means "nothing to do" (an empty
 * selection, a group of fewer than two objects), and the caller leaves the document untouched.
 */
import { createObjectSize } from "@opub/core";
import type {
  AssetEntry,
  Command,
  CreatableKind,
  ImageFrameObject,
  PageObject,
  PageSetup,
  SetObjectStyle,
  ShapeObject,
  ZOrderOperation,
} from "@opub/core";

export interface ObjectPlacement {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Centres a newly inserted object on the page, at the size `CreateObject` would have used on its
 * own (`createObjectSize`) — a line keeps its schema-friendly zero height, a table its 3 × 3 box.
 */
export function objectPlacement(
  kind: CreatableKind,
  pageSetup: Pick<PageSetup, "widthPt" | "heightPt">,
): ObjectPlacement {
  const { width, height } = createObjectSize(kind);
  return {
    x: Math.max(0, Math.round((pageSetup.widthPt - width) / 2)),
    y: Math.max(0, Math.round((pageSetup.heightPt - height) / 2)),
    width,
    height,
  };
}

export interface CreateObjectInput extends Partial<ObjectPlacement> {
  pageId: string;
  id: string;
  kind: CreatableKind;
  pageSetup: Pick<PageSetup, "widthPt" | "heightPt">;
  name?: string;
  text?: string;
  /** Existing asset for an image frame. */
  assetId?: string;
  /** Asset metadata to declare in the same step as an image frame (see `CreateObject`). */
  asset?: AssetEntry;
}

/** One `CreateObject` command, placed at the centre of the page unless the caller says otherwise. */
export function createObjectCommand(input: CreateObjectInput): Command {
  const placement = objectPlacement(input.kind, input.pageSetup);
  return {
    type: "CreateObject",
    pageId: input.pageId,
    id: input.id,
    kind: input.kind,
    x: input.x ?? placement.x,
    y: input.y ?? placement.y,
    width: input.width ?? placement.width,
    height: input.height ?? placement.height,
    ...(input.name === undefined ? {} : { name: input.name }),
    ...(input.text === undefined ? {} : { text: input.text }),
    ...(input.assetId === undefined ? {} : { assetId: input.assetId }),
    ...(input.asset === undefined ? {} : { asset: input.asset }),
  };
}

/** One `DeleteObjects` command, or `null` for an empty selection. */
export function deleteObjectsCommand(pageId: string, ids: readonly string[]): Command | null {
  if (ids.length === 0) return null;
  return { type: "DeleteObjects", pageId, objectIds: [...ids] };
}

/** One `SetObjectsZOrder` command, or `null` for an empty selection. */
export function zOrderCommand(
  pageId: string,
  ids: readonly string[],
  operation: ZOrderOperation,
): Command | null {
  if (ids.length === 0) return null;
  return { type: "SetObjectsZOrder", pageId, objectIds: [...ids], operation };
}

/** One `SetObjectLocked` command, or `null` for an empty selection. Works on locked objects too. */
export function setObjectLockedCommand(
  pageId: string,
  ids: readonly string[],
  locked: boolean,
): Command | null {
  if (ids.length === 0) return null;
  return { type: "SetObjectLocked", pageId, objectIds: [...ids], locked };
}

/** One `GroupObjects` command; grouping needs at least two sibling objects. */
export function groupObjectsCommand(pageId: string, ids: readonly string[]): Command | null {
  if (ids.length < 2) return null;
  return { type: "GroupObjects", pageId, objectIds: [...ids] };
}

/** One `UngroupObjects` command for the selected groups, or `null` when none is selected. */
export function ungroupObjectsCommand(
  pageId: string,
  objects: readonly PageObject[],
): Command | null {
  const groupIds = objects.filter((object) => object.type === "group").map((object) => object.id);
  if (groupIds.length === 0) return null;
  return { type: "UngroupObjects", pageId, groupIds };
}

/** True when every selected object is locked, so the inspector offers Unlock rather than Lock. */
export function allLocked(objects: readonly PageObject[]): boolean {
  return objects.length > 0 && objects.every((object) => object.locked);
}

/** The axis a Flip Horizontal / Flip Vertical action mirrors (#483). */
export type FlipAxis = "horizontal" | "vertical";

/**
 * The `SetObjectStyle` commands that toggle one flip axis on each selected object (#483).
 *
 * One command per object, matching every other style write in the app: `SetObjectStyle` is
 * per-object by design, and each flip lands in the undo history as its own step.
 *
 * The flag is *toggled*, not set, because Flip Horizontal is a mirror applied to whatever the
 * object currently is: invoking it twice returns the object to its unflipped state, which is what
 * every design tool's Flip does. An object that has never been flipped has the field absent (the
 * schema's "not flipped"), so the toggle writes `true` there instead of `false`; flipping back
 * writes `false`, which the schema and both renderers read exactly like an absent flag, so the ink
 * is that of a never-flipped object even though the field is present in the JSON.
 *
 * A flip is a style, never geometry: `x`/`y`/`width`/`height` are untouched (see `flip.ts`), so a
 * flipped object hit-tests and resizes exactly where it did before.
 */
export function flipObjectsCommand(
  pageId: string,
  objects: readonly PageObject[],
  axis: FlipAxis,
): SetObjectStyle[] {
  const field = axis === "horizontal" ? "flipX" : "flipY";
  const commands: SetObjectStyle[] = [];
  for (const object of objects) {
    if (!canFlip(object)) continue;
    const current = field === "flipX" ? object.flipX : object.flipY;
    const style: Record<string, unknown> =
      current === true ? { [field]: false } : { [field]: true };
    commands.push({ type: "SetObjectStyle", pageId, objectId: object.id, style });
  }
  return commands;
}

/**
 * True for the object kinds the flip flags live on, per the schema: shapes and image frames.
 *
 * Text frames, tables and groups have no `flipX`/`flipY` in the Zod schema, so `SetObjectStyle`
 * would refuse the merge; the menu hides the action rather than offering a command that errors.
 */
export function canFlip(object: PageObject): object is ShapeObject | ImageFrameObject {
  return object.type === "shape" || object.type === "image";
}
