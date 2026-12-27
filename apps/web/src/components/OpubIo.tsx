import { createObjectSize, type ImageFrameObject } from "@opub/core";
import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { matchDocumentShortcut } from "../editing/shortcuts.js";
import { readImageAsset, isImageFile } from "../io/imageAsset.js";
import {
  installDesktopOpenHandling,
  installDesktopRecentDocuments,
  installUnsavedChangesCloseGuard,
  openOpubFile,
  registerFilePicker,
  requestOpenFilePicker,
  resolveUnsavedChanges,
  restoreAutosave,
  discardAutosave,
  dismissRestorePrompt,
  saveDocument,
  saveDocumentAs,
  startAutosaveAfterRestore,
  useAssetStore,
  useIoStore,
} from "../io/index.js";
import { printDocument } from "../print/index.js";
import { createObjectCommand } from "../selection/objectActions.js";
import { pagePointFromClient } from "../selection/interactions.js";
import { imageDropTarget, planImageDrop } from "../selection/imageDrop.js";
import { objectBounds } from "../selection/objects.js";
import { useDocumentStore } from "../state/documentStore.js";
import { newObjectId } from "../state/newDocument.js";
import { ErrorDialog, RestorePrompt, UnsavedChangesPrompt } from "./ErrorDialog";
import { ImportReportDialog } from "./ImportReportDialog";

/** The frame a dropped image gets, the same default the Insert → Image tool uses. */
const DROPPED_IMAGE_SIZE = createObjectSize("image");

/**
 * Where a dropped image lands, in page points: the frame centred on the pointer.
 *
 * `null` when the pointer is not over the active page — the pasteboard around it, another page, or
 * the window chrome — so the caller lets `CreateObject` centre the frame on the page instead. The
 * result is clamped so the frame stays inside the trim box even for a drop on the page margin.
 */
function droppedImagePlacement(
  clientX: number,
  clientY: number,
  widthPt: number,
  heightPt: number,
): { x: number; y: number } | null {
  const { activePageIndex } = useDocumentStore.getState();
  const pasteboard = globalThis.document.querySelector('[data-testid="pasteboard"]');
  const pageElement = pasteboard?.querySelector<HTMLElement>(
    `[data-page-index="${activePageIndex}"]`,
  );
  if (pageElement === null || pageElement === undefined) return null;

  const point = pagePointFromClient({ clientX, clientY }, pageElement, widthPt, heightPt);
  if (point.x < 0 || point.y < 0 || point.x > widthPt || point.y > heightPt) return null;

  const clamp = (value: number, max: number) => Math.max(0, Math.min(value, max));
  return {
    x: clamp(
      Math.round(point.x - DROPPED_IMAGE_SIZE.width / 2),
      widthPt - DROPPED_IMAGE_SIZE.width,
    ),
    y: clamp(
      Math.round(point.y - DROPPED_IMAGE_SIZE.height / 2),
      heightPt - DROPPED_IMAGE_SIZE.height,
    ),
  };
}

/** An image frame a drop would replace (or hit while locked), with the highlight box in viewport pixels. */
interface ReplaceTarget {
  readonly kind: "replace" | "locked";
  readonly pageId: string;
  readonly frame: ImageFrameObject;
  readonly highlight: { left: number; top: number; width: number; height: number };
}

/** The active page's DOM element (the pasteboard renders one per page). */
function activePageElement(): HTMLElement | null {
  const { activePageIndex } = useDocumentStore.getState();
  return globalThis.document.querySelector<HTMLElement>(
    `[data-testid="pasteboard"] [data-page-index="${activePageIndex}"]`,
  );
}

/**
 * The image frame a drop at this viewport point would replace — or would replace if it were not
 * locked — or `null` when the drop belongs on empty page space (a new frame, #200).
 *
 * Point-in-frame is decided in page points by the canvas's own hit-test (topmost, group as the
 * target; locked objects are reported rather than skipped), and the highlight is derived from the
 * same frame so the outline always sits on the frame the command will edit.
 */
