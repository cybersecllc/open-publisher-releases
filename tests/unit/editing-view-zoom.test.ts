/**
 * The zoom chords (#470): `Mod+=` / `Mod++`, `Mod+-` and `Mod+0`, through the real store.
 *
 * `runViewAction` is what `EditingLayer` calls for the `zoomIn` / `zoomOut` / `zoomReset` actions,
 * and it is the same entry point the status bar's `+`, `-` and `100 %` buttons reach through the
 * store. Zoom is session state, so the assertions here are the ones a user sees — the zoom value
 * moves to the documented stop, it clamps at the documented range instead of running away, and the
 * document and its history are never touched.
 */
import { beforeEach, describe, expect, it } from "vitest";

import { runViewAction } from "../../apps/web/src/editing/EditingLayer.js";
import { ZOOM_MAX, ZOOM_MIN, useDocumentStore } from "../../apps/web/src/state/documentStore.js";
import { createStarterDocument } from "../../apps/web/src/state/starterDocument.js";

function zoom(): number {
  return useDocumentStore.getState().zoom;
}

function setZoomDirect(value: number): void {
  useDocumentStore.setState({ zoom: value });
}

beforeEach(() => {
  useDocumentStore.getState().setDocument(createStarterDocument());
  // `setDocument` replaces the document but leaves the view alone, so the zoom of the previous
  // test would leak into this one.
  useDocumentStore.setState({ selectedObjectIds: [], zoom: 1, pan: { x: 0, y: 0 } });
});

describe("runViewAction (#470)", () => {
  it("steps one zoom stop in, from the default 100 %", () => {
    expect(zoom()).toBe(1);

    expect(runViewAction("zoomIn")).toBe(true);
    // The next stop up, not an arbitrary increment: the same step the status bar's `+` takes.
    expect(zoom()).toBe(1.5);

    expect(runViewAction("zoomIn")).toBe(true);
    expect(zoom()).toBe(2);
  });

  it("steps one zoom stop out", () => {
    expect(runViewAction("zoomOut")).toBe(true);
    expect(zoom()).toBe(0.75);

    expect(runViewAction("zoomOut")).toBe(true);
    expect(zoom()).toBe(0.5);
  });

  it("resets to exactly 100 %, from above and from below", () => {
    setZoomDirect(3);
    expect(runViewAction("zoomReset")).toBe(true);
    expect(zoom()).toBe(1);

    setZoomDirect(0.25);
    expect(runViewAction("zoomReset")).toBe(true);
    expect(zoom()).toBe(1);

    // Already there: the chord matches, but the view did not change.
    expect(runViewAction("zoomReset")).toBe(false);
    expect(zoom()).toBe(1);
  });

  it("clamps at the documented range instead of running away", () => {
    setZoomDirect(ZOOM_MAX);
    expect(runViewAction("zoomIn")).toBe(false);
    expect(zoom()).toBe(ZOOM_MAX);

    setZoomDirect(ZOOM_MIN);
    expect(runViewAction("zoomOut")).toBe(false);
    expect(zoom()).toBe(ZOOM_MIN);

    // One step away from a limit still moves, and lands on the limit rather than past it.
    setZoomDirect(ZOOM_MAX / 2);
    expect(runViewAction("zoomIn")).toBe(true);
    expect(zoom()).toBeLessThanOrEqual(ZOOM_MAX);
    expect(zoom()).toBeGreaterThan(ZOOM_MAX / 2);
  });

  it("never touches the document, the dirty flag or the undo stack", () => {
    const before = useDocumentStore.getState().document;

    expect(runViewAction("zoomIn")).toBe(true);
    expect(runViewAction("zoomIn")).toBe(true);
    expect(runViewAction("zoomOut")).toBe(true);
    // From 1.5 back to 100 %, so the reset is a real change and not the already-there no-op.
    expect(runViewAction("zoomReset")).toBe(true);
    expect(zoom()).toBe(1);

    const after = useDocumentStore.getState();
    // Same document object: zoom is view state and must never be written to the `.opub`.
    expect(after.document).toBe(before);
    expect(after.dirty).toBe(false);
    expect(after.canUndo).toBe(false);
    expect(after.canRedo).toBe(false);
  });
});
