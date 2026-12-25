/**
 * Linked frames (issue #29): the pure chain helpers the Inspector renders from, and the command
 * wiring behind its Link / Break-link buttons.
 *
 * These are the assertions that can run without a browser. The E2E spec
 * (`tests/e2e/linked-frames.spec.ts`) owns the typing-through-the-chain half, which needs Chromium.
 */
import type { Document, TextFrameObject } from "@opub/core";
import { beforeEach, describe, expect, it } from "vitest";

import {
  chainIndex,
  frameChainIds,
  linkCandidates,
  nextFrameIdOf,
  textFrameById,
  textFrames,
} from "../../apps/web/src/selection/frames.js";
import { useDocumentStore } from "../../apps/web/src/state/documentStore.js";
import { createStarterDocument } from "../../apps/web/src/state/starterDocument.js";

function resetStore(): void {
  useDocumentStore.getState().setDocument(createStarterDocument());
}

function frame(document: Document, id: string): TextFrameObject {
  const found = textFrameById(document, id);
  if (found === null) throw new Error(`no text frame ${id}`);
  return found;
}

describe("chain helpers", () => {
  let document: Document;

  beforeEach(() => {
    resetStore();
    document = useDocumentStore.getState().document;
  });

  it("finds both page-owned text frames and ignores the master footer", () => {
    // The master page's footer is painted per page but is not a chain node (layout skips it).
    expect(textFrames(document).map((candidate) => candidate.id)).toEqual([
      "title-frame",
      "body-frame",
    ]);
    expect(textFrameById(document, "master-footer")).toBeNull();
  });

  it("reads a chain head to tail from any member and indexes it", () => {
    useDocumentStore.getState().linkFrames("title-frame", "body-frame");

    const linked = useDocumentStore.getState().document;
    expect(frameChainIds(linked, "body-frame")).toEqual(["title-frame", "body-frame"]);
    expect(chainIndex(linked, "body-frame")).toBe(1);
    expect(chainIndex(linked, "title-frame")).toBe(0);
    expect(nextFrameIdOf(linked, "title-frame")).toBe("body-frame");
    expect(nextFrameIdOf(linked, "body-frame")).toBeNull();
  });

  it("offers only chain heads that are not already in this frame's chain", () => {
    // Before linking: body-frame is the only candidate for title-frame.
    expect(linkCandidates(document, "title-frame").map((candidate) => candidate.id)).toEqual([
      "body-frame",
    ]);

    useDocumentStore.getState().linkFrames("title-frame", "body-frame");
    const linked = useDocumentStore.getState().document;

    // A chain tail with nothing left to link to, and a mid-chain frame that may not be extended.
    expect(linkCandidates(linked, "title-frame")).toEqual([]);
    expect(linkCandidates(linked, "body-frame")).toEqual([]);
  });
});

describe("link commands through the store", () => {
  beforeEach(resetStore);

  it("LinkFrames sets both pointers and undo clears them", () => {
    const store = useDocumentStore.getState();
    store.linkFrames("title-frame", "body-frame");

    const linked = useDocumentStore.getState().document;
    expect(frame(linked, "title-frame").nextFrameId).toBe("body-frame");
    expect(frame(linked, "body-frame").prevFrameId).toBe("title-frame");
    expect(useDocumentStore.getState().canUndo).toBe(true);

    useDocumentStore.getState().undo();
    const undone = useDocumentStore.getState().document;
    expect(frame(undone, "title-frame").nextFrameId ?? null).toBeNull();
    expect(frame(undone, "body-frame").prevFrameId ?? null).toBeNull();
  });

  it("UnlinkFrames severs the chain and leaves both frames standalone", () => {
    const store = useDocumentStore.getState();
    store.linkFrames("title-frame", "body-frame");
    useDocumentStore.getState().unlinkFrames("title-frame");

    const unlinked = useDocumentStore.getState().document;
    expect(nextFrameIdOf(unlinked, "title-frame")).toBeNull();
    expect(frame(unlinked, "body-frame").prevFrameId ?? null).toBeNull();
    expect(frameChainIds(unlinked, "body-frame")).toEqual(["body-frame"]);
  });

  it("refuses a self-link and a second link from a frame that already has a next frame", () => {
    const store = useDocumentStore.getState();
    store.linkFrames("title-frame", "title-frame");
    expect(nextFrameIdOf(useDocumentStore.getState().document, "title-frame")).toBeNull();

    useDocumentStore.getState().linkFrames("title-frame", "body-frame");
    // title-frame is no longer the chain tail; re-linking it must not rewrite the chain.
    useDocumentStore.getState().linkFrames("title-frame", "body-frame");
    expect(nextFrameIdOf(useDocumentStore.getState().document, "title-frame")).toBe("body-frame");
  });
});
