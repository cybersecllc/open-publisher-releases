import type { MasterPage, PageObject, TextFrameObject } from "@opub/core";

import { formatLength } from "../lib/format.js";
import {
  isUnchangedText,
  paragraphsFromEditorText,
  storyEditorText,
} from "../masters/masterText.js";
import { textFramesIn } from "../masters/masterPages.js";
import { useDocumentStore } from "../state/documentStore";
import { InspectorRow } from "./InspectorRow.js";

/** Finds a master object by id, descending into groups. */
function findMasterObject(objects: readonly PageObject[], id: string): PageObject | undefined {
  for (const object of objects) {
    if (object.id === id) return object;
    if (object.type === "group") {
      const child = findMasterObject(object.children, id);
      if (child !== undefined) return child;
    }
  }
  return undefined;
}

/**
 * In-place text editing for one master text frame.
 *
 * The textarea is controlled by the document (the story's text), not by local state, so undo in the
 * toolbar visibly rewrites the field. Each keystroke dispatches `UpdateText`; the engine coalesces
 * consecutive updates of the same story, so typing a word is one history entry.
 */
function MasterTextEditor({ frame }: { frame: TextFrameObject }) {
  const story = useDocumentStore((state) => state.document.stories[frame.storyId]);
  const executeCommand = useDocumentStore((state) => state.executeCommand);

  if (story === undefined) {
    return (
      <p data-testid="master-text-missing-story" className="text-amber-400">
        This frame references story “{frame.storyId}”, which the document does not have.
      </p>
    );
  }

  const value = storyEditorText(story);

  return (
    <label className="flex flex-col gap-1">
      <span className="text-neutral-400">Text</span>
      <textarea
        data-testid="master-text-editor"
        aria-label="Master text"
        rows={3}
        value={value}
        onChange={(event) => {
          const next = event.target.value;
          if (isUnchangedText(story, next)) return;
          executeCommand({
            type: "UpdateText",
            storyId: story.id,
            paragraphs: paragraphsFromEditorText(story, next),
          });
        }}
        className="w-full resize-y rounded border border-neutral-600 bg-neutral-900 px-1 py-0.5 font-mono text-[11px] text-neutral-200"
      />
      <span className="text-[10px] text-neutral-400">
        {"{{pageNumber}}"} and {"{{pageCount}}"} resolve per page; undo covers the edit.
      </span>
    </label>
  );
}

/**
 * Selection panel shown while master-edit mode is active (#34).
 *
 * Text content is editable through `UpdateText`, because a master's text lives in a story and that
 * command is user-visible and undoable today. Geometry, fills and the watermark flag are displayed
 * read-only: mutating them needs master-targeted commands (`MoveObjects` and friends are page-
 * scoped), so this slice reports the value instead of editing the document outside the engine.
 */
export function MasterEditInspector({ master }: { master: MasterPage }) {
  const unit = useDocumentStore((state) => state.document.displayUnit);
  const selectedObjectIds = useDocumentStore((state) => state.selectedObjectIds);

  const selected = selectedObjectIds
    .map((id) => findMasterObject(master.objects, id))
    .filter((object): object is PageObject => object !== undefined);

  const frames = textFramesIn(master.objects).length;

  if (selected.length === 0) {
    return (
      <div data-testid="inspector-master" className="flex flex-col gap-1">
        <p className="text-neutral-300">
          Editing master <span className="text-neutral-400">{master.name}</span>
        </p>
        <p className="text-neutral-400">
          Select one of its {master.objects.length} object{master.objects.length === 1 ? "" : "s"}{" "}
          in the Layers list to edit its text.
        </p>
        <p className="text-[10px] text-neutral-400">
          {frames} text frame{frames === 1 ? "" : "s"} · objects paint behind every assigned page
        </p>
      </div>
    );
  }

  const primary = selected.length === 1 ? (selected[0] ?? null) : null;

  return (
    <div data-testid="inspector-master" className="flex flex-col gap-2">
      <p data-testid="inspector-master-selection-count" className="text-neutral-300">
        {selected.length} master object{selected.length === 1 ? "" : "s"} selected
      </p>
      {primary !== null && (
        <>
          <p className="text-neutral-300">
            <span className="text-neutral-400">{primary.type}</span> {primary.id}
          </p>
          <dl>
            <InspectorRow
              label="X"
              value={formatLength(primary.x, unit)}
              testId="inspector-master-x"
            />
            <InspectorRow
              label="Y"
              value={formatLength(primary.y, unit)}
              testId="inspector-master-y"
            />
            <InspectorRow
              label="Width"
              value={formatLength(primary.width, unit)}
              testId="inspector-master-width"
            />
            <InspectorRow
              label="Height"
              value={formatLength(primary.height, unit)}
              testId="inspector-master-height"
            />
          </dl>
          {primary.type === "text" ? (
            <MasterTextEditor frame={primary} />
          ) : (
            <p data-testid="inspector-master-readonly" className="text-[10px] text-neutral-400">
              Geometry of {primary.type} master objects is read-only in this slice: the command
              engine targets page objects, so writing a master object would bypass undo.
            </p>
          )}
        </>
      )}
    </div>
  );
}
