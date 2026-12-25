/**
 * Overflow badge (issue #194): the pure predicate behind the on-canvas red `+` and the non-printing
 * guarantee it rests on.
 *
 * The predicate is the interesting half: only the **last** frame of a chain whose `FrameLayout`
 * reports `hasOverflow` may carry a badge. The layout engine sets that flag on the tail only, and
 * `overflowBadges` checks the document's own chain as well, so a mid-chain frame or a stale layout
 * can never badge.
 *
 * The second half asserts the badge is editor chrome: it lives in `apps/web/src/selection` only and
 * no file it is made of imports `@opub/pdf`, so it cannot be painted into a PDF.
 */
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type { Document } from "@opub/core";
import { layoutDocument } from "@opub/layout";
import { describe, expect, it } from "vitest";

import {
  cancelLinkGesture,
  flowConnectors,
  overflowBadges,
  pendingLinkFrom,
  startLinkGesture,
} from "../../apps/web/src/selection/textFlow.js";
import { useDocumentStore } from "../../apps/web/src/state/documentStore.js";
import { createStarterDocument } from "../../apps/web/src/state/starterDocument.js";
import { loadTestRegistry } from "../../packages/layout/test/helpers.js";

const registry = await loadTestRegistry();

/** Starter document with `height` making the body frame overflow its two-paragraph story. */
function overflowingDocument(): Document {
  useDocumentStore.getState().setDocument(createStarterDocument());
  const store = useDocumentStore.getState();
  // A chain: the title story flows into the body frame, which is now the chain tail.
  store.linkFrames("title-frame", "body-frame");
  const pageId = useDocumentStore.getState().document.pages[0]!.id;
  useDocumentStore.getState().executeCommand({
    type: "SetObjectGeometry",
    pageId,
    objects: [{ id: "body-frame", height: 20 }],
  });
  return useDocumentStore.getState().document;
}

describe("overflow badge predicate", () => {
  it("no badge when the document fits", () => {
    useDocumentStore.getState().setDocument(createStarterDocument());
    const document = useDocumentStore.getState().document;
    expect(overflowBadges(document, layoutDocument(document, registry))).toEqual([]);
  });

  it("badges only the chain tail whose FrameLayout reports hasOverflow", () => {
    const document = overflowingDocument();
    const layout = layoutDocument(document, registry);

    const badges = overflowBadges(document, layout);
    expect(badges.map((badge) => badge.frameId)).toEqual(["body-frame"]);
    const badge = badges[0]!;
    expect(badge.pageIndex).toBe(0);

    // The head stops early (`endCursor` set) but is not the overflow point: no badge, no error.
    const head = layout.frames.find((frame) => frame.frameId === "title-frame");
    expect(head?.hasOverflow).toBe(false);

    // The badge sits inside the frame's bottom-right corner, in page points.
    const frame = document.pages[0]!.objects.find((object) => object.id === "body-frame");
    expect(frame).toMatchObject({ type: "text" });
    if (frame?.type !== "text") throw new Error("body-frame is not a text frame");
    expect(badge.box).toEqual({
      x: frame.x,
      y: frame.y,
      width: frame.width,
      height: frame.height,
    });
    expect(badge.x).toBeGreaterThan(badge.box.x + badge.box.width / 2);
    expect(badge.y).toBeGreaterThan(badge.box.y);
    expect(badge.y).toBeLessThan(badge.box.y + badge.box.height);
  });

  it("never badges a mid-chain frame, even if a layout claims overflow for it", () => {
    const document = overflowingDocument();
    const layout = layoutDocument(document, registry);
    // Simulate an out-of-contract LayoutResult: the head reports overflow too.
    const forced = {
      ...layout,
      frames: layout.frames.map((frame) => ({
        ...frame,
        hasOverflow: frame.frameId === "title-frame" || frame.frameId === "body-frame",
      })),
    };

    expect(overflowBadges(document, forced).map((badge) => badge.frameId)).toEqual(["body-frame"]);
  });

  it("clears the badge once the chain tail fits again", () => {
    const document = overflowingDocument();
    const pageId = document.pages[0]!.id;
    useDocumentStore.getState().executeCommand({
      type: "SetObjectGeometry",
      pageId,
      objects: [{ id: "body-frame", height: 380 }],
    });

    const grown = useDocumentStore.getState().document;
    expect(overflowBadges(grown, layoutDocument(grown, registry))).toEqual([]);
  });
});

describe("text-flow chain indicator", () => {
  it("reads the existing nextFrameId pointer as one connector", () => {
    const document = overflowingDocument();
    const connectors = flowConnectors(document);

    expect(connectors.map((connector) => connector.fromFrameId)).toEqual(["title-frame"]);
    const connector = connectors[0]!;
    expect(connector.toFrameId).toBe("body-frame");
    expect(connector.fromPageIndex).toBe(0);
    expect(connector.toPageIndex).toBe(0);
    expect(connector.from.y).toBeLessThan(connector.to.y);
  });

  it("ignores a dangling pointer and unpainted masters", () => {
    useDocumentStore.getState().setDocument(createStarterDocument());
    expect(flowConnectors(useDocumentStore.getState().document)).toEqual([]);
  });
});

