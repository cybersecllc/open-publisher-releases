import { useBundledFonts } from "../hooks/useBundledFonts";
import { useIoStore } from "../io/session";
import { ZOOM_STOPS, useDocumentStore } from "../state/documentStore";

/** Workspace theme (issue #205). User preference, owned as UI state by `App`. */
export type Theme = "dark" | "light";

/** The preset menu, in whole percent. `ZOOM_STOPS` is the store's list, so the two cannot drift. */
const ZOOM_PERCENT_STOPS = ZOOM_STOPS.map((stop) => Math.round(stop * 100));

/**
 * Bottom status bar. `[data-testid="font-status"]`, `[data-testid="font-probe"]` and
 * `[data-testid="font-probes"]` are the contract the smoke E2E test asserts on: "Fonts ready: 28
 * faces" plus a JSON measurement identical to the Node golden values — `font-probe` for Inter
 * Regular, `font-probes` for every bundled face. The measurements are a data dump, not something a
 * person should read, so they stay in the DOM (the E2E test reads their text) but are visually
 * hidden with `sr-only`.
 *
 * View state that is not a document edit lives here: the theme toggle (issue #205) and the compact
 * zoom cluster (issue #204). The toolbar row is a fixed `h-12` flex header that already overflows a
 * narrow window, so a control appended to its end is clipped and unreachable (it failed the Windows
 * Playwright lane for exactly that reason) — and six zoom controls there crowded out Undo/Redo and
 * the authoring buttons. Zoom is conventional status-bar chrome: the readout sits beside the page
 * count it belongs to.
 *
 * Zoom grammar is unchanged by the move (issue #204): the percentage is exactly `zoom * 100`
 * rounded, the preset select offers `ZOOM_STOPS` plus the current value when the user has landed on
 * an off-stop zoom (fit page, `Ctrl/Cmd`+wheel), and every control drives the same `useDocumentStore`
 * action it drove from the toolbar.
 *
 * The percentage is printed once, by the preset select itself (#465). The static
 * `<span data-testid="zoom-level">` beside it said the same number, so the bar read
 * `[-] 155% [+] [155% ▾]`; removing the span leaves one readout, and the select that prints it is
 * also the control that sets it. The keyboard map has no zoom chords (`Mod+=`/`Mod+-` are not
 * bound); the one documented zoom gesture, `Ctrl/Cmd`+wheel on the pasteboard, never lived in the
 * toolbar and is untouched.
 */
