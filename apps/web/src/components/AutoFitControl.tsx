/**
 * The "Auto-fit" select in the text-frame Inspector (#264).
 *
 * A presentational control with one job: turn the chosen mode into a typed `SetObjectStyle`
 * command. It never scales text itself — the layout engine reads `autoFit` from the frame and does
 * the shrinking, so the canvas and the PDF show the same runs. Keeping the command in its own
 * function is what lets the unit test assert the exact payload (`{ autoFit }`, addressed to the
 * frame's real page) without a DOM, and what keeps undo working: `SetObjectStyle` is the same
 * undoable command every other styleable field uses.
 */
import { useEffect, useState } from "react";

import { autoFitOf, type AutoFitMode, type SetObjectStyle, type TextFrameObject } from "@opub/core";

import { useDocumentStore } from "../state/documentStore";

/** The one command the select issues. `pageId` is the page that actually holds the frame. */
export function autoFitCommand(
  pageId: string,
  objectId: string,
  autoFit: AutoFitMode,
): SetObjectStyle {
  return { type: "SetObjectStyle", pageId, objectId, style: { autoFit } };
}

/** Auto-fit select for one text frame: `None` / `Shrink to fit`. */
export function AutoFitControl({ frame, pageId }: { frame: TextFrameObject; pageId: string }) {
  const executeCommand = useDocumentStore((state) => state.executeCommand);
  // Local mirror of the select so the control reflects what was chosen even before the engine's
  // document round-trip re-renders the panel; the document stays the source of truth.
  const current = autoFitOf(frame);
  const [value, setValue] = useState<AutoFitMode>(current);
  useEffect(() => setValue(current), [current]);

  return (
    <label className="flex items-center justify-between gap-2">
      <span className="text-neutral-400">Auto-fit</span>
      <select
        data-testid="text-autofit"
        aria-label="Text auto-fit"
        value={value}
        onChange={(event) => {
          const next = event.target.value as AutoFitMode;
          setValue(next);
          executeCommand(autoFitCommand(pageId, frame.id, next));
        }}
        className="rounded border border-neutral-600 bg-neutral-900 px-1 py-0.5 text-neutral-200"
      >
        <option value="none">None</option>
        <option value="shrink-to-fit">Shrink to fit</option>
      </select>
    </label>
  );
}
