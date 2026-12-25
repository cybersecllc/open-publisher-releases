/**
 * Text-flow overlay geometry (issue #194): **where** the editor paints its overflow badge and its
 * chain connectors, derived from the `LayoutResult` the page already has.
 *
 * Invariants:
 *   - ONE layout engine. `hasOverflow` is read off the `FrameLayout` the engine produced — nothing
 *     here re-wraps, re-measures or counts lines. `@opub/layout` already sets it on the *last*
 *     frame of a chain only (`hasOverflow: isLast && hasRemaining`), and the predicate below keeps
 *     that rule explicit so a stale layout can never badge a mid-chain frame.
 *   - Non-printing. This is editor chrome: it is painted by `apps/web` only and must never reach
 *     `@opub/pdf`, so this module imports nothing from the PDF package.
 *   - Points are canonical (72 pt/in), the same page space `PageCanvas`'s viewBox uses, one unit
 *     per point.
 */
import type { Document, PageObject, TextFrameObject } from "@opub/core";
import type { LayoutResult } from "@opub/layout";

import { frameChainIds, textFrames } from "./frames.js";

/** A box in page points, top-left origin. */
export interface TextFlowBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Edge length of the red `+` badge, points. */
export const OVERFLOW_BADGE_SIZE_PT = 14;

/** Gap between the frame's bottom-right corner and the badge, points. */
const OVERFLOW_BADGE_INSET_PT = 3;

/** One frame that should carry a red `+` badge. */
export interface OverflowBadge {
  readonly frameId: string;
  /** 0-based page index the badge is painted on. */
  readonly pageIndex: number;
  /** The frame the badge belongs to, page points. */
  readonly box: TextFlowBox;
  /** Top-left of the badge itself, page points. */
  readonly x: number;
  readonly y: number;
  /** True for the frame of the chain that still has text left over. */
  readonly isChainTail: boolean;
}

/** One link of a text-flow chain, with both ends resolved to page geometry. */
export interface FlowConnector {
  readonly fromFrameId: string;
  readonly toFrameId: string;
  readonly fromPageIndex: number;
  readonly toPageIndex: number;
  readonly from: TextFlowBox;
  readonly to: TextFlowBox;
}

/** The box a top-level frame occupies, page points (rotation is not applied — the badge uses it too). */
export function frameBox(frame: TextFrameObject): TextFlowBox {
  return { x: frame.x, y: frame.y, width: frame.width, height: frame.height };
}

/** 0-based page holding `frameId`, or `-1`. */
export function framePageIndex(document: Document, frameId: string): number {
  return document.pages.findIndex((page: Document["pages"][number]) =>
    page.objects.some((object: PageObject) => object.id === frameId),
  );
}

/**
 * Frames that get an overflow badge: the **last** frame of a chain whose `FrameLayout` reports
 * `hasOverflow`. A frame that stops early mid-chain is a "keep reading" marker, not an error.
 *
 * Returns page geometry, sorted by page then frame id, so the overlay paints deterministically.
 */
export function overflowBadges(document: Document, layout: LayoutResult): OverflowBadge[] {
  const frames = textFrames(document);
  const byId = new Map(frames.map((frame) => [frame.id, frame]));
  const badges: OverflowBadge[] = [];

  // `layout.frames` also carries master-page frames, which are not chain nodes; resolving through
  // the document drops those and anything the document no longer owns.
  for (const frameLayout of layout.frames) {
    if (!frameLayout.hasOverflow) continue;
    const frame = byId.get(frameLayout.frameId);
    if (frame === undefined) continue;
    // Only a chain tail may overflow. The engine already guarantees this; asserting it here keeps
    // the rule in one readable place (and survives an out-of-contract LayoutResult).
    const chain = frameChainIds(document, frame.id);
    if (chain[chain.length - 1] !== frame.id) continue;
    const pageIndex = framePageIndex(document, frame.id);
    if (pageIndex === -1) continue;
    const box = frameBox(frame);
    badges.push({
      frameId: frame.id,
      pageIndex,
      box,
      x: box.x + box.width - OVERFLOW_BADGE_SIZE_PT - OVERFLOW_BADGE_INSET_PT,
      y: box.y + box.height - OVERFLOW_BADGE_SIZE_PT - OVERFLOW_BADGE_INSET_PT,
      isChainTail: true,
    });
  }

  return badges.sort((a, b) => a.pageIndex - b.pageIndex || a.frameId.localeCompare(b.frameId));
}