function replaceTargetAt(clientX: number, clientY: number): ReplaceTarget | null {
  const state = useDocumentStore.getState();
  const page = state.document.pages[state.activePageIndex];
  const element = activePageElement();
  if (page === undefined || element === null) return null;

  const { widthPt, heightPt } = state.document.pageSetup;
  const point = pagePointFromClient({ clientX, clientY }, element, widthPt, heightPt);
  if (point.x < 0 || point.y < 0 || point.x > widthPt || point.y > heightPt) return null;

  const target = imageDropTarget(page, point);
  if (target === null) return null;

  const rect = element.getBoundingClientRect();
  const scaleX = rect.width === 0 ? 1 : rect.width / widthPt;
  const scaleY = rect.height === 0 ? 1 : rect.height / heightPt;
  const bounds = objectBounds(target.frame);
  return {
    kind: target.kind,
    pageId: page.id,
    frame: target.frame,
    highlight: {
      left: rect.left + bounds.x * scaleX,
      top: rect.top + bounds.y * scaleY,
      width: bounds.width * scaleX,
      height: bounds.height * scaleY,
    },
  };
}

/**
 * Applies a photo drop (issue #273): the file aimed at an existing image frame replaces that
 * frame's asset in place, and every other file is placed as a new frame (#200).
 *
 * Bytes go into the asset side-car first, exactly like Insert → Image, so `ReplaceImageAsset` and
 * `CreateObject` each carry their `AssetEntry` and stay a single history entry. `refit` makes the
 * new photo cover the frame with a centred crop instead of inheriting the old photo's pan. A file
 * that is not a readable image is reported as an image problem, never as an unreadable `.opub`
 * archive, and one bad file does not discard the rest of the drop.
 */
async function placeDroppedImages(
  files: readonly File[],
  target: ReplaceTarget | null,
  clientX: number,
  clientY: number,
): Promise<void> {
  const state = useDocumentStore.getState();
  const page = state.document.pages[state.activePageIndex];
  if (page === undefined) return;
  const { widthPt, heightPt } = state.document.pageSetup;
  const plan = planImageDrop(files, target?.frame ?? null);

  const failures: { file: File; detail: string }[] = [];
  const report = (file: File, error: unknown) => {
    failures.push({ file, detail: error instanceof Error ? error.message : String(error) });
  };

  if (plan.replace !== null && target !== null) {
    try {
      const { asset, bytes } = await readImageAsset(plan.replace);
      useAssetStore.getState().setAsset(asset.id, bytes);
      state.executeCommand({
        type: "ReplaceImageAsset",
        pageId: target.pageId,
        objectId: target.frame.id,
        asset,
        refit: true,
      });
      state.setSelection([target.frame.id]);
    } catch (error) {
      report(plan.replace, error);
    }
  }

  const base = droppedImagePlacement(clientX, clientY, widthPt, heightPt);
  for (const [index, file] of plan.place.entries()) {
    try {
      const { asset, bytes } = await readImageAsset(file);
      useAssetStore.getState().setAsset(asset.id, bytes);
      const id = newObjectId("image");
      // Each extra file of a multi-drop cascades a little so it is not hidden under the first.
      const cascade = index * 12;
      const placement =
        base === null
          ? {}
          : {
              x: Math.min(base.x + cascade, Math.max(0, widthPt - DROPPED_IMAGE_SIZE.width)),
              y: Math.min(base.y + cascade, Math.max(0, heightPt - DROPPED_IMAGE_SIZE.height)),
            };
      state.executeCommand(
        createObjectCommand({
          pageId: page.id,
          id,
          kind: "image",
          pageSetup: state.document.pageSetup,
          ...placement,
          assetId: asset.id,
          asset,
        }),
      );
      state.setSelection([id]);
    } catch (error) {
      report(file, error);
    }
  }

  const firstFailure = failures[0];
  if (firstFailure !== undefined) {
    const { file, detail } = firstFailure;
    useIoStore.getState().showError({
      title: "This image couldn’t be placed",
      message: `Open Publisher couldn’t use “${file.name}” as an image. ${detail}`,
      details: `File: ${file.name}\nDetails: ${detail}`,
    });
  }
}