export function StatusBar({ theme, onToggleTheme }: { theme: Theme; onToggleTheme: () => void }) {
  const fontState = useBundledFonts();
  const zoom = useDocumentStore((state) => state.zoom);
  const zoomIn = useDocumentStore((state) => state.zoomIn);
  const zoomOut = useDocumentStore((state) => state.zoomOut);
  const setZoom = useDocumentStore((state) => state.setZoom);
  const zoomToFitPage = useDocumentStore((state) => state.zoomToFitPage);
  const zoomToFitWidth = useDocumentStore((state) => state.zoomToFitWidth);
  const unit = useDocumentStore((state) => state.document.displayUnit);
  const pageCount = useDocumentStore((state) => state.document.pages.length);
  const activePageIndex = useDocumentStore((state) => state.activePageIndex);
  const autosaveError = useIoStore((state) => state.autosaveError);

  const zoomPercent = Math.round(zoom * 100);
  // A fit or wheel zoom lands between stops: the select shows it without pretending it is a stop.
  const presetOptions = ZOOM_PERCENT_STOPS.includes(zoomPercent)
    ? ZOOM_PERCENT_STOPS
    : [...ZOOM_PERCENT_STOPS, zoomPercent].sort((a, b) => a - b);

  return (
    <footer
      data-testid="status-bar"
      aria-label="Status bar"
      className="flex h-7 shrink-0 items-center justify-between gap-4 border-t border-neutral-700 bg-neutral-800 px-3 text-xs"
    >
      <div className="flex items-center gap-4 text-neutral-400">
        <span data-testid="status-page">
          Page {activePageIndex + 1} / {pageCount}
        </span>
        <span data-testid="status-unit">{unit}</span>
        {/* Compact zoom cluster (#204). Same test ids and same actions as the toolbar cluster it
            replaced, so the E2E locators moved with the UI instead of being duplicated. */}
        <div
          data-testid="zoom-control"
          className="flex items-center gap-1"
          role="group"
          aria-label="Zoom"
        >
          <button
            type="button"
            data-testid="zoom-out"
            aria-label="Zoom out"
            onClick={zoomOut}
            className="rounded border border-neutral-600 px-1.5 text-xs leading-5 hover:bg-neutral-700"
          >
            −
          </button>
          {/* The one zoom readout (#465): the selected option is the current percentage, so a
              separate static span would print the same number twice. */}
          <select
            data-testid="zoom-select"
            aria-label="Zoom level"
            value={String(zoomPercent)}
            onChange={(event) => setZoom(Number(event.target.value) / 100)}
            className="w-16 rounded border border-neutral-600 bg-neutral-900 px-1 text-xs leading-5 text-neutral-200 tabular-nums"
          >
            {presetOptions.map((percent) => (
              <option key={percent} value={String(percent)}>
                {percent}%
              </option>
            ))}
          </select>
          <button
            type="button"
            data-testid="zoom-in"
            aria-label="Zoom in"
            onClick={zoomIn}
            className="rounded border border-neutral-600 px-1.5 text-xs leading-5 hover:bg-neutral-700"
          >
            +
          </button>
          <button
            type="button"
            data-testid="zoom-100"
            aria-label="Reset zoom to 100%"
            title="Reset zoom to 100%"
            onClick={() => setZoom(1)}
            className="rounded border border-neutral-600 px-1.5 text-xs leading-5 hover:bg-neutral-700"
          >
            100%
          </button>
          <button
            type="button"
            data-testid="zoom-fit-page"
            title="Fit the whole page in the window"
            onClick={zoomToFitPage}
            className="rounded border border-neutral-600 px-1.5 text-xs leading-5 hover:bg-neutral-700"
          >
            Fit page
          </button>
          <button
            type="button"
            data-testid="zoom-fit-width"
            title="Fit the page width in the window"
            onClick={zoomToFitWidth}
            className="rounded border border-neutral-600 px-1.5 text-xs leading-5 hover:bg-neutral-700"
          >
            Fit width
          </button>
        </div>
      </div>
      <span className="flex items-center gap-4 overflow-hidden">
        {autosaveError !== null && (
          <span
            data-testid="status-autosave-error"
            role="status"
            title={autosaveError}
            className="truncate text-amber-400"
          >
            Autosave failed — changes may not be recovered
          </span>
        )}
        <span data-testid="font-status" role="status" className="text-neutral-400">
          {fontState.status === "loading" && "Loading bundled fonts…"}
          {fontState.status === "ready" && `Fonts ready: ${fontState.faces} faces`}
          {fontState.status === "error" && `Font error: ${fontState.message}`}
        </span>
        <span data-testid="font-probe" aria-hidden="true" className="sr-only">
          {fontState.status === "ready" ? JSON.stringify(fontState.probe) : ""}
        </span>
        <span data-testid="font-probes" aria-hidden="true" className="sr-only">
          {fontState.status === "ready" ? JSON.stringify(fontState.probes) : ""}
        </span>
        {/* Workspace theme (#205): one visible control that names the theme it is in. Kept here, not
            in the clipped toolbar row — see the component comment. */}
        <button
          type="button"
          data-testid="theme-toggle"
          title={`Switch to the ${theme === "light" ? "dark" : "light"} workspace theme`}
          onClick={onToggleTheme}
          className="rounded border border-neutral-600 px-2 py-0.5 text-xs hover:bg-neutral-700"
        >
          Theme: {theme === "light" ? "Light" : "Dark"}
        </button>
      </span>
    </footer>
  );
}
