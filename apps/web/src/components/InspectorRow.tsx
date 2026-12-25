/**
 * One label/value line in the right-hand inspector.
 *
 * The document section, the page-number section and the master inspector all render the same
 * definition-list row, so the layout lives here once and each panel only supplies its values.
 */
export function InspectorRow({
  label,
  value,
  testId,
}: {
  label: string;
  value: string;
  testId?: string;
}) {
  return (
    <div className="flex items-baseline justify-between gap-2 py-0.5">
      <dt className="text-neutral-400">{label}</dt>
      <dd data-testid={testId} className="text-right text-neutral-200 tabular-nums">
        {value}
      </dd>
    </div>
  );
}
