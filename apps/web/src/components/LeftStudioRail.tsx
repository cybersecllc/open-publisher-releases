import type { CreatableKind } from "@opub/core";
import { useState } from "react";

import { BrandKitPanel } from "./BrandKitPanel";
import { IconPickerPanel } from "./IconPickerPanel";
import { LayersPanel } from "./LayersPanel";
import { MasterPagesPanel } from "./MasterPagesPanel";
import { PageBorderDialog } from "./PageBorderDialog";
import { PagePartsDialog } from "./PagePartsDialog";
import { PagesRail } from "./PagesRail";
import { QrCodeDialog } from "./QrCodeDialog";
import { type StudioPagesSection, type StudioTab } from "./studioRail.js";
import { useDocumentStore } from "../state/documentStore.js";
import { useStudioRailStore } from "../state/studioRailStore.js";

/**
 * The left Studio rail (#269): a 48px icon column plus a 220px drawer that shows **one**
 * destination at a time.
 *
 * Before this, `PagesRail` stacked page thumbnails, Layers and Master Pages in one 176px column,
 * so a multi-page document pushed Layers and Masters off-screen, and Elements (QR #206, icons
 * #210, page borders #267) and Brand (#207/#222) had nowhere to live but a row of unrelated
 * toolbar modals.
 *
 * The rail is only a *host*: every destination renders the panel that already existed —
 * `PagesRail`, `MasterPagesPanel`, `LayersPanel`, `BrandKitPanel` — and the insert dialogs that are
 * genuinely modal (QR #206, page borders #267) are mounted here and by the toolbar, so both entry
 * points open the same UI instead of a second implementation. The offline icon picker (#210) is the
 * exception and the reason this component reads a store: it is a *section* of the Elements drawer
 * (`IconPickerPanel`), because the UX review on the issue asked for the searchable picker inside the
 * rail rather than an overlay, and `Insert → Icon…` in the toolbar has to focus that section. The
 * drawer placement therefore lives in `../state/studioRailStore.ts`, which the toolbar writes to and
 * this component reads; the tab transitions themselves stay in `studioRail.ts` (pure, unit-tested).
 *
 * Two panels gained a presentation-only prop for this (`PagesRail section="pages"`,
 * `BrandKitPanel variant="inline"`); neither changed what it renders or which `data-testid`s it
 * carries, so the existing E2E suite still drives the same controls.
 *
 * Interaction contract: clicking a different icon opens the drawer on that destination; clicking
 * the *active* icon collapses the drawer to give the canvas its width back, and clicking it again
 * reopens on the same destination (`studioRailAfterClick` holds those two transitions, and
 * `tests/web-studio-rail.test.ts` pins them).
 */

const TAB_LABELS: Record<StudioTab, string> = {
  pages: "Pages",
  elements: "Elements",
  brand: "Brand",
  layers: "Layers",
};

const RAIL_BUTTON =
  "flex h-9 w-9 items-center justify-center rounded text-neutral-400 hover:bg-neutral-700 hover:text-neutral-100";
const RAIL_BUTTON_ACTIVE = "bg-indigo-500/25 text-indigo-200 ring-1 ring-indigo-400/60";
const SECTION_SWITCH = "flex-1 rounded px-1.5 py-0.5 text-[11px]";

/**
 * One Elements entry. The row is a compact card rather than a text button (#588): the live
 * walkthrough found four bare labels gave no clue what was about to be inserted, so each entry now
 * paints a miniature of the thing it inserts plus a one-line description.
 */
const ELEMENT_CARD =
  "flex w-full items-center gap-2 rounded border border-neutral-700 bg-neutral-900/50 p-1.5 text-left text-neutral-300 hover:border-indigo-400/60 hover:bg-neutral-700/60";
