import type { PageObject } from "@opub/core";

import { layerRows } from "../selection/layers.js";
import { useDocumentStore } from "../state/documentStore";
import { objectLabel } from "./objectLabels.js";

/**
 * The active page's objects, topmost first, with visibility and lock toggles per object (issue
 * #50, #27).
 *
 * Hiding an object is a `SetObjectStyle` command (`visible: false`) and locking one is a
 * `SetObjectLocked` command, so both are undoable and part of the document. A hidden or locked
 * object stays in this list and can still be selected here — the panel is the way back to an
 * object whose canvas hit-testing is off. Selecting a group's child row selects the group that
 * owns it, exactly as clicking the child on the canvas does.
 *
 * In master-edit mode (#34) the same list shows the *master's* objects instead, with the watermark
 * badge the master carries: a watermark master paints its objects behind every assigned page, so
 * the flag belongs next to the objects it applies to. Visibility and lock toggles are page-scoped
 * commands and are therefore offered only for page objects.
 *
 * Accessibility contract (#40, audit items A6/A7 in `docs/ACCESSIBILITY.md`): every per-row toggle
 * is a `aria-pressed` toggle whose **label names the object and the state it is in**, never the
 * action it would perform — a label that flips between "Hide"/"Show" cannot also carry a pressed
 * state without the two contradicting each other. The row's select button carries the same
 * `aria-pressed` semantics, because Shift-click adds and removes that object from a multi-selection
 * and the pressed state is exactly that membership. The list itself is named so the buttons do not
 * announce as an unlabelled set.
 *
 * Rows read as human labels, not ids (issue #218): `objectLabels.ts` derives them from the text
 * story, the asset filename, the shape kind and size, or the table/group shape, and the raw id
 * stays in `data-object-id` and in the select button's `title` for DOM hooks and debugging.
 */

function EyeIcon({ open }: { open: boolean }) {
  return open ? (
    <svg viewBox="0 0 16 16" aria-hidden="true" className="h-3.5 w-3.5" fill="none">
      <path
        d="M1.5 8s2.5-4.5 6.5-4.5S14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8Z"
        stroke="currentColor"
        strokeWidth="1.2"
      />
      <circle cx="8" cy="8" r="1.8" stroke="currentColor" strokeWidth="1.2" />
    </svg>
  ) : (
    <svg viewBox="0 0 16 16" aria-hidden="true" className="h-3.5 w-3.5" fill="none">
      <path
        d="M1.5 8s2.5-4.5 6.5-4.5S14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8Z"
        stroke="currentColor"
        strokeWidth="1.2"
        opacity="0.4"
      />
      <path d="M2 14 14 2" stroke="currentColor" strokeWidth="1.2" />
    </svg>
  );
}

function LockIcon({ locked }: { locked: boolean }) {
  return locked ? (
    <svg
      viewBox="0 0 16 16"
      aria-hidden="true"
      data-testid="layer-lock-icon"
      className="h-3.5 w-3.5"
      fill="none"
    >
      <rect x="3" y="7" width="10" height="7" rx="1.5" stroke="currentColor" strokeWidth="1.2" />
      <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" stroke="currentColor" strokeWidth="1.2" />
    </svg>
  ) : (
    <svg
      viewBox="0 0 16 16"
      aria-hidden="true"
      data-testid="layer-lock-icon"
      className="h-3.5 w-3.5"
      fill="none"
      opacity="0.45"
    >
      <rect x="3" y="7" width="10" height="7" rx="1.5" stroke="currentColor" strokeWidth="1.2" />
      <path d="M5.5 7V5a2.5 2.5 0 0 1 4.4-1.7" stroke="currentColor" strokeWidth="1.2" />
    </svg>
  );
}

