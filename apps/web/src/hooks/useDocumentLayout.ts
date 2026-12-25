import type { Document } from "@opub/core";
import type { LayoutResult } from "@opub/layout";
import type { FontRegistry } from "@opub/templates";
import { useEffect, useMemo } from "react";

import { schedulePreviewPng } from "../io/preview.js";
import { layoutMemo } from "../state/layoutCache.js";
import { useDocumentStore } from "../state/documentStore.js";
import { useFontRegistry } from "./useBundledFonts.js";

/** The document's laid-out pages plus the registry the engine measured them with. */
export interface DocumentLayout {
  readonly document: Document;
  readonly layout: LayoutResult;
  readonly registry: FontRegistry;
}

/**
 * Layout for the editor's document, or `null` until the bundled fonts are loaded.
 *
 * Two levels of memoisation, both keyed on `(document, registry)` identity:
 *
 *   1. `useMemo` keeps the returned object stable across the parent's re-renders.
 *   2. {@link layoutMemo} is the module-level one-slot cache, so even a remount — or a second
 *      component calling this hook — reuses the layout the first caller computed.
 *
 * Pan and zoom are deliberately absent from the dependency list: they are view state, and the
 * whole point of the shell is that dragging the canvas re-lays out nothing.
 */
export function useDocumentLayout(): DocumentLayout | null {
  const document = useDocumentStore((state) => state.document);
  const fontState = useFontRegistry();
  const registry = fontState.status === "ready" ? fontState.registry : null;

  const entry = useMemo(() => {
    if (registry === null) return null;
    return { document, layout: layoutMemo.layoutFor(document, registry), registry };
  }, [document, registry]);

  // The `.opub` thumbnail (issue #472) rides on the layout this hook just computed: it is queued
  // after a quiet period, never awaited here, so it cannot add a frame to an edit and never runs a
  // second layout. A failed render is logged once and the archive is saved without a preview.
  useEffect(() => {
    if (entry !== null) schedulePreviewPng(entry);
  }, [entry]);

  return entry;
}
