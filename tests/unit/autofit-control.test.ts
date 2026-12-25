/**
 * The Auto-fit select (#264): one command, one undo step.
 *
 * The control's whole contract is `autoFitCommand` — one `SetObjectStyle` addressed to the frame's
 * real page — so this test exercises it through the web document store instead of the DOM, and then
 * reads the undo identity: a single `store.undo()` must restore the document that existed *before*
 * the command, deep-equal and key-for-key. Markup is asserted separately (the select the Inspector
 * mounts), never used as a proxy for the edit.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { autoFitOf, type Document, type TextFrameObject } from "@opub/core";

import { AutoFitControl, autoFitCommand } from "../../apps/web/src/components/AutoFitControl.js";
import { useDocumentStore } from "../../apps/web/src/state/documentStore.js";
import { createStarterDocument } from "../../apps/web/src/state/starterDocument.js";

/** Starter document with the store reset to a clean, undoable-from-here state. */
function selectBodyFrame(): { pageId: string; frame: TextFrameObject; before: string } {
  useDocumentStore.getState().setDocument(createStarterDocument());
  const document = useDocumentStore.getState().document;
  const page = document.pages[0]!;
  return {
    pageId: page.id,
    frame: textFrame(document, "body-frame"),
    before: JSON.stringify(document),
  };
}

/** Page 1's named text frame, typed so `autoFit` is visible without a cast. */
function textFrame(document: Document, id: string): TextFrameObject {
  const frame = document.pages[0]!.objects.find(
    (object) => object.type === "text" && object.id === id,
  );
  if (frame === undefined || frame.type !== "text") {
    throw new Error(`${id} is not a text frame on page 1`);
  }
  return frame;
}

describe("AutoFitControl (#264)", () => {
  it("renders the Inspector select with both modes and the frame's current value", () => {
    const { pageId, frame } = selectBodyFrame();
    const markup = renderToStaticMarkup(
      createElement(AutoFitControl, { frame, pageId, key: "autofit" }),
    );

    expect(markup).toContain('data-testid="text-autofit"');
    expect(markup).toContain('aria-label="Text auto-fit"');
    expect(markup).toContain('value="none"');
    // The current mode is the selected option, so the select renders the document's value.
    expect(markup).toContain('<option value="none" selected="">None</option>');
    expect(markup).toContain('<option value="shrink-to-fit">Shrink to fit</option>');
  });

  it("issues one SetObjectStyle and undo restores the previous document", () => {
    const { pageId, frame, before } = selectBodyFrame();
    const store = () => useDocumentStore.getState();
    expect(store().canUndo).toBe(false);

    const command = autoFitCommand(pageId, frame.id, "shrink-to-fit");
    expect(command).toEqual({
      type: "SetObjectStyle",
      pageId,
      objectId: "body-frame",
      style: { autoFit: "shrink-to-fit" },
    });

    store().executeCommand(command);
    const appliedFrame = textFrame(store().document, "body-frame");
    expect(appliedFrame.autoFit).toBe("shrink-to-fit");
    expect(autoFitOf(appliedFrame)).toBe("shrink-to-fit");

    // Exactly one history entry: one undo is enough, and it lands on the pre-command document.
    expect(store().canUndo).toBe(true);
    store().undo();
    expect(JSON.stringify(store().document)).toBe(before);
    expect(store().canUndo).toBe(false);

    const restoredFrame = textFrame(store().document, "body-frame");
    expect(restoredFrame.autoFit).toBeUndefined();
    expect(autoFitOf(restoredFrame)).toBe("none");
  });
});
