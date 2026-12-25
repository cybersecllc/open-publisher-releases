import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useDocumentStore } from "../state/documentStore";
import { useAssetUrls } from "../hooks/useAssetUrls.js";
import { useDocumentLayout } from "../hooks/useDocumentLayout.js";
import { LayersPanel } from "./LayersPanel";
import { MasterPagesPanel } from "./MasterPagesPanel";
import { PageThumbnail, thumbnailPixelSize, thumbnailSvgModel } from "./PageThumbnail.js";

/** Minimum pointer travel before a press on a thumbnail becomes a reorder drag, in CSS px. */
const DRAG_THRESHOLD_PX = 4;

interface ThumbDrag {
  pointerId: number;
  from: number;
  startX: number;
  startY: number;
  active: boolean;
}

const CONTROL_BUTTON =
  "rounded border border-neutral-600 px-1.5 py-0.5 text-[11px] text-neutral-300 hover:bg-neutral-700 disabled:cursor-not-allowed disabled:text-neutral-600 disabled:hover:bg-transparent";

/** The per-row reorder arrows: small enough to sit under a thumbnail without widening the rail. */
const MOVE_BUTTON =
  "rounded border border-neutral-600 px-1.5 text-[10px] leading-4 text-neutral-300 hover:bg-neutral-700 disabled:cursor-not-allowed disabled:text-neutral-600 disabled:hover:bg-transparent";

export interface PagesRailProps {
  /**
   * What this rail hosts. `"all"` (the default) is the stacked column it has always been — page
   * strip, Layers, Master Pages. `"pages"` renders the page strip alone and fills its container,
   * which is how the Studio drawer's Pages tab re-hosts it (#269): Layers and Master Pages have
   * their own destinations there, so repeating them under the thumbnails is exactly the crammed
   * layout the drawer replaced.
   */
  readonly section?: "all" | "pages";
}

/**
 * Left rail: page thumbnails on top, the active page's layers underneath.
 *
 * The thumbnail strip is the page manager: add, duplicate and delete act on the active page, and
 * pressing a thumbnail and dragging it past another one reorders the document (`reorderPage`, a
 * `ReorderPage` command). Reordering is pointer-based rather than HTML5 drag-and-drop so it works
 * with touch, a mouse and Playwright's synthetic pointer input alike; the drop target is whichever
 * thumbnail is under the pointer, and the drag only starts after a few pixels so a plain click still
 * just selects the page.
 */
