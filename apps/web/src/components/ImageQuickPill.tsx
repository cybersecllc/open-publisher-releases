/**
 * The compact floating `Replace | Crop` pill for a selected image frame (#273).
 *
 * Non-technical users coming from Publisher expect the photo actions where they are looking — on
 * the frame — instead of in the right-hand Inspector. The pill is pure chrome: Replace opens the
 * same native file picker path the Inspector and canvas menu use (`readImageAsset` → asset
 * side-car → `ReplaceImageAsset`, one undoable command), and Crop toggles the existing on-canvas
 * crop mode. It deliberately owns no document state.
 *
 * Placement is viewport UI: the frame's page-point box is mapped through the pasteboard's pan and
 * zoom (`quickPillPlacement`), so the pill stays a constant size at any zoom and simply moves with
 * the page. It is rendered outside the transformed page stack for exactly that reason.
 */
import type { Document, Page } from "@opub/core";
import { useRef, useState } from "react";

import { useAssetStore } from "../io/assetStore.js";
import { readImageAsset } from "../io/imageAsset.js";
import { useIoStore } from "../io/index.js";
import { pagePosition, useDocumentStore } from "../state/documentStore.js";
import {
  quickPillBounds,
  quickPillFrame,
  quickPillPlacement,
  QUICK_PILL_HEIGHT,
  QUICK_PILL_WIDTH,
} from "../selection/imageQuickPill.js";

const BUTTON =
  "px-2.5 py-1 text-xs font-medium text-neutral-200 hover:bg-neutral-700 disabled:cursor-not-allowed disabled:text-neutral-500";

export interface ImageQuickPillProps {
  document: Document;
  page: Page;
  pageIndex: number;
}

export function ImageQuickPill({ document, page, pageIndex }: ImageQuickPillProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [replacing, setReplacing] = useState(false);

  const selectedObjectIds = useDocumentStore((state) => state.selectedObjectIds);
  const zoom = useDocumentStore((state) => state.zoom);
  const pan = useDocumentStore((state) => state.pan);
  const viewport = useDocumentStore((state) => state.viewport);
  const cropObjectId = useDocumentStore((state) => state.cropObjectId);

  const frame = quickPillFrame(page, selectedObjectIds);
  if (frame === null) return null;

  const position = pagePosition(document, pageIndex);
  const bounds = quickPillBounds(frame);
  const placement = quickPillPlacement({
    bounds,
    pageLeftPt: position.leftPt,
    pageTopPt: position.topPt,
    pan,
    zoom,
    viewport,
  });
  const cropping = cropObjectId === frame.id;

  const replaceImage = async (file: File) => {
    setReplacing(true);
    try {
      const { asset, bytes } = await readImageAsset(file);
      // Bytes go into the side-car before the command declares the asset, exactly like Replace
      // image in the context menu: a failed command never leaves an orphaned declaration behind,
      // and the declared `sha256` always names bytes that are actually stored.
      useAssetStore.getState().setAsset(asset.id, bytes);
      useDocumentStore.getState().executeCommand({
        type: "ReplaceImageAsset",
        pageId: page.id,
        objectId: frame.id,
        asset,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      useIoStore.getState().showError({
        title: "This image couldn’t be used",
        message: `Open Publisher couldn’t use “${file.name}” as an image. ${detail}`,
        details: `File: ${file.name}\nDetails: ${detail}`,
      });
    } finally {
      setReplacing(false);
      // Reset so re-picking the same file after fixing it fires `change` again.
      if (fileInputRef.current !== null) fileInputRef.current.value = "";
    }
  };

  const toggleCrop = () => {
    useDocumentStore.getState().setCropObject(cropping ? null : frame.id);
  };

  return (
    <div
      data-testid="image-quick-pill"
      data-object-id={frame.id}
      data-cropping={cropping ? "true" : "false"}
      data-replacing={replacing ? "true" : "false"}
      data-placement={placement.below ? "below" : "above"}
      role="toolbar"
      aria-label="Image actions"
      className="pointer-events-auto absolute z-40 flex items-center overflow-hidden rounded border border-neutral-600 bg-neutral-800 shadow-lg"
      style={{
        left: placement.left,
        top: placement.top,
        width: QUICK_PILL_WIDTH,
        height: QUICK_PILL_HEIGHT,
      }}
      // A press on the pill is a press on a control, never the start of a canvas gesture.
      onPointerDown={(event) => event.stopPropagation()}
    >
      <button
        type="button"
        data-testid="image-pill-replace"
        disabled={replacing}
        title="Replace this photo"
        className={BUTTON}
        onClick={() => fileInputRef.current?.click()}
      >
        {replacing ? "Replacing…" : "Replace"}
      </button>
      <span aria-hidden="true" className="h-4 w-px shrink-0 bg-neutral-600" />
      <button
        type="button"
        data-testid="image-pill-crop"
        title={cropping ? "Finish cropping this photo" : "Crop or pan this photo"}
        aria-pressed={cropping}
        className={BUTTON}
        onClick={toggleCrop}
      >
        {cropping ? "Done" : "Crop"}
      </button>
      <input
        ref={fileInputRef}
        data-testid="image-pill-replace-input"
        type="file"
        accept="image/png,image/jpeg,image/webp,image/svg+xml"
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (file !== undefined) void replaceImage(file);
        }}
      />
    </div>
  );
}
