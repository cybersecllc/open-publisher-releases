import type { Document } from "@opub/core";
import { layoutDocument, type LayoutResult } from "@opub/layout";
import type { FontRegistry } from "@opub/templates";

/**
 * One-slot layout memo: `layoutDocument` is the most expensive thing the editor does, and the
 * result depends on exactly two things — the document and the registry it was measured with.
 *
 * Identity is the key on purpose. The store replaces the whole `document` object only when the
 * document actually changes (view state lives beside it, never inside it), so panning or zooming
 * cannot invalidate a layout, and a page render can reuse the result it already has. Comparing
 * deep structure instead would be both slower and wrong: two edited-but-identical documents may
 * still differ in the way the engine resolves fields.
 *
 * A class rather than a module-level `let` so tests can hold their own memo and read
 * {@link LayoutMemo.computations} to prove a second call did not re-run layout.
 */
export interface LayoutMemo {
  /** The layout for `(document, registry)`, computing it only when either identity changed. */
  layoutFor(document: Document, registry: FontRegistry): LayoutResult;
  /** How many times this memo has actually run the engine. */
  readonly computations: number;
  /** Drops the cached result (and the counter), e.g. when the editor opens another document. */
  clear(): void;
}

/** Creates an empty {@link LayoutMemo}. */
export function createLayoutMemo(): LayoutMemo {
  let document: Document | null = null;
  let registry: FontRegistry | null = null;
  let result: LayoutResult | null = null;
  let computations = 0;

  return {
    layoutFor(nextDocument, nextRegistry) {
      if (result !== null && document === nextDocument && registry === nextRegistry) {
        return result;
      }
      const next = layoutDocument(nextDocument, nextRegistry);
      document = nextDocument;
      registry = nextRegistry;
      result = next;
      computations += 1;
      return next;
    },
    get computations() {
      return computations;
    },
    clear() {
      document = null;
      registry = null;
      result = null;
      computations = 0;
    },
  };
}

/** The editor's memo. `useDocumentLayout` is the only writer, so there is exactly one live entry. */
export const layoutMemo = createLayoutMemo();