const ELEMENT_CARD_ACTIVE = "border-indigo-400/60 bg-neutral-700/60 ring-1 ring-indigo-400/40";
const ELEMENT_TITLE = "block text-[11px] leading-tight font-medium text-neutral-200";
const ELEMENT_DESC = "block text-[10px] leading-tight text-neutral-400";

/** Where the miniature previews draw: a 32 × 24 box, stroked in the card's text colour. */
const PREVIEW_BOX = "h-6 w-8 shrink-0";

/** A mini illustration of one insert destination. `currentColor` keeps it in step with the card. */
function ElementPreview({ kind }: { kind: "shapes" | "qr" | "icons" | "border" | "parts" }) {
  return (
    <svg
      viewBox="0 0 32 24"
      aria-hidden="true"
      focusable="false"
      className={PREVIEW_BOX}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {kind === "shapes" ? (
        <>
          <rect x="1.5" y="6" width="10" height="10" rx="1" />
          <circle cx="18" cy="11" r="5" />
          <path d="M24 20.5 27 14l3 6.5Z" />
        </>
      ) : null}
      {kind === "qr" ? (
        <>
          <rect x="2" y="3" width="7" height="7" rx="0.8" />
          <rect x="23" y="3" width="7" height="7" rx="0.8" />
          <rect x="2" y="14" width="7" height="7" rx="0.8" />
          <path d="M14 4h3M14 8h5M20 4v3M14 14h3v3M21 14h2M25 14v4M18 20h4M23 20h5M21 17h3" />
        </>
      ) : null}
      {kind === "icons" ? (
        <>
          <path d="m13 3 3.2 6.4 7 1-5 4.9 1.2 7-6.4-3.3-6.4 3.3 1.2-7-5-4.9 7-1Z" />
        </>
      ) : null}
      {kind === "border" ? (
        <>
          <rect x="2.5" y="3.5" width="27" height="17" rx="1" />
          <rect
            x="5.5"
            y="6.5"
            width="21"
            height="11"
            rx="0.8"
            strokeDasharray="2 1.6"
            opacity="0.75"
          />
        </>
      ) : null}
      {kind === "parts" ? (
        <>
          <rect x="2.5" y="3.5" width="27" height="17" rx="1" opacity="0.7" />
          <rect x="6" y="7" width="12" height="9" rx="0.8" />
          <path d="M20 8.5h6M20 11.5h6M20 14.5h4" />
        </>
      ) : null}
    </svg>
  );
}

/** The visual half of an Elements card: preview, title, and the one-line description. */
function ElementCardBody({
  kind,
  title,
  description,
}: {
  readonly kind: "shapes" | "qr" | "icons" | "border" | "parts";
  readonly title: string;
  readonly description: string;
}) {
  return (
    <>
      <ElementPreview kind={kind} />
      <span className="min-w-0">
        <span className={ELEMENT_TITLE}>{title}</span>
        <span className={ELEMENT_DESC}>{description}</span>
      </span>
    </>
  );
}

/**
 * The six shapes `Insert` offers, in the order the toolbar's menu lists them. Drawn here as their
 * own miniatures so the Shapes card says what "shapes" means before it is opened.
 */
const SHAPE_CHOICES: ReadonlyArray<{
  readonly kind: CreatableKind;
  readonly label: string;
  readonly path: string;
}> = [
  { kind: "rect", label: "Rectangle", path: "M3 5h14v10H3Z" },
  { kind: "ellipse", label: "Ellipse", path: "M10 5a7 5 0 1 1 0 10 7 5 0 0 1 0-10Z" },
  { kind: "line", label: "Line", path: "M3 15 17 5" },
  { kind: "arrow", label: "Arrow", path: "M3 15 17 5 M12 5h5v5" },
  { kind: "polygon", label: "Polygon", path: "m10 4 7 4-1 8.5H4L3 8Z" },
  {
    kind: "star",
    label: "Star",
    path: "m10 4 2 4.2 4.6.6-3.4 3.2.9 4.5-4.1-2.2-4.1 2.2.9-4.5L3.4 8.8 8 8.2Z",
  },
];