export function LayersPanel() {
  const pageId = useDocumentStore((state) => state.document.pages[state.activePageIndex]?.id);
  const pageObjects: readonly PageObject[] = useDocumentStore(
    (state) => state.document.pages[state.activePageIndex]?.objects ?? [],
  );
  const master = useDocumentStore((state) =>
    state.masterEditId === null ? undefined : state.document.masterPages[state.masterEditId],
  );
  const selectedObjectIds = useDocumentStore((state) => state.selectedObjectIds);
  const stories = useDocumentStore((state) => state.document.stories);
  const assets = useDocumentStore((state) => state.document.assets);
  const setSelection = useDocumentStore((state) => state.setSelection);
  const toggleSelection = useDocumentStore((state) => state.toggleSelection);
  const executeCommand = useDocumentStore((state) => state.executeCommand);

  const editingMaster = master !== undefined;
  const objects: readonly PageObject[] = master?.objects ?? pageObjects;
  const watermark = master?.watermark === true;
  const rows = layerRows(objects);

  const toggleVisible = (object: PageObject) => {
    if (pageId === undefined) return;
    executeCommand({
      type: "SetObjectStyle",
      pageId,
      objectId: object.id,
      style: { visible: !object.visible },
    });
  };

  const toggleLocked = (object: PageObject) => {
    if (pageId === undefined) return;
    executeCommand({
      type: "SetObjectLocked",
      pageId,
      objectIds: [object.id],
      locked: !object.locked,
    });
  };

  return (
    <section className="min-h-0">
      <div className="mb-1 flex items-baseline justify-between gap-1 px-1">
        <h2 className="text-[11px] font-medium tracking-wide text-neutral-400 uppercase">Layers</h2>
        {editingMaster && (
          <span
            data-testid="layers-master-badge"
            title="Showing the master's objects; edits land in the command engine"
            className="truncate text-[10px] text-indigo-300"
          >
            {master.name}
          </span>
        )}
      </div>
      {watermark && (
        <p
          data-testid="layer-watermark-badge"
          title="Watermark master: painted behind page content"
          className="mb-1 w-fit rounded bg-amber-500/20 px-1 text-[10px] text-amber-200"
        >
          Watermark layer
        </p>
      )}
      {rows.length === 0 ? (
        <p className="px-1 text-neutral-400">
          {editingMaster ? "Empty master page" : "Empty page"}
        </p>
      ) : (
        <ul data-testid="layers-list" aria-label="Layers" className="flex flex-col gap-0.5">
          {rows.map(({ object, depth, selectionId }) => {
            const selected = selectedObjectIds.includes(selectionId);
            return (
              <li
                key={object.id}
                data-testid="layer-row"
                data-object-id={object.id}
                data-object-type={object.type}
                data-source={editingMaster ? "master" : "page"}
                data-visible={object.visible ? "true" : "false"}
                data-locked={object.locked ? "true" : "false"}
                data-selected={selected ? "true" : "false"}
                data-watermark={watermark ? "true" : "false"}
                data-depth={depth}
                data-selection-id={selectionId}
                className={`flex items-center gap-1 rounded ${
                  selected ? "bg-indigo-500/25 text-neutral-100" : "hover:bg-neutral-700/60"
                } ${object.visible ? "text-neutral-300" : "text-neutral-400 italic"}`}
                style={{ paddingLeft: depth * 10 }}
              >
                <button
                  type="button"
                  data-testid="layer-visibility"
                  aria-label={`${object.name ?? object.id}: ${object.visible ? "visible" : "hidden"}`}
                  aria-pressed={object.visible}
                  title={
                    editingMaster
                      ? "Page-scoped command: master objects are hidden by clearing their visible flag in the document"
                      : object.visible
                        ? "Hide on canvas and in export"
                        : "Show on canvas"
                  }
                  disabled={editingMaster}
                  onClick={(event) => {
                    event.stopPropagation();
                    toggleVisible(object);
                  }}
                  className="shrink-0 rounded p-0.5 text-neutral-400 hover:bg-neutral-600 hover:text-neutral-100 disabled:opacity-40 disabled:hover:bg-transparent"
                >
                  <EyeIcon open={object.visible} />
                </button>
                <button
                  type="button"
                  data-testid="layer-lock"
                  aria-label={`${object.name ?? object.id}: ${object.locked ? "locked" : "unlocked"}`}
                  aria-pressed={object.locked}
                  title={
                    editingMaster
                      ? "Page-scoped command: master objects are locked by clearing their locked flag in the document"
                      : object.locked
                        ? "Unlock this object"
                        : "Lock this object"
                  }
                  disabled={editingMaster}
                  onClick={(event) => {
                    event.stopPropagation();
                    toggleLocked(object);
                  }}
                  className={`shrink-0 rounded p-0.5 hover:bg-neutral-600 hover:text-neutral-100 disabled:opacity-40 disabled:hover:bg-transparent ${
                    object.locked ? "text-amber-300" : "text-neutral-400"
                  }`}
                >
                  <LockIcon locked={object.locked} />
                </button>
                <button
                  type="button"
                  data-testid="layer-select"
                  aria-pressed={selected}
                  title={`${object.id} — ${
                    depth > 0 ? "Selects the group that owns this child" : "Select on the canvas"
                  }`}
                  onClick={(event) => {
                    if (event.shiftKey) toggleSelection(selectionId);
                    else setSelection([selectionId]);
                  }}
                  className="min-w-0 flex-1 truncate py-0.5 text-left"
                >
                  <span className={object.visible ? "" : "line-through"}>
                    {objectLabel(object, { stories, assets })}
                  </span>
                  {object.locked && <span className="ml-1 text-amber-300">(locked)</span>}
                </button>
                {watermark && (
                  <span
                    data-testid="layer-object-watermark-badge"
                    title="Watermark master object"
                    className="shrink-0 rounded bg-amber-500/20 px-1 text-[9px] text-amber-200"
                  >
                    WM
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
