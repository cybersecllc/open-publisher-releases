import { pageNumberReport } from "../masters/masterPages.js";
import { useDocumentStore } from "../state/documentStore";
import { InspectorRow } from "./InspectorRow.js";

/**
 * Page-number inspector section (#34 UI slice).
 *
 * Shows what `{{pageNumber}}` and `{{pageCount}}` resolve to on the active page, and the master text
 * frames that carry them with both their authored template and the resolved string — the same
 * `expandTokens` call the paginator makes, so the preview cannot drift from the printed footer.
 *
 * It also warns when a master uses a page token but no page is assigned to it: that master's footer
 * paints nowhere, which is otherwise invisible (the pages simply have no number) and reads as a
 * layout bug rather than an unassigned master.
 *
 * Everything comes from `pageNumberReport`; this component only formats it.
 */
export function PageNumbersSection() {
  const document = useDocumentStore((state) => state.document);
  const activePageIndex = useDocumentStore((state) => state.activePageIndex);
  const report = pageNumberReport(document, activePageIndex);

  const hasRows = report.rows.length > 0;

  return (
    <div data-testid="inspector-page-numbers" className="flex flex-col gap-1">
      <dl>
        <InspectorRow
          label="Resolves to"
          value={`${report.pageNumber} of ${report.pageCount}`}
          testId="page-number-resolved"
        />
        <InspectorRow
          label="Master"
          value={report.masterName ?? "None"}
          testId="page-number-master"
        />
      </dl>

      {hasRows ? (
        <ul data-testid="page-number-rows" className="mt-1 flex flex-col gap-1">
          {report.rows.map((row) => (
            <li
              key={row.frameId}
              data-testid="page-number-row"
              data-frame-id={row.frameId}
              data-story-id={row.storyId}
              className="rounded border border-neutral-700 px-1 py-0.5"
            >
              <p
                data-testid="page-number-template"
                title="Authored text, tokens left as written"
                className="truncate font-mono text-[10px] text-neutral-400"
              >
                {row.template}
              </p>
              <p
                data-testid="page-number-value"
                title="What the paginator paints on this page"
                className="truncate font-mono text-[11px] text-neutral-200"
              >
                {row.resolved}
              </p>
            </li>
          ))}
        </ul>
      ) : (
        <p data-testid="page-number-no-tokens" className="mt-1 text-[10px] text-neutral-400">
          {report.masterId === null
            ? "This page has no master page, so it has no page-number text."
            : "This page's master uses no page-number tokens."}
        </p>
      )}

      {report.warnings.map((warning) => (
        <p
          key={warning}
          data-testid="page-number-warning"
          role="status"
          className="mt-1 text-[10px] text-amber-400"
        >
          {warning}
        </p>
      ))}
    </div>
  );
}