/** A simple stroked glyph, sized to the 36px rail button. */
function RailIcon({ path }: { path: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      aria-hidden="true"
      className="h-4 w-4"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={path} />
    </svg>
  );
}

/** Sheets fanned like a stack: the Pages destination. */
const PAGES_ICON = "M4.5 2.5h5l3 3v8h-8Z M9.5 2.5V5.5h3";
/** A square, a circle and a triangle: the Elements destination. */
const ELEMENTS_ICON =
  "M2.5 2.5h4v4h-4Z M10.5 2.5a2.2 2.2 0 1 1 0 4.4 2.2 2.2 0 0 1 0-4.4Z M6 13.5 8 9l2 4.5Z";
/** Three overlapping swatches: the Brand destination. */
const BRAND_ICON = "M2.5 2.5h5v5h-5Z M8.5 8.5h5v5h-5Z M5.5 8.5h-3v5h3";
/** Stacked bars, top-most first: the Layers destination. */
const LAYERS_ICON = "M8 2.5 14 5.5 8 8.5 2 5.5Z M2 8.5 8 11.5 14 8.5 M2 11.5 8 14.5 14 11.5";

const TAB_ICONS: Record<StudioTab, string> = {
  pages: PAGES_ICON,
  elements: ELEMENTS_ICON,
  brand: BRAND_ICON,
  layers: LAYERS_ICON,
};

