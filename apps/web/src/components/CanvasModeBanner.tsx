import type { CreatableKind } from "@opub/core";

import { useDocumentStore } from "../state/documentStore";

/**
 * Top-of-canvas mode banner (issue #274).
 *
 * Master edit, crop and draw each change what a click on the page means, and each used to do so
 * with nothing but a highlighted toggle somewhere in the chrome. This banner sits at the very top
 * of `<main>`, overlaying the rulers, names the mode in plain words, and carries one `[Done]` button that
 * leaves it through the same store action the rest of the shell uses (one state write, no command,
 * no undo step). It is rendered once by the app shell and paints nothing when no mode is active.
 *
 * It is an OVERLAY, not a flow element: entering a mode must not reflow the pasteboard, because a
 * canvas that shifts by the banner's height mid-gesture moves the page under the pointer and every
 * page-point conversion computed from the element rect then reads a stale offset.
 *
 * Precedence follows how the modes are entered: mastering a page clears crop and draw, cropping is
 * entered from a selection, drawing is armed from the Insert menu — so at most one of these is ever
 * non-null, and the order below is a defensive tie-break, not a stack.
 */

/** What the Insert menu calls each armed tool; the banner says the same word. */
const DRAW_LABELS: Record<CreatableKind, string> = {
  rect: "rectangle",
  ellipse: "ellipse",
  line: "line",
  arrow: "arrow",
  polygon: "polygon",
  star: "star",
  text: "text frame",
  image: "image",
  table: "table",
};

interface BannerMode {
  readonly mode: "master" | "crop" | "draw" | "painter";
  readonly message: string;
  readonly done: () => void;
}

export function CanvasModeBanner() {
  const masterEditId = useDocumentStore((state) => state.masterEditId);
  const masterName = useDocumentStore((state) =>
    state.masterEditId === null
      ? null
      : (state.document.masterPages[state.masterEditId]?.name ?? null),
  );
  const cropObjectId = useDocumentStore((state) => state.cropObjectId);
  const drawTool = useDocumentStore((state) => state.drawTool);
  const painterSource = useDocumentStore((state) => state.formatPainter?.kind ?? null);
  const exitMasterEdit = useDocumentStore((state) => state.exitMasterEdit);
  const setCropObject = useDocumentStore((state) => state.setCropObject);
  const setDrawTool = useDocumentStore((state) => state.setDrawTool);
  const cancelFormatPainter = useDocumentStore((state) => state.cancelFormatPainter);

  const banner = bannerFor({
    masterEditId,
    masterName,
    cropObjectId,
    drawTool,
    painterSource,
    exitMasterEdit,
    setCropObject,
    setDrawTool,
    cancelFormatPainter,
  });

  if (banner === null) return null;

  return (
    <div
      data-testid="canvas-mode-banner"
      data-mode={banner.mode}
      role="status"
      className="absolute inset-x-0 top-0 z-30 flex items-center justify-between gap-3 border-b border-amber-500/70 bg-neutral-800 px-3 py-1.5 text-xs text-neutral-100 shadow-sm"
    >
      <span data-testid="canvas-mode-banner-message" className="min-w-0 truncate">
        {banner.message}
      </span>
      <button
        type="button"
        data-testid="mode-banner-done"
        onClick={banner.done}
        className="shrink-0 rounded border border-amber-500/70 bg-amber-500/15 px-2 py-0.5 font-medium hover:bg-amber-500/30"
      >
        Done
      </button>
    </div>
  );
}

function bannerFor(input: {
  readonly masterEditId: string | null;
  readonly masterName: string | null;
  readonly cropObjectId: string | null;
  readonly drawTool: CreatableKind | null;
  /** `null` when the Format painter is not armed, else what it captured. */
  readonly painterSource: "object" | "text" | null;
  readonly exitMasterEdit: () => void;
  readonly setCropObject: (id: string | null) => void;
  readonly setDrawTool: (kind: CreatableKind | null) => void;
  readonly cancelFormatPainter: () => void;
}): BannerMode | null {
  if (input.masterEditId !== null) {
    return {
      mode: "master",
      message: `Editing master page: ${input.masterName ?? input.masterEditId} — changes apply to every page that uses it`,
      done: input.exitMasterEdit,
    };
  }
  if (input.cropObjectId !== null) {
    return {
      mode: "crop",
      message: "Cropping image — drag to pan, scroll to zoom",
      done: () => input.setCropObject(null),
    };
  }
  if (input.painterSource !== null) {
    const target = input.painterSource === "text" ? "text frame" : "shape or image";
    return {
      mode: "painter",
      message: `Format painter — click a ${target} to apply the copied style, Esc to cancel`,
      done: input.cancelFormatPainter,
    };
  }
  if (input.drawTool !== null) {
    const label = DRAW_LABELS[input.drawTool];
    return {
      mode: "draw",
      message: `Drawing ${label} — drag on the page, Esc to cancel`,
      done: () => input.setDrawTool(null),
    };
  }
  return null;
}
