/**
 * Object-level hyperlink controls for one selected object (issue #487).
 *
 * A link is either an external URL (`{ kind: "url", href }`) or a pointer at another page of this
 * document (`{ kind: "page", pageId }`); the Inspector offers one input and one page picker and
 * writes whichever the user filled in. Every change is one typed `SetObjectLink` command issued
 * through the app's single `DocumentStore`, so the object, the canvas and the PDF `/Link`
 * annotation all read the same field and a link edit is exactly one undo step.
 *
 * The panel shows the link the *document* holds (`obj-link-current`) and keeps the typed text in
 * local state only while it differs from that value — after a command the draft is dropped, so an
 * undo that removes the link empties the field instead of leaving a stale string behind.
 */
import type { Document, Link, PageObject } from "@opub/core";
import { useState } from "react";

import { isLinkHref } from "../lib/links.js";
import { useDocumentStore } from "../state/documentStore.js";
import { InspectorRow } from "./InspectorRow.js";

/**
 * The picker's label for a page: its 1-based position, which is what the user navigates by.
 */
function pageLabel(document: Document, pageId: string): string {
  const index = document.pages.findIndex((page) => page.id === pageId);
  return index < 0 ? "Missing page" : `Page ${index + 1}`;
}

/** What the current link reads as in the read-only row. */
function describeLink(document: Document, link: Link | undefined): string {
  if (link === undefined) return "None";
  return link.kind === "url" ? link.href : pageLabel(document, link.pageId);
}

export function LinkInspector({
  document,
  object,
  pageId,
  locked = false,
}: {
  document: Document;
  object: PageObject;
  pageId: string;
  locked?: boolean;
}) {
  const executeCommand = useDocumentStore((state) => state.executeCommand);
  const [urlDraft, setUrlDraft] = useState<string | null>(null);
  const [pageDraft, setPageDraft] = useState<string | null>(null);

  const current = object.link;
  const currentUrl = current?.kind === "url" ? current.href : "";
  const currentPage = current?.kind === "page" ? current.pageId : "";
  // `null` means "show the document"; a string is what the user has typed but not applied yet.
  const urlValue = urlDraft ?? currentUrl;
  const pageValue = pageDraft ?? currentPage;

  const trimmedUrl = urlValue.trim();
  const canApplyUrl = trimmedUrl !== "" && isLinkHref(trimmedUrl);
  const canApplyPage = trimmedUrl === "" && pageValue !== "";
  const canApply = !locked && (canApplyUrl || canApplyPage);

  const apply = () => {
    if (!canApply) return;
    const link: Link = canApplyUrl
      ? { kind: "url", href: trimmedUrl }
      : { kind: "page", pageId: pageValue };
    executeCommand({ type: "SetObjectLink", pageId, objectId: object.id, link });
    setUrlDraft(null);
    setPageDraft(null);
  };

  const clear = () => {
    if (locked) return;
    executeCommand({ type: "SetObjectLink", pageId, objectId: object.id, link: null });
    setUrlDraft(null);
    setPageDraft(null);
  };

  return (
    <fieldset data-testid="inspector-link" className="flex flex-col gap-1">
      <legend className="text-neutral-400">Link</legend>

      <dl>
        <InspectorRow
          label="Target"
          value={describeLink(document, current)}
          testId="obj-link-current"
        />
      </dl>

      <label className="flex items-center justify-between gap-2">
        <span className="text-neutral-400">URL</span>
        <input
          data-testid="obj-link-url"
          aria-label="Link URL"
          type="text"
          inputMode="url"
          placeholder="https://example.com"
          disabled={locked}
          value={urlValue}
          onChange={(event) => setUrlDraft(event.target.value)}
          className="max-w-40 rounded border border-neutral-600 bg-neutral-900 px-1 py-0.5 text-neutral-200 disabled:opacity-50"
        />
      </label>

      <label className="flex items-center justify-between gap-2">
        <span className="text-neutral-400">Internal page</span>
        <select
          data-testid="obj-link-page"
          aria-label="Internal page target"
          disabled={locked}
          value={pageValue}
          onChange={(event) => {
            setPageDraft(event.target.value);
            if (event.target.value !== "") setUrlDraft("");
          }}
          className="max-w-40 rounded border border-neutral-600 bg-neutral-900 px-1 py-0.5 text-neutral-200 disabled:opacity-50"
        >
          <option value="">None</option>
          {document.pages.map((page, index) => (
            <option key={page.id} value={page.id}>
              Page {index + 1}
            </option>
          ))}
        </select>
      </label>

      <div className="flex gap-1">
        <button
          type="button"
          data-testid="obj-link-apply"
          disabled={!canApply}
          title={
            trimmedUrl !== "" && !canApplyUrl
              ? "A link URL must start with https:, http: or mailto:"
              : "Link the selected object"
          }
          onClick={apply}
          className="flex-1 rounded border border-neutral-600 px-1 py-0.5 text-neutral-200 hover:bg-neutral-700 disabled:opacity-50"
        >
          Apply
        </button>
        <button
          type="button"
          data-testid="obj-link-clear"
          disabled={locked || current === undefined}
          title="Remove the object's link"
          onClick={clear}
          className="flex-1 rounded border border-neutral-600 px-1 py-0.5 text-neutral-200 hover:bg-neutral-700 disabled:opacity-50"
        >
          Clear
        </button>
      </div>
      <p className="text-[10px] text-neutral-400">
        URLs use https:, http: or mailto:. A URL wins when both fields are filled.
      </p>
    </fieldset>
  );
}
