/**
 * "Check spelling..." panel (issue #491, M9.5).
 *
 * A view over `preflight/spellcheck.ts` and nothing more: the checker decides what is flagged, what
 * is protected and which words are close; this component only renders the list and hands the user's
 * choice back to the one `useDocumentStore`. It never measures text and never touches layout — the
 * caret, the canvas and the exporter are untouched by this file.
 *
 * Three actions per misspelling:
 *
 *   - **Select** (clicking the row) moves the view to the frame that paints the story, leaving the
 *     panel open so the list stays in front of the user.
 *   - **Suggestions** are the Replace control: clicking one dispatches exactly one `UpdateText`
 *     through the store's existing `executeCommand`, so the fix is a single `Ctrl/Cmd+Z` and run
 *     formatting is preserved. A locked story offers no suggestion buttons (its command would be
 *     refused) and says why.
 *   - **Ignore once** is session state in this component; **Ignore in document** persists through
 *     `preflight/spellIgnores.ts` in `localStorage`, keyed by document id, so the document model
 *     (and its schema) never learns about it.
 *
 * The check only runs while the panel is open, so opening the app, panning or selecting never pays
 * for a dictionary scan.
 */
import { useEffect, useMemo, useState } from "react";

import { useDocumentStore } from "../state/documentStore.js";
import {
  DICTIONARY_SOURCE,
  checkSpelling,
  replacementCommand,
  type SpellIssue,
} from "../preflight/spellcheck.js";
import { ignoreSpellWord, loadSpellIgnores } from "../preflight/spellIgnores.js";

export interface SpellCheckPanelProps {
  readonly open: boolean;
  readonly onClose: () => void;
}

/** How a row names its frame: the author's name, else a readable fallback. */
function frameLabel(issue: SpellIssue): string {
  const page = issue.pageIndex === null ? "Master page" : `Page ${issue.pageIndex + 1}`;
  return `${page} · ${issue.frameName}`;
}