/**
 * Every link in a text-flow chain, both ends resolved to document geometry. The overlay only paints
 * what it can see: connectors whose two frames share a page become arrows, cross-page links become
 * a page stub on the source frame.
 */
export function flowConnectors(document: Document): FlowConnector[] {
  const frames = textFrames(document);
  const byId = new Map(frames.map((frame) => [frame.id, frame]));
  const connectors: FlowConnector[] = [];

  for (const frame of frames) {
    const nextId = frame.nextFrameId ?? null;
    if (nextId === null) continue;
    const next = byId.get(nextId);
    // A dangling pointer is not a painted link; the Inspector reports it as a missing next frame.
    if (next === undefined) continue;
    const fromPageIndex = framePageIndex(document, frame.id);
    const toPageIndex = framePageIndex(document, next.id);
    if (fromPageIndex === -1 || toPageIndex === -1) continue;
    connectors.push({
      fromFrameId: frame.id,
      toFrameId: next.id,
      fromPageIndex,
      toPageIndex,
      from: frameBox(frame),
      to: frameBox(next),
    });
  }

  return connectors;
}

/**
 * The point on `box`'s boundary where a ray towards `toward` leaves the box. Used to anchor a flow
 * arrow at the frames' edges instead of at their centres, so the line never crosses a frame's text.
 */
export function boxEdgePoint(
  box: TextFlowBox,
  toward: { readonly x: number; readonly y: number },
): { readonly x: number; readonly y: number } {
  const centreX = box.x + box.width / 2;
  const centreY = box.y + box.height / 2;
  const dx = toward.x - centreX;
  const dy = toward.y - centreY;
  if (dx === 0 && dy === 0) return { x: centreX, y: centreY };
  const scaleX = dx === 0 ? Number.POSITIVE_INFINITY : box.width / 2 / Math.abs(dx);
  const scaleY = dy === 0 ? Number.POSITIVE_INFINITY : box.height / 2 / Math.abs(dy);
  const scale = Math.min(scaleX, scaleY);
  return { x: centreX + dx * scale, y: centreY + dy * scale };
}

/*
 * A one-slot session for the click-to-link gesture. It is transient editor UI state, deliberately
 * *not* part of the document: no command runs until the user picks a target, and the pick itself is
 * the existing `DocumentStore.linkFrames` (`LinkFrames`) every other link path uses. Kept outside
 * the store so undo/history never sees a half-finished gesture, and shared through this module so a
 * gesture started on one page is visible on every page of the stack.
 */
let pendingLinkFromId: string | null = null;
const pendingLinkListeners = new Set<() => void>();

function emitPendingLink(): void {
  for (const listener of pendingLinkListeners) listener();
}

/** Starts (or restarts) the click-to-link gesture from `frameId`. */
export function startLinkGesture(frameId: string): void {
  if (pendingLinkFromId === frameId) return;
  pendingLinkFromId = frameId;
  emitPendingLink();
}

/** Cancels the gesture (Escape), a no-op when none is running. */
export function cancelLinkGesture(): void {
  if (pendingLinkFromId === null) return;
  pendingLinkFromId = null;
  emitPendingLink();
}

/** The frame the gesture is linking from, or `null`. */
export function pendingLinkFrom(): string | null {
  return pendingLinkFromId;
}

/** Subscribes to gesture changes; returns the unsubscribe callback (for `useSyncExternalStore`). */
export function subscribePendingLink(listener: () => void): () => void {
  pendingLinkListeners.add(listener);
  return () => {
    pendingLinkListeners.delete(listener);
  };
}
