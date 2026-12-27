import { useEffect, useRef } from "react";

import { shortcutGroups } from "../editing/shortcuts.js";

/**
 * In-app keyboard reference (#40), reachable from the toolbar's Shortcuts button.
 *
 * The rows come from `shortcutGroups()` in `editing/shortcuts.ts`, which reads the same tables the
 * window listeners execute — there is no second hand-copied list here. `tests/docs-shortcuts.test.ts`
 * verifies every live binding in those tables is also documented in `docs/SHORTCUTS.md`, so this
 * dialog, the docs and the handlers cannot drift apart.
 *
 * It is a real modal: `role="dialog"` + `aria-modal`, a labelled heading, focus moved to the close
 * control on open, Escape closes it, and focus returns to the button that opened it. (The older
 * alert/export dialogs do not trap or restore focus yet — audit item A10 — this one does its part.)
 */
export function ShortcutsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const active = globalThis.document.activeElement;
    returnFocusRef.current = active instanceof HTMLElement ? active : null;
    closeRef.current?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      returnFocusRef.current?.focus();
    };
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      data-testid="shortcuts-backdrop"
      className="fixed inset-0 z-50 flex items-center justify-center bg-neutral-950/60 p-4"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        data-testid="shortcuts-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="shortcuts-title"
        className="max-h-[80vh] w-full max-w-xl overflow-auto rounded-lg border border-neutral-600 bg-neutral-800 p-4 whitespace-normal text-neutral-200 shadow-xl"
      >
        <div className="mb-3 flex items-baseline justify-between gap-3">
          <h2 id="shortcuts-title" className="text-sm font-semibold text-neutral-100">
            Keyboard shortcuts
          </h2>
          <button
            ref={closeRef}
            type="button"
            data-testid="shortcuts-close"
            onClick={onClose}
            className="rounded border border-neutral-600 px-2 py-0.5 text-xs text-neutral-200 hover:bg-neutral-700"
          >
            Close
          </button>
        </div>
        <p className="mb-4 text-xs text-neutral-400">
          <kbd className="rounded bg-neutral-900 px-1">Mod</kbd> is <kbd>Cmd</kbd> on macOS and{" "}
          <kbd>Ctrl</kbd> on Windows and Linux. While the caret is in a text frame, its own typing,
          selection and undo keys win over these — <kbd>Mod</kbd>+<kbd>A</kbd> selects the frame's
          text there, and the page's objects everywhere else.
        </p>

        {shortcutGroups().map((group) => (
          <section key={group.id} className="mb-4 last:mb-0">
            <h3 className="mb-1 text-xs font-semibold tracking-wide text-neutral-400 uppercase">
              {group.title}
            </h3>
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="text-neutral-400">
                  <th scope="col" className="w-2/5 py-1 pr-2 font-medium">
                    Keys
                  </th>
                  <th scope="col" className="py-1 font-medium">
                    Action
                  </th>
                </tr>
              </thead>
              <tbody>
                {group.rows.map((row) => (
                  <tr key={`${group.id}-${row.id}`} className="border-t border-neutral-700">
                    <td className="py-1 pr-2">
                      <kbd className="rounded bg-neutral-900 px-1 py-0.5 font-mono text-neutral-200">
                        {row.keys}
                      </kbd>
                    </td>
                    <td className="py-1 text-neutral-200">{row.description}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        ))}
      </div>
    </div>
  );
}