export function SpellCheckPanel({ open, onClose }: SpellCheckPanelProps) {
  const doc = useDocumentStore((state) => state.document);
  const [ignoredOnce, setIgnoredOnce] = useState<ReadonlySet<string>>(() => new Set());
  const [ignoredInDocument, setIgnoredInDocument] = useState<ReadonlySet<string>>(() =>
    loadSpellIgnores(doc.id),
  );
  const [status, setStatus] = useState("");

  // Opening another document starts from that document's persisted list, not the previous one's.
  useEffect(() => {
    setIgnoredOnce(new Set());
    setIgnoredInDocument(loadSpellIgnores(doc.id));
    setStatus("");
  }, [doc.id]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  const ignoreWords = useMemo(
    () => new Set<string>([...ignoredOnce, ...ignoredInDocument]),
    [ignoredOnce, ignoredInDocument],
  );
  const issues = useMemo(
    () => (open ? checkSpelling(doc, { ignoreWords }) : []),
    [open, doc, ignoreWords],
  );

  if (!open) return null;

  /** Moves the view to the frame painting the issue's story; the panel stays open. */
  function selectIssue(issue: SpellIssue): void {
    const store = useDocumentStore.getState();
    // A page switch clears the selection, so it must come first.
    if (issue.pageIndex !== null) store.setActivePage(issue.pageIndex);
    store.setSelection([issue.frameId]);
  }

  /** One `UpdateText` through the store: a single undo step that keeps run formatting. */
  function replaceWith(issue: SpellIssue, suggestion: string): void {
    const command = replacementCommand(doc, issue, suggestion);
    if (command === null) {
      setStatus(`"${issue.text}" is no longer in the document, or its frame is locked.`);
      return;
    }
    useDocumentStore.getState().executeCommand(command);
    setStatus(`Replaced "${issue.text}" with "${suggestion}".`);
  }

  function ignoreOnce(issue: SpellIssue): void {
    const word = issue.text.toLowerCase();
    setIgnoredOnce((current) => new Set(current).add(word));
    setStatus(`"${issue.text}" ignored for this session.`);
  }

  function ignoreInDocument(issue: SpellIssue): void {
    const next = ignoreSpellWord(doc.id, issue.text);
    setIgnoredInDocument(next);
    setStatus(`"${issue.text}" will never be flagged in this document.`);
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      onClick={onClose}
    >
      <div
        data-testid="spellcheck-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="spellcheck-title"
        className="flex max-h-[80vh] w-full max-w-2xl flex-col rounded-lg border border-neutral-700 bg-neutral-800 p-5 text-sm text-neutral-200 shadow-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="mb-3 flex items-baseline justify-between gap-3">
          <h2 id="spellcheck-title" className="text-base font-semibold">
            Spelling
          </h2>
          <span
            data-testid="spellcheck-headline"
            role="status"
            className={
              issues.length === 0
                ? "text-xs text-neutral-300"
                : "text-xs font-medium text-amber-300"
            }
          >
            {issues.length === 0
              ? "No misspellings found"
              : `${issues.length} possible misspelling${issues.length === 1 ? "" : "s"}`}
          </span>
        </div>

        {issues.length === 0 ? (
          <p data-testid="spellcheck-empty" className="text-neutral-300">
            Every word in this document is in the offline dictionary, a merge token, or on the
            ignore list.
          </p>
        ) : (
          <ul aria-label="Misspellings" className="min-h-0 flex-1 space-y-1 overflow-y-auto pr-1">
            {issues.map((issue) => (
              <li
                key={issue.id}
                data-testid="spellcheck-issue"
                data-word={issue.text}
                data-frame-id={issue.frameId}
                className="rounded border border-neutral-700/70 bg-neutral-800/80 px-2 py-1.5"
              >
                <div className="flex items-baseline justify-between gap-2">
                  <button
                    type="button"
                    data-testid="spellcheck-select"
                    title="Select this frame on the canvas"
                    onClick={() => selectIssue(issue)}
                    className="min-w-0 truncate text-left text-xs text-neutral-400 hover:text-neutral-200"
                  >
                    {frameLabel(issue)}
                  </button>
                  {issue.locked ? (
                    <span className="shrink-0 text-[10px] tracking-wide text-neutral-400 uppercase">
                      Locked
                    </span>
                  ) : null}
                </div>

                <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
                  <span className="font-medium text-neutral-100">{issue.text}</span>
                  {issue.suggestions.map((suggestion) => (
                    <button
                      key={suggestion}
                      type="button"
                      data-testid="spellcheck-suggestion"
                      disabled={issue.locked}
                      title={
                        issue.locked
                          ? "The frame painting this story is locked."
                          : `Replace with "${suggestion}" (one undoable edit)`
                      }
                      onClick={() => replaceWith(issue, suggestion)}
                      className="rounded border border-sky-700/70 bg-sky-900/40 px-1.5 py-0.5 text-[11px] text-sky-200 hover:bg-sky-800/60 disabled:opacity-40"
                    >
                      {suggestion}
                    </button>
                  ))}
                  {issue.suggestions.length === 0 ? (
                    <span className="text-[11px] text-neutral-400">No close match</span>
                  ) : null}
                </div>

                <div className="mt-1 flex gap-1.5">
                  <button
                    type="button"
                    data-testid="spellcheck-ignore-once"
                    onClick={() => ignoreOnce(issue)}
                    className="rounded border border-neutral-600 px-1.5 py-0.5 text-[11px] text-neutral-300 hover:bg-neutral-700"
                  >
                    Ignore once
                  </button>
                  <button
                    type="button"
                    data-testid="spellcheck-ignore-document"
                    onClick={() => ignoreInDocument(issue)}
                    className="rounded border border-neutral-600 px-1.5 py-0.5 text-[11px] text-neutral-300 hover:bg-neutral-700"
                  >
                    Ignore in document
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}

        <div className="mt-4 flex items-center justify-between gap-2 border-t border-neutral-700 pt-3">
          <span
            data-testid="spellcheck-status"
            className="min-w-0 truncate text-xs text-neutral-400"
          >
            {status === "" ? `Offline check · ${DICTIONARY_SOURCE}` : status}
          </span>
          <button
            type="button"
            data-testid="spellcheck-close"
            onClick={onClose}
            className="rounded border border-neutral-600 px-3 py-1 text-xs hover:bg-neutral-700"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
