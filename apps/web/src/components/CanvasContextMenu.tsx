/**
 * The canvas right-click menu (#201).
 *
 * Non-technical users coming from Microsoft Publisher expect a right-click on a canvas object to
 * offer the quick actions — Cut, Copy, Paste, Duplicate, Arrange, Group/Ungroup, Lock/Unlock,
 * Replace image and Delete — instead of the browser's own menu.
 *
 * The menu is a *view*: every item dispatches the command helpers the toolbar, inspector and
 * keyboard shortcuts already use (`editing/editor.ts` for the clipboard, duplicate and delete;
 * `selection/objectActions.ts` for z-order, grouping and locks), so all of them land in the one
 * `DocumentStore` held by `state/documentStore.ts` and produce one undo entry each.
 *
 * Which items are offered follows the selection, exactly as the inspector does: Group needs two
 * objects, Ungroup needs a selected group, Replace image needs a single image frame, and the edits
 * the command engine refuses for a locked object (or a child of a locked group —
 * `assertUnlocked` walks the ancestors) are disabled rather than dispatched and rejected. That
 * matrix is `contextMenuAvailability` in `selection/contextMenu.ts`, asserted by
 * `tests/web-context-menu.test.ts`; this component only renders its flags.
 *
 * Placement is viewport UI, never document units: the anchor is a client-space point from the
 * `contextmenu` event, rendered relative to the pasteboard and clamped so the whole menu stays
 * inside the canvas viewport. Dismissal is click-away, Escape or choosing an item. The menu is a
 * real `role="menu"` with focusable `role="menuitem"` buttons: opening focuses the first item and
 * Up/Down/Home/End move between them.
 */
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import type { Command, ZOrderOperation } from "@opub/core";

import {
  copySelection,
  cutSelection,
  deleteSelection,
  duplicateSelection,
  pasteFromClipboard,
} from "../editing/editor.js";
import { useAssetStore } from "../io/assetStore.js";
import { readImageAsset } from "../io/imageAsset.js";
import {
  flipObjectsCommand,
  groupObjectsCommand,
  setObjectLockedCommand,
  ungroupObjectsCommand,
  zOrderCommand,
} from "../selection/objectActions.js";
import { contextMenuAvailability } from "../selection/contextMenu.js";
import { selectedObjects } from "../selection/objects.js";
import { useDocumentStore } from "../state/documentStore.js";

