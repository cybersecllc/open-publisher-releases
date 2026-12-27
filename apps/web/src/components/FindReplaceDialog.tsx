import type { Command, FindMatch } from "@opub/core";
import { findDocumentMatches, replaceAllMatches, replaceMatch } from "@opub/core";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useDocumentStore } from "../state/documentStore.js";

/**
 * Find & Replace (issue #480, M8.4) — a *non-modal* dialog, so the page stays visible and a Next /
 * Prev jump is something the user can see happen.
 *
 * The dialog owns no document state: it reads the one `useDocumentStore`, asks the pure
 * `findReplace` module for matches and commands, and hands those commands back to the store. Replace
 * All goes through `executeBatch`, so every story it rewrites lands as ONE history entry and one
 * `Ctrl/Cmd+Z` puts all of them back. Text is never measured here: matches are offsets into a
 * paragraph's run text, and the dialog only uses them to jump.
 *
 * A locked object is inherited-locked (a child of a locked group, or a frame whose chain is
 * locked), so the module refuses to match its story — the dialog shows that count rather than
 * silently ignoring text the user can see.
 */

/** `n` styled as the counter's "of" clause, so the string is built in one place. */
function countLabel(index: number, total: number): string {
  return `${index < 0 ? 0 : index + 1} of ${total}`;
}