/**
 * Mounts the `.opub` file layer into the editor shell: the hidden file input behind "File → Open",
 * drag-and-drop anywhere in the window, the Ctrl/Cmd+S, Ctrl/Cmd+Shift+S (Save As), Ctrl/Cmd+O and
 * Ctrl/Cmd+P shortcuts, the autosave loop, the two dialogs (error and restore), and the desktop
 * shell's "open this path" hand-offs (file association, command-line argument, cold-start queue).
 *
 * This is the only component that owns I/O side effects; everything it calls lives in
 * `apps/web/src/io` and is testable without a browser. It does not touch the pasteboard or the
 * selection — opening a file replaces the document through the same store action the shell uses,
 * while a dropped image is placed on the active page through the ordinary `CreateObject` command
 * (issue #200) and selects the new frame.
 */
export function OpubIo() {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepth = useRef(0);
  const [dragging, setDragging] = useState(false);
  // The frame a drop would replace (#273), for the "Drop to replace photo" outline. Only the frame
  // id is compared: `dragover` fires continuously, and re-rendering on each one would make the
  // canvas stutter.
  const [replaceTarget, setReplaceTarget] = useState<ReplaceTarget | null>(null);
  const replaceTargetId = useRef<string | null>(null);

  const dialog = useIoStore((state) => state.dialog);
  const dismissDialog = useIoStore((state) => state.dismissDialog);

  // The toolbar cannot reach this input directly, so it asks the registry to click it.
  useEffect(() => registerFilePicker(() => fileInputRef.current?.click()), []);

  // A `.opub` double-clicked in Explorer, passed on the command line, or queued before this
  // window existed arrives here as a bare path; the shell owns the event, the web layer owns the
  // bytes. A machine without the bridge never calls the handler (`desktopBridge()` gates it), so
  // a browser build listens and does nothing.
  useEffect(() => installDesktopOpenHandling(), []);

  // The shell's recent list is the authority on desktop (#478): read once at mount so a document
  // deleted while the editor was closed leaves File → Open Recent before the user clicks it. A
  // browser resolves without doing anything.
  useEffect(() => installDesktopRecentDocuments(), []);

  // `beforeunload` while dirty (#203): the browser's own "leave site?" prompt, armed from the
  // store's dirty flag so a save disarms it without this effect re-running.
  useEffect(() => installUnsavedChangesCloseGuard(), []);

  useEffect(() => {
    // Probe first, then autosave: the probe may raise the restore prompt, and autosave must not
    // overwrite the snapshot it is about to offer back (see `startAutosaveAfterRestore`).
    return startAutosaveAfterRestore();
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const action = matchDocumentShortcut(event);
      if (action === null) return;
      event.preventDefault();
      if (action === "save") saveDocument();
      // `Mod+Shift+S` (#470) always asks for a path — in the browser that is the same download,
      // in the desktop shell it is the native Save As dialog even when a path is tracked.
      else if (action === "saveAs") saveDocumentAs();
      else if (action === "open") requestOpenFilePicker();
      // Print is a browser/desktop action in both environments, so the editor's own handler is what
      // decides *which* print path runs — see `apps/web/src/print/printDocument.ts`. Named
      // explicitly rather than as a catch-all, so a future action cannot silently print.
      // #589: `printDocument` reports its own outcome through a toast, so a refusal needs no
      // second handler here — the catch only keeps a printed failure from reading as an unhandled
      // rejection in the console.
      else if (action === "print") void printDocument().catch(() => {});
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // Drops are accepted anywhere in the editor, including over the pages. Window-level listeners
  // (not an overlay) keep the page stack fully interactive while a drag is in flight.
  useEffect(() => {
    const carriesFiles = (event: DragEvent) =>
      Array.from(event.dataTransfer?.types ?? []).includes("Files");

    const clearReplaceTarget = () => {
      if (replaceTargetId.current === null) return;
      replaceTargetId.current = null;
      setReplaceTarget(null);
    };

    /** Tracks which frame the cursor is over so the canvas can say what the drop will do. */
    const trackReplaceTarget = (event: DragEvent) => {
      const next = replaceTargetAt(event.clientX, event.clientY);
      const nextId = next?.frame.id ?? null;
      if (nextId === replaceTargetId.current) return;
      replaceTargetId.current = nextId;
      setReplaceTarget(next);
    };

    const onDragEnter = (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      dragDepth.current += 1;
      setDragging(true);
    };
    const onDragOver = (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      // Required, or the browser navigates to the file instead of firing `drop`.
      event.preventDefault();
      if (event.dataTransfer !== null) event.dataTransfer.dropEffect = "copy";
      trackReplaceTarget(event);
    };
    const onDragLeave = (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (dragDepth.current === 0) {
        setDragging(false);
        clearReplaceTarget();
      }
    };
    const onDrop = (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      dragDepth.current = 0;
      setDragging(false);
      // Resolve the target from the drop point, not from the last `dragover`: the pointer may have
      // entered and dropped in one step, and the command must edit the frame the user released on.
      const target = replaceTargetAt(event.clientX, event.clientY);
      clearReplaceTarget();
      const files = Array.from(event.dataTransfer?.files ?? []);
      const documentFile = files.find((candidate) =>
        candidate.name.toLowerCase().endsWith(".opub"),
      );
      const images = files.filter((candidate) => isImageFile(candidate));
      // An image drop belongs on the page (#200), and lands *on* the frame under the cursor when
      // there is one (#273). Anything else keeps the `.opub` open path, with the first file as the
      // legacy fallback so an odd archive still gets the container's error.
      if (documentFile === undefined && images.length > 0) {
        // A locked frame (or an image inside a locked group) may not be edited; refusing here is
        // the same `object-locked` answer the command engine would give, but a command that is
        // silently swallowed would leave the user wondering why nothing happened.
        if (target?.kind === "locked") {
          useIoStore.getState().showError({
            title: "This image frame is locked",
            message:
              "Unlock the frame before replacing its photo. Dropping on a locked frame never changes it.",
            details: "Command error: object-locked",
          });
          return;
        }
        void placeDroppedImages(images, target, event.clientX, event.clientY);
        return;
      }
      const file = documentFile ?? files[0];
      if (file !== undefined) void openOpubFile(file);
    };

    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, []);

  const onChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    // Reset first: re-picking the same file (e.g. after fixing it) must fire `change` again.
    event.target.value = "";
    if (file !== undefined) void openOpubFile(file);
  };

  return (
    <>
      <input
        ref={fileInputRef}
        data-testid="file-input"
        type="file"
        accept=".opub,application/zip,application/octet-stream"
        hidden
        onChange={onChange}
      />

      {dragging && (
        <div
          data-testid="file-drop-overlay"
          className="pointer-events-none fixed inset-0 z-40 flex items-center justify-center bg-neutral-950/70"
        >
          <div className="rounded-lg border-2 border-dashed border-neutral-400 px-8 py-6 text-sm text-neutral-200">
            Drop an .opub document or image file
          </div>
        </div>
      )}

      {replaceTarget !== null && (
        <div
          data-testid="image-replace-target"
          data-kind={replaceTarget.kind}
          className={`pointer-events-none fixed z-50 flex items-start justify-center border-2 ${
            replaceTarget.kind === "locked"
              ? "border-amber-400 bg-amber-500/20"
              : "border-indigo-400 bg-indigo-500/20"
          }`}
          style={{
            left: replaceTarget.highlight.left,
            top: replaceTarget.highlight.top,
            width: replaceTarget.highlight.width,
            height: replaceTarget.highlight.height,
          }}
        >
          <span
            className={`mt-1 rounded px-2 py-0.5 text-xs font-medium text-white ${
              replaceTarget.kind === "locked" ? "bg-amber-700" : "bg-indigo-600"
            }`}
          >
            {replaceTarget.kind === "locked" ? "Frame is locked" : "Drop to replace photo"}
          </span>
        </div>
      )}

      {dialog?.kind === "error" && <ErrorDialog dialog={dialog} onClose={dismissDialog} />}
      {dialog?.kind === "restore" && (
        <RestorePrompt
          dialog={dialog}
          onRestore={restoreAutosave}
          onDiscard={discardAutosave}
          onDismiss={dismissRestorePrompt}
        />
      )}
      {dialog?.kind === "unsaved" && (
        // Escape / backdrop are Cancel: the prompt must never be the thing that discards edits.
        <UnsavedChangesPrompt
          dialog={dialog}
          onSave={() => resolveUnsavedChanges("save")}
          onDiscard={() => resolveUnsavedChanges("discard")}
          onCancel={() => resolveUnsavedChanges("cancel")}
        />
      )}
      {dialog?.kind === "import-report" && (
        <ImportReportDialog dialog={dialog} onClose={dismissDialog} />
      )}
    </>
  );
}
