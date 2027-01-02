import { useEffect, useState } from "react";
import { CanvasModeBanner } from "./components/CanvasModeBanner";
import { Inspector } from "./components/Inspector";
import { LeftStudioRail } from "./components/LeftStudioRail";
import { OpubIo } from "./components/OpubIo";
import { Pasteboard } from "./components/Pasteboard";
import { QuickFormatBar } from "./components/QuickFormatBar";
import { Ruler } from "./components/Ruler";
import { StatusBar, type Theme } from "./components/StatusBar";
import { ToastHost } from "./components/ToastHost";
import { Toolbar } from "./components/Toolbar";
import { UpdateNotice } from "./components/UpdateNotice";
import { EditingLayer } from "./editing";
import { syncWindowTheme } from "./shell/windowTheme";
import { syncWindowTitle } from "./shell/windowTitle";
import { useDocumentStore } from "./state/documentStore";

/** localStorage key the toggle persists to; read on load so the choice survives a reload. */
export const THEME_STORAGE_KEY = "opub.theme";

/**
 * Reads the persisted theme. Light is the default when nothing is saved (issue #586): a first
 * launch shows the print-accurate chrome, and only an explicit `"dark"` choice keeps the shell
 * dark. A missing, corrupt or unreadable value (Safari's private mode can throw on access) never
 * blocks the shell — it falls back to the same light default.
 */
function storedTheme(): Theme {
  try {
    return window.localStorage.getItem(THEME_STORAGE_KEY) === "dark" ? "dark" : "light";
  } catch {
    return "light";
  }
}

/**
 * Editor shell: toolbar, left studio rail, ruled pasteboard, contextual inspector, status bar.
 *
 * All document state lives in `useDocumentStore` (see `state/documentStore.ts`) and every value it
 * hands to the UI is an `@opub/core` type — the shell owns no geometry of its own. Positions are
 * points; only the pasteboard transform, the rulers and the inspector convert them for display.
 *
 * The workspace theme is the one piece of shell state that is not document state: it is a user
 * preference, persisted to `localStorage` and applied as `data-theme` on the root shell (issue
 * #205). The semantic colour tokens it switches live in `styles.css`.
 */
export default function App() {
  const [theme, setTheme] = useState<Theme>(storedTheme);
  const documentTitle = useDocumentStore((state) => state.document.title);
  const dirty = useDocumentStore((state) => state.dirty);
  // Preview Mode (#479): one view boolean from the store, mirrored onto the shell as `data-preview`
  // so the stylesheet can hide the chrome. Nothing is unmounted, so every drawer, scroll position
  // and open dialog is exactly where it was when the mode is left again.
  const previewMode = useDocumentStore((state) => state.previewMode);
  const setPreviewMode = useDocumentStore((state) => state.setPreviewMode);

  useEffect(() => {
    // Entering Preview Mode hides the toolbar — and with it the button that was just pressed. A
    // display:none element cannot keep focus, and the fallback is <body>, so the canvas pane takes
    // it instead: arrows, Tab and Escape keep working and the exit control is one Tab away.
    if (previewMode) document.getElementById("opub-main")?.focus();
  }, [previewMode]);

  useEffect(() => {
    // The window names the open document (#185), in the browser tab and the desktop shell alike.
    // Unsaved changes are part of that name (#203, `docs/SPEC.md` §3.7), so they go through the same
    // single helper rather than a second `document.title` writer racing this one.
    syncWindowTitle(documentTitle, { dirty });
  }, [documentTitle, dirty]);

  useEffect(() => {
    // The `<html>` copy lets native chrome (scrollbars, form-control popups) follow the theme; the
    // shell's own `data-theme` is what the token block in `styles.css` scopes to.
    document.documentElement.dataset.theme = theme;
    // The native window is the third surface (#465): Windows paints the title bar from the
    // window's theme, not from `data-theme`, so the same state is mirrored to the shell here.
    // One source of truth — this effect *is* the theme, nothing re-reads storage for the shell.
    syncWindowTheme(theme);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // Persistence is a convenience; a blocked storage API must not break the toggle.
    }
  }, [theme]);

  const toggleTheme = () => setTheme((current) => (current === "dark" ? "light" : "dark"));

  return (
    <div
      data-testid="app-shell"
      data-theme={theme}
      data-preview={previewMode ? "on" : "off"}
      className="flex h-full flex-col overflow-hidden bg-neutral-900 text-neutral-100"
    >
      {/* The document's name is the screen's one h1 (#40, A1). It is visually hidden because the
          toolbar already paints the same name beside the product name; hiding it keeps the visible
          layout unchanged while giving assistive tech a real page heading to navigate to. */}
      <h1 className="sr-only">{documentTitle}</h1>
      {/* First tab stop: jumps over the toolbar and I/O chrome to the page area (#40, A3). */}
      <a
        href="#opub-main"
        data-testid="skip-link"
        className="absolute top-2 left-2 z-50 -translate-y-20 rounded bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white focus:translate-y-0"
      >
        Skip to canvas
      </a>
      <Toolbar />
      {/* Contextual quick-format bar (#271): page size with nothing selected, text formatting for
          text frames, fill/stroke/opacity for a single shape or image. */}
      <QuickFormatBar />
      <OpubIo />
      <EditingLayer />

      {/* The workspace row reflows to a column at narrow widths (#732, WCAG 1.4.10): the side
          panels stack under the canvas instead of squeezing the page pane to zero width. */}
      <div data-testid="workspace" className="flex min-h-0 flex-1">
        <LeftStudioRail />

        <main
          id="opub-main"
          tabIndex={-1}
          aria-label="Canvas"
          className="relative flex min-w-0 flex-1 flex-col"
        >
          {/* Master edit / crop / draw: what a click on the page means, stated at the top (#274). */}
          <CanvasModeBanner />
          <div className="flex shrink-0">
            <div
              aria-hidden="true"
              data-testid="ruler-corner"
              className="h-6 w-6 shrink-0 border-r border-b border-neutral-700 bg-neutral-800"
            />
            <div className="min-w-0 flex-1">
              <Ruler axis="x" />
            </div>
          </div>
          <div className="flex min-h-0 flex-1">
            <Ruler axis="y" />
            <div className="min-w-0 flex-1">
              <Pasteboard />
            </div>
          </div>
        </main>

        <Inspector />
      </div>

      <StatusBar theme={theme} onToggleTheme={toggleTheme} />
      {/* Preview Mode's way out (#479). The toolbar — and with it the Preview button — is hidden
          while the mode is on, so this small control floats above the page: hiding the only toggle
          would trap a pointer user. `W` and `Escape` do the same from the keyboard. */}
      {previewMode && (
        <button
          type="button"
          data-testid="preview-exit"
          title="Leave Preview Mode (Esc or W)"
          onClick={() => setPreviewMode(false)}
          className="fixed top-2 right-2 z-50 rounded border border-neutral-600 bg-neutral-800 px-2 py-1 text-xs text-neutral-200 shadow-lg hover:bg-neutral-700"
        >
          Exit Preview (Esc)
        </button>
      )}
      {/* A newer release exists (#505): bottom-right, out of the canvas and non-modal. A notice
          only — installing is phase 2 and stays out of the web layer. */}
      <UpdateNotice />
      {/* Confirmations and errors, bottom centre and above every dialog (#274). */}
      <ToastHost />
    </div>
  );
}