/** The pasteboard rectangle in client coordinates, used to place and clamp the menu. */
export interface CanvasContextMenuBounds {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface CanvasContextMenuProps {
  /** Client-space point of the `contextmenu` event. */
  anchor: { x: number; y: number };
  /** The pasteboard's client-space rectangle: the viewport the menu is clamped inside. */
  bounds: CanvasContextMenuBounds;
  onClose: () => void;
}

/** Space kept between the menu and the canvas edge. */
const EDGE_PX = 8;

const MENU_ITEM =
  "block w-full rounded px-3 py-1 text-left text-xs text-neutral-200 hover:bg-neutral-700 disabled:cursor-not-allowed disabled:text-neutral-500";

const MENU_HEADING =
  "px-3 pb-0.5 pt-1 text-[10px] font-medium tracking-wide text-neutral-400 uppercase";

export function CanvasContextMenu({ anchor, bounds, onClose }: CanvasContextMenuProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [offset, setOffset] = useState({
    left: anchor.x - bounds.left,
    top: anchor.y - bounds.top,
  });
  const [replacing, setReplacing] = useState(false);
  const [replaceError, setReplaceError] = useState<string | null>(null);

  const document = useDocumentStore((state) => state.document);
  const activePageIndex = useDocumentStore((state) => state.activePageIndex);
  const selectedObjectIds = useDocumentStore((state) => state.selectedObjectIds);
  const executeCommand = useDocumentStore((state) => state.executeCommand);

  const page = document.pages[activePageIndex];
  const selected = page === undefined ? [] : selectedObjects(page, selectedObjectIds);
  const pageId = page?.id;

  // The engine refuses edits to a locked object and to every child of a locked group; offering the
  // item anyway would only surface an `object-locked` error, so it is disabled up front. The whole
  // matrix lives in `selection/contextMenu.ts`, where the unit test asserts it.
  const available = contextMenuAvailability(selected, page?.objects ?? []);
  const replaceable = available.replaceImage;
  const replaceTarget = replaceable ? selected[0] : undefined;

  /** One command through the store's engine; `null` means the action was a no-op. */
  const run = (command: Command | null): void => {
    if (command !== null) executeCommand(command);
  };

  const closeAfter = (action: () => void) => {
    action();
    onClose();
  };

  const arrange = (operation: ZOrderOperation) => {
    if (pageId !== undefined) run(zOrderCommand(pageId, selectedObjectIds, operation));
  };

  /**
   * One flip per selected shape/image (#483). Each object is its own `SetObjectStyle`, so the loop
   * issues one command per object and each flip is its own undo step — the same contract the brand
   * kit's colour action follows. `selected` is the live objects, so the toggle reads the current
   * flag rather than assuming the object is unflipped.
   */
  const flip = (axis: "horizontal" | "vertical") => {
    if (pageId === undefined) return;
    for (const command of flipObjectsCommand(pageId, selected, axis)) run(command);
  };

  const replaceImage = async (file: File) => {
    if (replaceTarget === undefined || pageId === undefined) return;
    setReplacing(true);
    setReplaceError(null);
    try {
      const { asset, bytes } = await readImageAsset(file);
      // Bytes go to the side-car before the command declares the asset, so a failed command never
      // leaves an orphaned asset behind.
      useAssetStore.getState().setAsset(asset.id, bytes);
      executeCommand({ type: "ReplaceImageAsset", pageId, objectId: replaceTarget.id, asset });
      onClose();
    } catch (error) {
      setReplaceError(error instanceof Error ? error.message : "Could not read that image");
    } finally {
      setReplacing(false);
      if (fileInputRef.current !== null) fileInputRef.current.value = "";
    }
  };

  /** Wraps the menu inside the canvas viewport, measured once the real item list is rendered. */
  useLayoutEffect(() => {
    const element = containerRef.current;
    if (element === null) return;
    const settle = (value: number, size: number, extent: number): number => {
      const max = Math.max(EDGE_PX, extent - size - EDGE_PX);
      return Math.min(Math.max(value, EDGE_PX), max);
    };
    setOffset({
      left: settle(anchor.x - bounds.left, element.offsetWidth, bounds.width),
      top: settle(anchor.y - bounds.top, element.offsetHeight, bounds.height),
    });
  }, [
    anchor.x,
    anchor.y,
    bounds.left,
    bounds.top,
    bounds.width,
    bounds.height,
    selectedObjectIds.length,
    replacing,
    replaceError,
  ]);

  const menuItems = (): HTMLButtonElement[] =>
    Array.from(
      containerRef.current?.querySelectorAll<HTMLButtonElement>("[role='menuitem']") ?? [],
    );

  // Focus the first item so the menu is usable without a pointer; the buttons keep their platform
  // focus ring and Tab order, and Up/Down/Home/End walk them like a native menu.
  useEffect(() => {
    const first = menuItems().find((item) => !item.disabled);
    first?.focus();
  }, []);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // The pasteboard's window listener treats Escape as "clear selection"; closing the menu must
      // not also drop the selection the menu describes.
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.document.addEventListener("pointerdown", onPointerDown);
    window.document.addEventListener("keydown", onKeyDown);
    return () => {
      window.document.removeEventListener("pointerdown", onPointerDown);
      window.document.removeEventListener("keydown", onKeyDown);
    };
  }, [onClose]);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (
      event.key !== "ArrowDown" &&
      event.key !== "ArrowUp" &&
      event.key !== "Home" &&
      event.key !== "End"
    )
      return;
    const items = menuItems().filter((item) => !item.disabled);
    if (items.length === 0) return;
    const current = items.indexOf(event.target as HTMLButtonElement);
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? items.length - 1
          : current === -1
            ? 0
            : (current + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    items[next]?.focus();
    event.preventDefault();
    // The pasteboard nudges the selection from a window-level key listener, and these buttons are
    // not text-entry targets, so an ArrowDown left to bubble would move the selected object a point
    // per press while the user is only walking the menu. The menu owns its keys while it is open.
    event.stopPropagation();
  };

  return (
    <div
      ref={containerRef}
      data-testid="canvas-context-menu"
      role="menu"
      aria-label="Canvas actions"
      tabIndex={-1}
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={onKeyDown}
      style={{ position: "absolute", left: offset.left, top: offset.top }}
      className="z-50 w-60 rounded border border-neutral-600 bg-neutral-800 py-1 shadow-lg"
    >
      <button
        type="button"
        role="menuitem"
        data-testid="context-menu-cut"
        disabled={!available.cut}
        className={MENU_ITEM}
        onClick={() => closeAfter(() => void cutSelection())}
      >
        Cut
      </button>
      <button
        type="button"
        role="menuitem"
        data-testid="context-menu-copy"
        disabled={!available.copy}
        className={MENU_ITEM}
        onClick={() => closeAfter(() => void copySelection())}
      >
        Copy
      </button>
      <button
        type="button"
        role="menuitem"
        data-testid="context-menu-paste"
        disabled={!available.paste}
        className={MENU_ITEM}
        onClick={() => closeAfter(() => void pasteFromClipboard())}
      >
        Paste
      </button>
      <button
        type="button"
        role="menuitem"
        data-testid="context-menu-duplicate"
        disabled={!available.duplicate}
        className={MENU_ITEM}
        onClick={() => closeAfter(() => duplicateSelection())}
      >
        Duplicate
      </button>

      <div className="my-1 border-t border-neutral-700" role="separator" />
      <p className={MENU_HEADING} aria-hidden="true">
        Transform
      </p>
      <button
        type="button"
        role="menuitem"
        data-testid="context-menu-flip-horizontal"
        disabled={!available.flip}
        className={MENU_ITEM}
        onClick={() => closeAfter(() => flip("horizontal"))}
      >
        Flip horizontal
      </button>
      <button
        type="button"
        role="menuitem"
        data-testid="context-menu-flip-vertical"
        disabled={!available.flip}
        className={MENU_ITEM}
        onClick={() => closeAfter(() => flip("vertical"))}
      >
        Flip vertical
      </button>

      <div className="my-1 border-t border-neutral-700" role="separator" />
      <p className={MENU_HEADING} aria-hidden="true">
        Arrange
      </p>
      <button
        type="button"
        role="menuitem"
        data-testid="context-menu-front"
        disabled={!available.arrange}
        className={MENU_ITEM}
        onClick={() => closeAfter(() => arrange("front"))}
      >
        Bring to front
      </button>
      <button
        type="button"
        role="menuitem"
        data-testid="context-menu-forward"
        disabled={!available.arrange}
        className={MENU_ITEM}
        onClick={() => closeAfter(() => arrange("forward"))}
      >
        Bring forward
      </button>
      <button
        type="button"
        role="menuitem"
        data-testid="context-menu-backward"
        disabled={!available.arrange}
        className={MENU_ITEM}
        onClick={() => closeAfter(() => arrange("backward"))}
      >
        Send backward
      </button>
      <button
        type="button"
        role="menuitem"
        data-testid="context-menu-back"
        disabled={!available.arrange}
        className={MENU_ITEM}
        onClick={() => closeAfter(() => arrange("back"))}
      >
        Send to back
      </button>

      <div className="my-1 border-t border-neutral-700" role="separator" />
      <button
        type="button"
        role="menuitem"
        data-testid="context-menu-group"
        disabled={!available.group}
        className={MENU_ITEM}
        onClick={() =>
          closeAfter(() =>
            run(pageId === undefined ? null : groupObjectsCommand(pageId, selectedObjectIds)),
          )
        }
      >
        Group
      </button>
      <button
        type="button"
        role="menuitem"
        data-testid="context-menu-ungroup"
        disabled={!available.ungroup}
        className={MENU_ITEM}
        onClick={() =>
          closeAfter(() =>
            run(pageId === undefined ? null : ungroupObjectsCommand(pageId, selected)),
          )
        }
      >
        Ungroup
      </button>
      <button
        type="button"
        role="menuitem"
        data-testid="context-menu-lock"
        disabled={!available.lock}
        className={MENU_ITEM}
        onClick={() =>
          closeAfter(() =>
            run(
              pageId === undefined
                ? null
                : setObjectLockedCommand(pageId, selectedObjectIds, !available.unlock),
            ),
          )
        }
      >
        {available.unlock ? "Unlock" : "Lock"}
      </button>

      {replaceable && (
        <>
          <div className="my-1 border-t border-neutral-700" role="separator" />
          <button
            type="button"
            role="menuitem"
            data-testid="context-menu-replace-image"
            disabled={replacing}
            className={MENU_ITEM}
            onClick={() => fileInputRef.current?.click()}
          >
            {replacing ? "Replacing…" : "Replace image…"}
          </button>
          <input
            ref={fileInputRef}
            data-testid="context-menu-replace-input"
            type="file"
            accept="image/png,image/jpeg,image/webp,image/svg+xml"
            className="hidden"
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file !== undefined) void replaceImage(file);
            }}
          />
          {replaceError !== null && (
            <p
              data-testid="context-menu-replace-error"
              className="px-3 py-1 text-[10px] text-red-400"
            >
              {replaceError}
            </p>
          )}
        </>
      )}

      <div className="my-1 border-t border-neutral-700" role="separator" />
      <button
        type="button"
        role="menuitem"
        data-testid="context-menu-delete"
        disabled={!available.delete}
        className={MENU_ITEM}
        onClick={() => closeAfter(() => deleteSelection())}
      >
        Delete
      </button>
    </div>
  );
}
