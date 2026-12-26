import { useState, type ChangeEvent } from "react";
import {
  OpubError,
  importDocxToParagraphs,
  importMarkdownToParagraphs,
  type Paragraph,
  type TextFrameObject,
} from "@opub/core";

import { opubErrorCopy } from "../io/errors.js";
import { buildUpdateTextCommand } from "../editing/textEdit.js";
import { useDocumentStore } from "../state/documentStore.js";

type ImportMode = "replace" | "append";

/**
 * "Import text (.docx / .md / .txt)..." for the selected text frame (issue #489).
 *
 * The parser lives in `@opub/core` (`importText.ts`) and is pure: it returns `Paragraph[]` and
 * never touches the document. This control does the one thing an editor UI may do - read the file
 * the person picked and dispatch ONE `UpdateText` command through the store's existing engine, so
 * the whole import is a single undo step and no second document engine exists.
 *
 * Append mode keeps the story's existing paragraphs and adds the import after them; ids come from
 * the importer with a per-import prefix, so a second import cannot collide with the first.
 */
export function TextImportControl({ frame }: { frame: TextFrameObject }) {
  const document = useDocumentStore((state) => state.document);
  const executeCommand = useDocumentStore((state) => state.executeCommand);
  const [mode, setMode] = useState<ImportMode>("replace");
  const [error, setError] = useState<string | null>(null);

  const story = document.stories[frame.storyId];

  const importFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file === undefined) return;
    setError(null);
    try {
      const prefix = `imp_${Math.random().toString(36).slice(2, 10)}`;
      let imported: Paragraph[];
      if (file.name.toLowerCase().endsWith(".docx")) {
        imported = importDocxToParagraphs(new Uint8Array(await file.arrayBuffer()), {
          paragraphIdPrefix: prefix,
        });
      } else {
        imported = importMarkdownToParagraphs(await file.text(), { paragraphIdPrefix: prefix });
      }
      const existing = mode === "append" && story !== undefined ? story.paragraphs : [];
      executeCommand(buildUpdateTextCommand(frame.storyId, [...existing, ...imported]));
    } catch (err) {
      if (err instanceof OpubError) {
        const copy = opubErrorCopy(err.code);
        setError(`${copy.title}. ${copy.explain(file.name)}`);
      } else {
        setError(err instanceof Error ? err.message : String(err));
      }
    }
  };

  return (
    <div className="mt-2 space-y-1 border-t border-neutral-700 pt-2">
      <label className="flex items-center justify-between gap-2">
        <span className="text-neutral-400">Import as</span>
        <select
          data-testid="text-import-mode"
          aria-label="Import text as"
          value={mode}
          onChange={(event) => setMode(event.target.value === "append" ? "append" : "replace")}
          className="max-w-40 rounded border border-neutral-600 bg-neutral-900 px-1 py-0.5 text-neutral-200"
        >
          <option value="replace">Replace story</option>
          <option value="append">Append to story</option>
        </select>
      </label>
      <label className="block">
        <span className="text-neutral-400">Import text (.docx / .md / .txt)</span>
        <input
          type="file"
          data-testid="text-import-file"
          aria-label="Import text (.docx / .md / .txt)"
          accept=".docx,.md,.markdown,.txt,text/markdown,text/plain"
          onChange={(event) => void importFile(event)}
          className="mt-1 w-full text-neutral-300 file:mr-2 file:rounded file:border file:border-neutral-600 file:bg-neutral-800 file:px-1 file:py-0.5 file:text-neutral-200"
        />
      </label>
      <p className="text-[10px] text-neutral-400">
        Imports paragraphs, bold, italic, underline and lists. The whole import is one undo step.
      </p>
      {error !== null && (
        <p role="alert" data-testid="text-import-error" className="text-[10px] text-red-400">
          {error}
        </p>
      )}
    </div>
  );
}