/**
 * The `Flow` toolbar toggle (#194). The connectors are optional chrome, so they are view state, not
 * document state: the flag must flip without an undo entry and without marking the file dirty. The
 * badge is deliberately not gated — an overflow must stay visible when the arrows are hidden.
 */
describe("the Flow view toggle", () => {
  it("toggles view state only: no document replacement, no history, no dirty flag", () => {
    useDocumentStore.getState().setDocument(createStarterDocument());
    const before = useDocumentStore.getState().document;
    expect(useDocumentStore.getState().showFlow).toBe(false);

    useDocumentStore.getState().setShowFlow(true);
    expect(useDocumentStore.getState().showFlow).toBe(true);
    expect(useDocumentStore.getState().document).toBe(before);
    expect(useDocumentStore.getState().canUndo).toBe(false);
    expect(useDocumentStore.getState().dirty).toBe(false);

    useDocumentStore.getState().setShowFlow(false);
    expect(useDocumentStore.getState().showFlow).toBe(false);
  });

  it("is wired from the toolbar through PageView to the overlay", () => {
    const overlay = readFileSync(
      fileURLToPath(new URL("../../apps/web/src/selection/TextFlowOverlay.tsx", import.meta.url)),
      "utf8",
    );
    // Connectors are gated; the badge and the link targets are not.
    expect(overlay).toContain("showChain");
    expect(overlay).toContain("showChain &&");

    const pageView = readFileSync(
      fileURLToPath(new URL("../../apps/web/src/components/PageView.tsx", import.meta.url)),
      "utf8",
    );
    expect(pageView).toContain("state.showFlow");
    expect(pageView).toContain("showChain={showFlow}");

    const toolbar = readFileSync(
      fileURLToPath(new URL("../../apps/web/src/components/Toolbar.tsx", import.meta.url)),
      "utf8",
    );
    expect(toolbar).toContain('data-testid="toggle-flow"');
    expect(toolbar).toContain("state.setShowFlow");
  });
});

describe("the click-to-link gesture", () => {
  it("opens no edit and no second command path", () => {
    useDocumentStore.getState().setDocument(createStarterDocument());
    const before = useDocumentStore.getState().document;

    startLinkGesture("body-frame");
    expect(pendingLinkFrom()).toBe("body-frame");
    // A gesture is transient UI state: the document and its history are untouched.
    expect(useDocumentStore.getState().document).toBe(before);
    expect(useDocumentStore.getState().canUndo).toBe(false);

    startLinkGesture("title-frame");
    expect(pendingLinkFrom()).toBe("title-frame");
    cancelLinkGesture();
    expect(pendingLinkFrom()).toBeNull();
  });

  it("is what the overlay paints: badge markup, candidates, and the one DocumentStore call", () => {
    const overlay = readFileSync(
      fileURLToPath(new URL("../../apps/web/src/selection/TextFlowOverlay.tsx", import.meta.url)),
      "utf8",
    );
    expect(overlay).toContain('data-testid="overflow-badge"');
    expect(overlay).toContain('data-testid="link-target"');
    expect(overlay).toContain("overflowBadges(document, layout)");
    expect(overlay).toContain("state.linkFrames");

    // The page mounts the overlay; the shell, not the PDF exporter, owns it.
    const pageView = readFileSync(
      fileURLToPath(new URL("../../apps/web/src/components/PageView.tsx", import.meta.url)),
      "utf8",
    );
    expect(pageView).toContain("<TextFlowOverlay");
  });
});

describe("the badge is editor chrome, never PDF content", () => {
  const selectionDir = new URL("../../apps/web/src/selection/", import.meta.url);

  it("imports nothing from @opub/pdf", () => {
    for (const file of ["textFlow.ts", "TextFlowOverlay.tsx"]) {
      const source = readFileSync(fileURLToPath(new URL(file, selectionDir)), "utf8");
      // No runtime or type import of the PDF side: chrome cannot be painted into a PDF.
      expect(source).not.toMatch(/from\s+["']@opub\/pdf|require\(\s*["']@opub\/pdf/);
    }
  });

  it("is never referenced from the PDF package's sources", () => {
    const pdfRoot = fileURLToPath(new URL("../../packages/pdf/src/", import.meta.url));
    const sources: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = `${dir}/${entry.name}`;
        if (entry.isDirectory()) walk(path);
        else if (entry.name.endsWith(".ts")) sources.push(readFileSync(path, "utf8"));
      }
    };
    walk(pdfRoot);

    expect(sources.length).toBeGreaterThan(0);
    for (const source of sources) {
      expect(source).not.toMatch(
        /overflow-badge|text-flow-overlay|TextFlowOverlay|canvas\/textFlow|selection\/textFlow/,
      );
    }
  });
});