export function LeftStudioRail() {
  const rail = useStudioRailStore((state) => state.rail);
  const elementsSection = useStudioRailStore((state) => state.elementsSection);
  const clickTab = useStudioRailStore((state) => state.clickTab);
  const setElementsSection = useStudioRailStore((state) => state.setElementsSection);
  const [pagesSection, setPagesSection] = useState<StudioPagesSection>("pages");
  const [openDialog, setOpenDialog] = useState<"qr" | "border" | "parts" | null>(null);
  const [shapesOpen, setShapesOpen] = useState(false);
  const setDrawTool = useDocumentStore((state) => state.setDrawTool);

  const closeDialog = () => setOpenDialog(null);

  /**
   * One writer for the Elements sub-switch, called from `pointerdown` *and* `click`.
   *
   * Mounting the icon picker focuses its search field, which scrolls the 220px drawer; a plain
   * `click` (fire on pointer-*up*) can be lost when that scroll moves the button out from under the
   * pointer between the two events — the "Icons sometimes needs two clicks" report in #588.
   * Committing on pointer-down lands the switch before the panel changes layout, and the `click`
   * handler stays so keyboard activation (Enter/Space, which never fire pointerdown) still works.
   * Setting the same section twice is a no-op, so the double wiring is harmless.
   */
  const chooseElementsSection = (section: "insert" | "icons") => setElementsSection(section);

  return (
    <div data-testid="left-studio-rail" className="flex min-h-0 shrink-0">
      <nav
        aria-label="Studio"
        className="flex w-12 shrink-0 flex-col items-center gap-1 border-r border-neutral-700 bg-neutral-800 py-2"
      >
        {(["pages", "elements", "brand", "layers"] as const).map((tab) => {
          const showing = rail.drawerOpen && rail.tab === tab;
          return (
            <button
              key={tab}
              type="button"
              data-testid={`rail-tab-${tab}`}
              data-active={showing ? "true" : "false"}
              aria-label={TAB_LABELS[tab]}
              aria-expanded={showing}
              aria-controls={rail.drawerOpen ? "studio-drawer" : undefined}
              title={`${TAB_LABELS[tab]}${showing ? " — click to collapse the drawer" : ""}`}
              onClick={() => clickTab(tab)}
              className={`${RAIL_BUTTON} ${rail.tab === tab ? RAIL_BUTTON_ACTIVE : ""}`}
            >
              <RailIcon path={TAB_ICONS[tab]} />
            </button>
          );
        })}
      </nav>

      {rail.drawerOpen && (
        <section
          id="studio-drawer"
          data-testid="studio-drawer"
          data-active-tab={rail.tab}
          aria-label={`${TAB_LABELS[rail.tab]} studio drawer`}
          className="flex w-[220px] shrink-0 flex-col overflow-y-auto border-r border-neutral-700 bg-neutral-800 p-2 text-xs"
        >
          {rail.tab === "pages" && (
            <>
              <div
                role="group"
                aria-label="Pages or master pages"
                className="mb-2 flex shrink-0 gap-1 rounded bg-neutral-900/60 p-0.5"
              >
                <button
                  type="button"
                  data-testid="rail-pages-pages"
                  aria-pressed={pagesSection === "pages"}
                  onClick={() => setPagesSection("pages")}
                  className={`${SECTION_SWITCH} ${
                    pagesSection === "pages"
                      ? "bg-indigo-500/25 text-neutral-100"
                      : "text-neutral-400 hover:bg-neutral-700"
                  }`}
                >
                  Pages
                </button>
                <button
                  type="button"
                  data-testid="rail-pages-masters"
                  aria-pressed={pagesSection === "masters"}
                  onClick={() => setPagesSection("masters")}
                  className={`${SECTION_SWITCH} ${
                    pagesSection === "masters"
                      ? "bg-indigo-500/25 text-neutral-100"
                      : "text-neutral-400 hover:bg-neutral-700"
                  }`}
                >
                  Masters
                </button>
              </div>
              {pagesSection === "pages" ? (
                <PagesRail section="pages" />
              ) : (
                <div className="min-h-0 flex-1 overflow-y-auto">
                  <MasterPagesPanel />
                </div>
              )}
            </>
          )}

          {rail.tab === "elements" && (
            <div className="flex flex-col gap-2">
              <div
                role="group"
                aria-label="Insert or icons"
                className="flex shrink-0 gap-1 rounded bg-neutral-900/60 p-0.5"
              >
                <button
                  type="button"
                  data-testid="rail-elements-insert"
                  aria-pressed={elementsSection === "insert"}
                  onPointerDown={() => chooseElementsSection("insert")}
                  onClick={() => chooseElementsSection("insert")}
                  className={`${SECTION_SWITCH} ${
                    elementsSection === "insert"
                      ? "bg-indigo-500/25 text-neutral-100"
                      : "text-neutral-400 hover:bg-neutral-700"
                  }`}
                >
                  Insert
                </button>
                <button
                  type="button"
                  data-testid="rail-elements-icons"
                  aria-pressed={elementsSection === "icons"}
                  onPointerDown={() => chooseElementsSection("icons")}
                  onClick={() => chooseElementsSection("icons")}
                  className={`${SECTION_SWITCH} ${
                    elementsSection === "icons"
                      ? "bg-indigo-500/25 text-neutral-100"
                      : "text-neutral-400 hover:bg-neutral-700"
                  }`}
                >
                  Icons
                </button>
              </div>

              {elementsSection === "icons" ? (
                <IconPickerPanel />
              ) : (
                <div className="flex flex-col gap-1.5">
                  <p className="mb-0.5 px-1 text-[10px] font-semibold tracking-wide text-neutral-400 uppercase">
                    Insert
                  </p>

                  {/* Shapes: the card opens its own row rather than inserting a fixed rectangle,
                      so the six kinds the Insert menu offers are visible here too (#588). */}
                  <button
                    type="button"
                    data-testid="rail-element-shapes"
                    aria-expanded={shapesOpen}
                    aria-controls={shapesOpen ? "rail-shape-choices" : undefined}
                    onClick={() => setShapesOpen((open) => !open)}
                    className={`${ELEMENT_CARD} ${shapesOpen ? ELEMENT_CARD_ACTIVE : ""}`}
                  >
                    <ElementCardBody
                      kind="shapes"
                      title="Shapes"
                      description="Drag a box, oval, line or star onto the page."
                    />
                  </button>
                  {shapesOpen && (
                    <div
                      id="rail-shape-choices"
                      role="group"
                      aria-label="Shape to draw"
                      className="grid grid-cols-3 gap-1 px-0.5 pb-1"
                    >
                      {SHAPE_CHOICES.map((shape) => (
                        <button
                          key={shape.kind}
                          type="button"
                          data-testid={`rail-shape-${shape.kind}`}
                          title={`Draw a ${shape.label.toLowerCase()}`}
                          aria-label={`Draw a ${shape.label.toLowerCase()}`}
                          onClick={() => setDrawTool(shape.kind)}
                          className="flex flex-col items-center gap-0.5 rounded border border-neutral-700 px-1 py-1 text-neutral-300 hover:border-indigo-400/60 hover:bg-neutral-700/60"
                        >
                          <svg
                            viewBox="0 0 20 20"
                            aria-hidden="true"
                            focusable="false"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="1.2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            className="h-4 w-4"
                          >
                            <path d={shape.path} />
                          </svg>
                          <span className="text-[9px] leading-tight text-neutral-400">
                            {shape.label}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}

                  <button
                    type="button"
                    data-testid="rail-element-qr"
                    onClick={() => setOpenDialog("qr")}
                    className={ELEMENT_CARD}
                  >
                    <ElementCardBody
                      kind="qr"
                      title="QR code"
                      description="Point a phone at a URL, phone or email."
                    />
                  </button>
                  {/*
                    The picker is a section, not a dialog: this entry point only switches the drawer
                    to it, which is also what the toolbar's `Insert → Icon…` focuses (#210).
                  */}
                  <button
                    type="button"
                    data-testid="rail-element-icon"
                    onPointerDown={() => chooseElementsSection("icons")}
                    onClick={() => chooseElementsSection("icons")}
                    className={ELEMENT_CARD}
                  >
                    <ElementCardBody
                      kind="icons"
                      title="Icons"
                      description="Offline symbols, recoloured before insert."
                    />
                  </button>
                  <button
                    type="button"
                    data-testid="rail-element-page-border"
                    onClick={() => setOpenDialog("border")}
                    className={ELEMENT_CARD}
                  >
                    <ElementCardBody
                      kind="border"
                      title="Page border"
                      description="A rule, frame or corner set around the page."
                    />
                  </button>
                  {/* The Page Parts gallery is the same `PagePartsDialog` the toolbar's
                      `Insert → Page parts…` opens, mounted here so both entry points drive one
                      dialog rather than a second implementation. */}
                  <button
                    type="button"
                    data-testid="rail-element-page-parts"
                    onClick={() => setOpenDialog("parts")}
                    className={ELEMENT_CARD}
                  >
                    <ElementCardBody
                      kind="parts"
                      title="Page parts"
                      description="Callouts, ribbons and gallery furniture."
                    />
                  </button>
                </div>
              )}
            </div>
          )}

          {rail.tab === "brand" && (
            <div className="flex min-h-0 flex-1 flex-col">
              <BrandKitPanel open onClose={closeDialog} variant="inline" />
            </div>
          )}

          {rail.tab === "layers" && (
            <div data-testid="studio-layers" className="min-h-0 flex-1 overflow-y-auto">
              <LayersPanel />
            </div>
          )}
        </section>
      )}

      {/* The insert dialogs that are genuinely modal (#206, #267, #263). The icon picker is a drawer
          section — see `IconPickerPanel` — so `Insert → Icon…` from either entry point focuses it
          rather than opening an overlay over the canvas (#210). */}
      <QrCodeDialog open={openDialog === "qr"} onClose={closeDialog} />
      <PageBorderDialog open={openDialog === "border"} onClose={closeDialog} />
      <PagePartsDialog open={openDialog === "parts"} onClose={closeDialog} />
    </div>
  );
}