export function PagesRail({ section = "all" }: PagesRailProps = {}) {
  const pages = useDocumentStore((state) => state.document.pages);
  const activePageIndex = useDocumentStore((state) => state.activePageIndex);
  const setActivePage = useDocumentStore((state) => state.setActivePage);
  const addPage = useDocumentStore((state) => state.addPage);
  const duplicatePage = useDocumentStore((state) => state.duplicatePage);
  const deletePage = useDocumentStore((state) => state.deletePage);
  const reorderPage = useDocumentStore((state) => state.reorderPage);
  const pageWidthPt = useDocumentStore((state) => state.document.pageSetup.widthPt);
  const pageHeightPt = useDocumentStore((state) => state.document.pageSetup.heightPt);
  const currentDocument = useDocumentStore((state) => state.document);

  // One layout for the whole rail, shared with the pasteboard through the store's memo. `null` until
  // the bundled fonts are ready, which is when each thumbnail falls back to the plain white sheet.
  const documentLayout = useDocumentLayout();
  const thumbnailModel = useMemo(
    () =>
      documentLayout === null
        ? null
        : thumbnailSvgModel(
            documentLayout.document,
            documentLayout.layout,
            documentLayout.registry,
          ),
    [documentLayout],
  );

  // Asset id → MIME type → blob URL, the same side-car the pasteboard paints images from.
  const mimeById = useMemo(() => {
    const entries = Object.keys(currentDocument.assets).map((assetId) => {
      const entry = currentDocument.assets[assetId];
      return [assetId, entry?.mimeType] as const;
    });
    return Object.fromEntries(entries) as Readonly<Record<string, string>>;
  }, [currentDocument.assets]);
  const assets = useAssetUrls(mimeById);

  const dragRef = useRef<ThumbDrag | null>(null);
  const didDragRef = useRef(false);
  const [dropTarget, setDropTarget] = useState<number | null>(null);

  const thumbWidth = 64;
  const thumbHeight = thumbnailPixelSize(pageWidthPt, pageHeightPt, thumbWidth).height;

  /** Thumbnail index under the pointer, or `null` when the pointer is not over one. */
  const pageIndexAt = (clientX: number, clientY: number): number | null => {
    const element = document.elementFromPoint(clientX, clientY);
    const thumb = element?.closest<HTMLElement>("[data-page-index]");
    if (thumb === null || thumb === undefined) return null;
    const index = Number(thumb.dataset.pageIndex);
    return Number.isInteger(index) ? index : null;
  };

  const onThumbPointerDown = (index: number, event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    didDragRef.current = false;
    dragRef.current = {
      pointerId: event.pointerId,
      from: index,
      startX: event.clientX,
      startY: event.clientY,
      active: false,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const onThumbPointerMove = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    if (!drag.active) {
      const dx = event.clientX - drag.startX;
      const dy = event.clientY - drag.startY;
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
      drag.active = true;
      didDragRef.current = true;
    }
    setDropTarget(pageIndexAt(event.clientX, event.clientY));
  };

  const endThumbDrag = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setDropTarget(null);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (!drag.active) return;
    const target = pageIndexAt(event.clientX, event.clientY);
    if (target !== null && target !== drag.from) reorderPage(drag.from, target);
  };

  /**
   * Where focus should land after a reorder. React moves the keyed node within the `<ol>` to reorder
   * it, and moving a focused node through the DOM blurs it in Chromium — so a keyboard move would
   * silently drop the user back to `document.body`. The id (not the index) is remembered because the
   * row's label changes when the page moves.
   */
  const focusAfterMove = useRef<{ pageId: string; target: "thumb" | "up" | "down" } | null>(null);

  /** One page move, whichever input asked for it — the drop, a move button, or an arrow key. */
  const movePage = (index: number, to: number, target: "thumb" | "up" | "down" = "thumb"): void => {
    if (to < 0 || to >= pages.length || to === index) return;
    const pageId = pages[index]?.id;
    if (pageId === undefined) return;
    focusAfterMove.current = { pageId, target };
    reorderPage(index, to);
  };

  // Applied after the reorder's render, so the button exists at its new position.
  useEffect(() => {
    const pending = focusAfterMove.current;
    if (pending === null) return;
    focusAfterMove.current = null;
    const selector =
      pending.target === "thumb"
        ? `[data-testid="page-thumb"][data-page-id="${pending.pageId}"]`
        : `[data-move-page-id="${pending.pageId}"][data-move-direction="${pending.target}"]`;
    document.querySelector<HTMLElement>(selector)?.focus();
  }, [pages]);

  /**
   * ArrowUp/ArrowDown on a focused page row reorders it, matching the pointer drag. Focus is
   * restored to the same page's button afterwards by `focusAfterMove`.
   */
  const onThumbKeyDown = (index: number, event: ReactKeyboardEvent<HTMLButtonElement>): void => {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    const to = index + (event.key === "ArrowUp" ? -1 : 1);
    if (to < 0 || to >= pages.length) return;
    // Claim the arrow so the page strip itself does not scroll as well.
    event.preventDefault();
    movePage(index, to, "thumb");
  };
  return (
    <aside
      data-testid="pages-rail"
      aria-label="Pages"
      className={
        section === "pages"
          ? "flex min-h-0 w-full flex-1 flex-col gap-3 overflow-y-auto p-0 text-xs"
          : "flex w-44 shrink-0 flex-col gap-3 overflow-y-auto border-r border-neutral-700 bg-neutral-800 p-2 text-xs"
      }
    >
      <section>
        <div className="mb-1 flex items-center justify-between px-1">
          <h2 className="text-[11px] font-medium tracking-wide text-neutral-400 uppercase">
            Pages
          </h2>
          <div className="flex items-center gap-1" role="group" aria-label="Page actions">
            <button
              type="button"
              data-testid="page-add"
              aria-label="Add page"
              title="Add a page after the active one"
              onClick={addPage}
              className={CONTROL_BUTTON}
            >
              +
            </button>
            <button
              type="button"
              data-testid="page-duplicate"
              aria-label="Duplicate page"
              title="Duplicate the active page"
              onClick={() => duplicatePage()}
              className={CONTROL_BUTTON}
            >
              ⧉
            </button>
            <button
              type="button"
              data-testid="page-delete"
              aria-label="Delete page"
              title="Delete the active page"
              disabled={pages.length <= 1}
              onClick={() => deletePage()}
              className={CONTROL_BUTTON}
            >
              🗑
            </button>
          </div>
        </div>
        <ol data-testid="page-list" className="flex flex-col gap-1">
          {pages.map((page, index) => {
            const thumbnailPage = thumbnailModel?.pages[index];
            return (
              <li
                key={page.id}
                data-testid="page-item"
                data-page-id={page.id}
                className={`rounded ${dropTarget === index ? "ring-2 ring-indigo-400" : ""}`}
              >
                <button
                  type="button"
                  data-testid="page-thumb"
                  data-page-index={index}
                  data-page-id={page.id}
                  aria-current={index === activePageIndex ? "page" : undefined}
                  aria-label={`Page ${index + 1}`}
                  onPointerDown={(event) => onThumbPointerDown(index, event)}
                  onPointerMove={onThumbPointerMove}
                  onPointerUp={endThumbDrag}
                  onPointerCancel={endThumbDrag}
                  onClick={() => {
                    if (didDragRef.current) {
                      didDragRef.current = false;
                      return;
                    }
                    setActivePage(index);
                  }}
                  onKeyDown={(event) => onThumbKeyDown(index, event)}
                  className={`flex w-full cursor-grab touch-none items-center gap-2 rounded px-1 py-1 text-left active:cursor-grabbing ${
                    index === activePageIndex
                      ? "bg-indigo-500/20 text-neutral-100 ring-1 ring-indigo-400/60"
                      : "text-neutral-400 hover:bg-neutral-700/60"
                  }`}
                >
                  {thumbnailPage === undefined ? (
                    <span
                      aria-hidden="true"
                      className="block shrink-0 border border-neutral-500 bg-white"
                      style={{ width: thumbWidth, height: thumbHeight }}
                    />
                  ) : (
                    <PageThumbnail
                      page={thumbnailPage}
                      fonts={thumbnailModel?.fonts ?? []}
                      widthPx={thumbWidth}
                      assets={assets}
                      active={index === activePageIndex}
                    />
                  )}
                  <span className="tabular-nums">{index + 1}</span>
                </button>
                <div
                  role="group"
                  aria-label={`Reorder page ${index + 1}`}
                  className="mt-1 flex items-center gap-1 pl-1"
                >
                  <button
                    type="button"
                    data-testid="page-move-up"
                    data-move-page-id={page.id}
                    data-move-direction="up"
                    aria-label={`Move page ${index + 1} up`}
                    title={`Move page ${index + 1} up`}
                    disabled={index === 0}
                    onClick={() => movePage(index, index - 1, "up")}
                    className={MOVE_BUTTON}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    data-testid="page-move-down"
                    data-move-page-id={page.id}
                    data-move-direction="down"
                    aria-label={`Move page ${index + 1} down`}
                    title={`Move page ${index + 1} down`}
                    disabled={index === pages.length - 1}
                    onClick={() => movePage(index, index + 1, "down")}
                    className={MOVE_BUTTON}
                  >
                    ↓
                  </button>
                </div>
              </li>
            );
          })}
        </ol>
      </section>

      {/*
        The stacked column's other two sections. The Studio drawer (#269) hosts them as their own
        destinations, so `section="pages"` renders the page strip alone.
      */}
      {section === "all" && (
        <>
          <LayersPanel />
          <MasterPagesPanel />
        </>
      )}
    </aside>
  );
}
