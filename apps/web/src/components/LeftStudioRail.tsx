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
const DRAWER_BUTTON =
  "rounded border border-neutral-600 px-2 py-1 text-left text-[11px] text-neutral-300 hover:bg-neutral-700 disabled:cursor-not-allowed disabled:text-neutral-500 disabled:hover:bg-transparent";
const SECTION_SWITCH = "flex-1 rounded px-1.5 py-0.5 text-[11px]";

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

  const closeDialog = () => setOpenDialog(null);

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
                  onClick={() => setElementsSection("insert")}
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
                  onClick={() => setElementsSection("icons")}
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
                <div className="flex flex-col gap-1">
                  <p className="mb-1 px-1 text-[10px] font-semibold tracking-wide text-neutral-400 uppercase">
                    Insert
                  </p>
                  <button
                    type="button"
                    data-testid="rail-element-qr"
                    onClick={() => setOpenDialog("qr")}
                    className={DRAWER_BUTTON}
                  >
                    QR code…
                  </button>
                  {/*
                    The picker is a section, not a dialog: this entry point only switches the drawer
                    to it, which is also what the toolbar's `Insert → Icon…` focuses (#210).
                  */}
                  <button
                    type="button"
                    data-testid="rail-element-icon"
                    onClick={() => setElementsSection("icons")}
                    className={DRAWER_BUTTON}
                  >
                    Icon…
                  </button>
                  <button
                    type="button"
                    data-testid="rail-element-page-border"
                    onClick={() => setOpenDialog("border")}
                    className={DRAWER_BUTTON}
                  >
                    Page border…
                  </button>
                  {/* The Page Parts gallery is the same `PagePartsDialog` the toolbar's
                      `Insert → Page parts…` opens, mounted here so both entry points drive one
                      dialog rather than a second implementation. */}
                  <button
                    type="button"
                    data-testid="rail-element-page-parts"
                    onClick={() => setOpenDialog("parts")}
                    className={DRAWER_BUTTON}
                  >
                    Page parts…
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