export function FindReplaceDialog() {
  const open = useDocumentStore((state) => state.findReplace.open);
  const mode = useDocumentStore((state) => state.findReplace.mode);
  const close = useDocumentStore((state) => state.closeFindReplace);
  const doc = useDocumentStore((state) => state.document);

  const [query, setQuery] = useState("");
  const [replacement, setReplacement] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [cursor, setCursor] = useState(0);
  const [status, setStatus] = useState("");

  const findRef = useRef<HTMLInputElement>(null);
  const replaceRef = useRef<HTMLInputElement>(null);

  const found = useMemo(
    () => findDocumentMatches(doc, query, { caseSensitive, wholeWord }),
    [doc, query, caseSensitive, wholeWord],
  );
  const matches = found.matches;
  const index = matches.length === 0 ? -1 : Math.min(cursor, matches.length - 1);
  const current = index >= 0 ? matches[index] : undefined;

  // Opening focuses the field the mode names; closing hands focus back to the canvas, which is where
  // the user was working before `Mod+F` / `Mod+H` (the dialog is not a focus trap).
  useEffect(() => {
    if (!open) return;
    const target = mode === "replace" ? replaceRef : findRef;
    target.current?.focus();
    return () => {
      const canvas = window.document.querySelector<HTMLElement>('[data-testid="page"]');
      canvas?.focus();
    };
  }, [open, mode]);

  // Escape closes the dialog even when focus has left it — `Replace all` disables itself once the
  // last match is gone, and a browser moves focus to the body when the focused control is disabled,
  // so a dialog-local `onKeyDown` alone would swallow nothing and the press would reach the canvas
  // and clear the selection instead. Window-level, like `CanvasContextMenu`: close on Escape and
  // stop the event so the pasteboard's "clear selection" does not also run.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    window.document.addEventListener("keydown", onKeyDown);
    return () => window.document.removeEventListener("keydown", onKeyDown);
  }, [open, close]);

  /** Moves the view to a match: its page first, then the frame that paints the story. */
  function jumpTo(match: FindMatch) {
    const store = useDocumentStore.getState();
    if (match.pageIndex !== null) store.setActivePage(match.pageIndex);
    store.setSelection([match.frameId]);
  }

  function step(direction: 1 | -1) {
    if (matches.length === 0) return;
    const next = (index + direction + matches.length) % matches.length;
    setCursor(next);
    jumpTo(matches[next]!);
    setStatus("");
  }

  function replaceOne() {
    if (current === undefined) return;
    const command = replaceMatch(doc, current, replacement);
    if (command === null) {
      setStatus("This match is no longer in the document.");
      return;
    }
    useDocumentStore.getState().executeBatch([command]);
    setStatus("Replaced 1 occurrence.");
  }

  function replaceEvery() {
    const result = replaceAllMatches(doc, query, replacement, { caseSensitive, wholeWord });
    if (result.commands.length > 0) {
      // One batch entry: the whole replacement is a single undo step, however many stories it hit.
      useDocumentStore.getState().executeBatch(result.commands as readonly Command[]);
    }
    setCursor(0);
    const skipped =
      result.skippedLocked > 0 ? ` ${result.skippedLocked} in locked frames skipped.` : "";
    setStatus(
      result.replaced === 0
        ? `Nothing to replace.${skipped}`
        : `Replaced ${result.replaced} occurrence${result.replaced === 1 ? "" : "s"}.${skipped}`,
    );
  }

  function onKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key !== "Escape") return;
    // Escape belongs to the dialog while it is open (the window-level matcher yields to a text
    // field, and the canvas listener would otherwise clear the selection underneath).
    event.preventDefault();
    event.stopPropagation();
    close();
  }

  if (!open) return null;

  const toggleClass = (active: boolean) =>
    `rounded border px-1.5 py-0.5 text-[11px] ${
      active
        ? "border-indigo-400 bg-indigo-500/20 text-indigo-200"
        : "border-neutral-600 text-neutral-300 hover:bg-neutral-700"
    }`;

  return (
    <div
      role="dialog"
      aria-label="Find and replace"
      data-testid="find-replace"
      onKeyDown={onKeyDown}
      className="fixed bottom-16 right-6 z-40 flex w-80 flex-col gap-2 rounded border border-neutral-600 bg-neutral-800 p-3 text-xs whitespace-normal text-neutral-100 shadow-xl"
    >
      <div className="flex items-center justify-between">
        <span className="font-medium">{mode === "replace" ? "Find and replace" : "Find"}</span>
        <button
          type="button"
          data-testid="find-close"
          aria-label="Close find and replace"
          onClick={close}
          className="rounded px-1 text-neutral-400 hover:bg-neutral-700 hover:text-neutral-100"
        >
          ×
        </button>
      </div>

      <label className="flex flex-col gap-1">
        <span className="text-neutral-400">Find</span>
        <input
          ref={findRef}
          data-testid="find-input"
          type="text"
          aria-label="Find text"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setCursor(0);
            setStatus("");
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter") return;
            event.preventDefault();
            step(event.shiftKey ? -1 : 1);
          }}
          className="rounded border border-neutral-600 bg-neutral-900 px-2 py-1 text-xs"
        />
      </label>

      <label className="flex flex-col gap-1">
        <span className="text-neutral-400">Replace with</span>
        <input
          ref={replaceRef}
          data-testid="replace-input"
          type="text"
          aria-label="Replace with"
          value={replacement}
          onChange={(event) => setReplacement(event.target.value)}
          className="rounded border border-neutral-600 bg-neutral-900 px-2 py-1 text-xs"
        />
      </label>

      <div className="flex items-center gap-2">
        <button
          type="button"
          data-testid="find-prev"
          aria-label="Previous match"
          disabled={matches.length === 0}
          onClick={() => step(-1)}
          className="rounded border border-neutral-600 px-2 py-0.5 hover:bg-neutral-700 disabled:opacity-40"
        >
          Prev
        </button>
        <button
          type="button"
          data-testid="find-next"
          aria-label="Next match"
          disabled={matches.length === 0}
          onClick={() => step(1)}
          className="rounded border border-neutral-600 px-2 py-0.5 hover:bg-neutral-700 disabled:opacity-40"
        >
          Next
        </button>
        <span data-testid="find-counter" className="ml-auto text-neutral-400">
          {countLabel(index, matches.length)}
        </span>
      </div>

      <div className="flex items-center gap-2">
        <button
          type="button"
          data-testid="find-case"
          aria-pressed={caseSensitive}
          onClick={() => setCaseSensitive((value) => !value)}
          className={toggleClass(caseSensitive)}
        >
          Case
        </button>
        <button
          type="button"
          data-testid="find-whole-word"
          aria-pressed={wholeWord}
          onClick={() => setWholeWord((value) => !value)}
          className={toggleClass(wholeWord)}
        >
          Whole word
        </button>
      </div>

      <div className="flex items-center gap-2">
        <button
          type="button"
          data-testid="find-replace-one"
          disabled={current === undefined}
          onClick={replaceOne}
          className="rounded border border-neutral-600 px-2 py-0.5 hover:bg-neutral-700 disabled:opacity-40"
        >
          Replace
        </button>
        <button
          type="button"
          data-testid="find-replace-all"
          disabled={matches.length === 0}
          onClick={replaceEvery}
          className="rounded bg-brand-600 px-2 py-0.5 font-medium text-white hover:bg-brand-700 disabled:opacity-40"
        >
          Replace all
        </button>
      </div>

      {found.skippedLocked > 0 ? (
        <p data-testid="find-locked-note" className="text-[11px] text-amber-300">
          {found.skippedLocked} match{found.skippedLocked === 1 ? "" : "es"} in{" "}
          {found.skippedLockedStories} locked story
          {found.skippedLockedStories === 1 ? "" : "ies"} skipped.
        </p>
      ) : null}

      <p data-testid="find-status" role="status" className="text-[11px] text-neutral-400">
        {status}
      </p>
    </div>
  );
}
