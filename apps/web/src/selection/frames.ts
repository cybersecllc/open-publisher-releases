/**
 * Linked-frame helpers for the Inspector (issue #29) — pure functions over the document, so the
 * chain the panel shows is the same chain `@opub/layout` flows text through, and the candidate
 * list mirrors exactly what the `LinkFrames` command accepts.
 *
 * The commands themselves are `@opub/core`'s (`LinkFrames`, `UnlinkFrames`); nothing here mutates
 * the document. `apps/web/src/state/documentStore.ts` dispatches them through the one command
 * engine, so a link or a break is undoable like any other edit.
 */
import type { Document, PageObject, TextFrameObject } from "@opub/core";

/** Every top-level text frame in the document, in document order (the layout's chain nodes). */
export function textFrames(document: Document): TextFrameObject[] {
  const frames: TextFrameObject[] = [];
  for (const page of document.pages) {
    for (const object of page.objects) {
      if (object.type === "text") frames.push(object);
    }
  }
  return frames;
}

/** Finds a top-level text frame by id, or `null` (master frames are not chain nodes). */
export function textFrameById(document: Document, id: string): TextFrameObject | null {
  return textFrames(document).find((frame) => frame.id === id) ?? null;
}

/** True for a text frame whose `prevFrameId` does not resolve, i.e. a chain head. */
function isChainHead(frame: TextFrameObject, frames: readonly TextFrameObject[]): boolean {
  const prevId = frame.prevFrameId ?? null;
  return prevId === null || !frames.some((candidate) => candidate.id === prevId);
}

/**
 * The ids of the chain `frameId` belongs to, head → tail. A frame outside any chain returns just
 * its own id; an unknown id returns `[]`.
 */
export function frameChainIds(document: Document, frameId: string): string[] {
  const frames = textFrames(document);
  const start = frames.find((frame) => frame.id === frameId);
  if (start === undefined) return [];

  const byId = new Map(frames.map((frame) => [frame.id, frame]));
  // Walk back to the head first: a chain may be addressed from its middle.
  let current: TextFrameObject = start;
  const backSeen = new Set<string>([current.id]);
  while (current.prevFrameId !== null && current.prevFrameId !== undefined) {
    const prev = byId.get(current.prevFrameId);
    if (prev === undefined || backSeen.has(prev.id)) break;
    backSeen.add(prev.id);
    current = prev;
  }

  const ids: string[] = [];
  const forwardSeen = new Set<string>();
  let node: TextFrameObject | undefined = current;
  while (node !== undefined && !forwardSeen.has(node.id)) {
    forwardSeen.add(node.id);
    ids.push(node.id);
    const nextId: string | null = node.nextFrameId ?? null;
    node = nextId === null ? undefined : byId.get(nextId);
  }
  return ids;
}

/** 0-based position of `frameId` in its chain, or `-1` when the frame does not exist. */
export function chainIndex(document: Document, frameId: string): number {
  return frameChainIds(document, frameId).indexOf(frameId);
}

/** The next frame id after `frameId`, or `null` at the end of the chain. */
export function nextFrameIdOf(document: Document, frameId: string): string | null {
  return textFrameById(document, frameId)?.nextFrameId ?? null;
}

/**
 * Frames that `frameId` may be linked to, matching `LinkFrames`'s rules: only a chain tail can be
 * extended, the target must be a chain head, and it must not already be in this frame's chain.
 */
export function linkCandidates(document: Document, frameId: string): TextFrameObject[] {
  const frames = textFrames(document);
  const from = frames.find((frame) => frame.id === frameId);
  if (from === undefined || (from.nextFrameId ?? null) !== null) return [];
  const chain = new Set(frameChainIds(document, frameId));
  return frames.filter(
    (candidate) =>
      candidate.id !== frameId && !chain.has(candidate.id) && isChainHead(candidate, frames),
  );
}

/** A human label for a candidate frame: its id plus the 1-based page it sits on. */
export function frameLabel(document: Document, frameId: string): string {
  const pageIndex = document.pages.findIndex((page) =>
    page.objects.some((object: PageObject) => object.id === frameId),
  );
  return pageIndex === -1 ? frameId : `${frameId} (page ${pageIndex + 1})`;
}
